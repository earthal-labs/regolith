"""Getting a job's files onto the task's disk, and laid out the way `portolan add` expects."""

from __future__ import annotations

import http.client
import ipaddress
import re
import shutil
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlparse

from .jobs import JobError, check_public_url, slugify

RASTER_EXT = {".tif", ".tiff", ".jp2", ".img", ".vrt", ".nc", ".asc"}
# Files Portolan reads, or reads beside another file. Anything else in an upload is left out, with a note.
KNOWN_EXT = RASTER_EXT | {
    ".geojson",
    ".json",
    ".gpkg",
    ".shp",
    ".shx",
    ".dbf",
    ".prj",
    ".cpg",
    ".qix",
    ".sbn",
    ".sbx",
    ".fgb",
    ".parquet",
    ".geoparquet",
    ".csv",
    ".tsv",
    ".kml",
    ".kmz",
    ".gml",
    ".xml",
    ".pmtiles",
    ".zip",
    ".gdb",
    ".gpx",
}
MAX_UNZIPPED = 40 * 1024**3  # the task has 50 GiB of disk
MAX_ZIP_ENTRIES = 5000
MAX_DOWNLOAD = 20 * 1024**3


def safe_name(name: str) -> str:
    """A file name that is safe on disk: no directories, no leading dots, no odd characters."""
    base = PurePosixPath(name.replace("\\", "/")).name
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base).lstrip(".") or "file"
    return base[:150]


def unzip(archive: Path, dest: Path) -> list[Path]:
    """Unpack a zip without letting it write outside `dest` or fill the disk."""
    out: list[Path] = []
    with zipfile.ZipFile(archive) as z:
        entries = [i for i in z.infolist() if not i.is_dir()]
        if len(entries) > MAX_ZIP_ENTRIES:
            raise JobError(f"{archive.name} holds more than {MAX_ZIP_ENTRIES} files")
        if sum(i.file_size for i in entries) > MAX_UNZIPPED:
            raise JobError(f"{archive.name} is too large to unpack here")
        for info in entries:
            parts = PurePosixPath(info.filename.replace("\\", "/")).parts
            if not parts or info.filename.startswith(("/", "\\")) or ".." in parts or any(":" in p for p in parts):
                raise JobError(f"{archive.name} contains an unsafe path: {info.filename}")
            if parts[0] == "__MACOSX" or parts[-1].startswith("._"):
                continue
            # A .gdb folder keeps its structure; anything else is flattened into dest.
            gdb = next((i for i, p in enumerate(parts) if p.lower().endswith(".gdb")), None)
            rel = Path(*[safe_name(p) for p in parts[gdb:]]) if gdb is not None else Path(safe_name(parts[-1]))
            target = dest / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)
            out.append(target)
    archive.unlink()
    return out


def expand(paths: list[Path], dest: Path) -> list[Path]:
    """Unzip archives; keep the rest."""
    out: list[Path] = []
    for p in paths:
        out.extend(unzip(p, dest) if p.suffix.lower() == ".zip" else [p])
    return out


class _NoPrivateRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_public_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def check_peer(sock) -> None:
    """Refuse a connection that reached a non-public address.

    check_public_url resolves the name before the download, but the download resolves it again: a name that answers
    a public address the first time and 169.254.170.2 the second (DNS rebinding) would slip through. This checks the
    address the socket actually connected to.
    """
    address = ipaddress.ip_address(sock.getpeername()[0])
    if not address.is_global:
        sock.close()
        raise JobError("The link leads to an address inside the network, which is not allowed")


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        super().connect()
        check_peer(self.sock)


class _PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_PublicHTTPSConnection, req, context=self._context)


def download(url: str, dest: Path, *, opener=None) -> Path:
    """Fetch a file from a public https URL. Redirects are checked the same way as the URL itself."""
    check_public_url(url)
    opener = opener or urllib.request.build_opener(_NoPrivateRedirects(), _PublicHTTPSHandler())
    req = urllib.request.Request(url, headers={"User-Agent": "Regolith-ingest"})
    with opener.open(req, timeout=120) as res:
        name = ""
        disposition = res.headers.get("Content-Disposition") or ""
        match = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)', disposition)
        if match:
            name = unquote(match.group(1))
        name = safe_name(name or PurePosixPath(urlparse(res.geturl()).path).name or "download")
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / name
        total = 0
        with open(target, "wb") as f:
            while chunk := res.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_DOWNLOAD:
                    raise JobError("The file is larger than 20 GB. Upload it in parts, or link to it without copying.")
                f.write(chunk)
    return target


def layout(files: list[Path], root: Path, collection: str, *, item: str = "", datetime: str = "") -> tuple[list[str], list[str]]:
    """Move staged files into `root/collection/` (vector) or `root/collection/<item>/` (raster).

    Returns the paths to give `portolan add` (relative to root) and the names of files left out.
    """
    skipped = [p.name for p in files if p.is_file() and p.suffix.lower() not in KNOWN_EXT and not _in_gdb(p)]
    usable = [p for p in files if p.name not in skipped]
    rasters = [p for p in usable if p.suffix.lower() in RASTER_EXT]
    vectors = [p for p in usable if p not in rasters]
    if rasters and any(p.suffix.lower() not in (".prj", ".xml", ".aux") for p in vectors):
        raise JobError("Add raster files and vector files as separate datasets.")
    if not usable:
        raise JobError("None of these files is a format Portolan reads.")
    coll = root / collection
    coll.mkdir(parents=True, exist_ok=True)
    targets: list[str] = []
    if rasters:
        if item and len(rasters) > 1:
            raise JobError("An item id applies to one raster. Leave it blank to name each item after its file.")
        for r in rasters:
            item_id = item or (slugify(datetime[:10]) if datetime and len(rasters) == 1 else slugify(r.stem))
            d = coll / item_id
            d.mkdir(parents=True, exist_ok=True)
            shutil.move(str(r), d / r.name)
            for side in vectors:  # .aux.xml and .prj beside a raster
                if side.name.startswith(r.stem):
                    shutil.move(str(side), d / side.name)
            targets.append(f"{collection}/{item_id}")
    else:
        moved: set[Path] = set()
        for p in usable:
            top = _gdb_root(p) or p
            if top in moved:
                continue
            moved.add(top)
            shutil.move(str(top), coll / top.name)
        targets.append(collection)
    return sorted(set(targets)), skipped


def _gdb_root(p: Path) -> Path | None:
    for parent in [p, *p.parents]:
        if parent.name.lower().endswith(".gdb"):
            return parent
    return None


def _in_gdb(p: Path) -> bool:
    return _gdb_root(p) is not None

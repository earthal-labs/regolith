"""Web Mercator overviews for rasters in other projections.

The Portolan spec keeps data in its own CRS and says a raster's overview SHOULD be in a web map projection. Web maps
draw a COG in EPSG:3857 tile by tile at full detail; anything else they must warp in the browser from one small
overview. So for each data COG in another projection, write `<name>.web.tif` beside it (EPSG:3857, with statistics and
overviews, as the Portolan validator asks) and record it as the STAC object's `visual` asset.

Portolan's own `add` would take such a file for new data, so the overview is not tracked in versions.json: the worker
uploads it itself, before `portolan push` publishes the JSON that names it.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

WEB_SUFFIX = ".web.tif"
COG_TYPE = "image/tiff; application=geotiff; profile=cloud-optimized"
WEB_MERCATOR = {3857, 900913, 3785, 102100}
VISUAL_KEY = "visual"


def _is_cog(asset: dict[str, Any]) -> bool:
    href = str(asset.get("href", "")).split("?")[0].lower()
    return "image/tiff" in str(asset.get("type", "")) or href.endswith((".tif", ".tiff"))


def _local(doc_path: Path, href: str) -> Path | None:
    """The file an asset href names inside the catalog folder, or None for remote or escaping hrefs."""
    if not href or "://" in href or href.startswith("/"):
        return None
    path = (doc_path.parent / href.removeprefix("./")).resolve()
    return path if path.is_relative_to(doc_path.parent.resolve()) and path.is_file() else None


def _multihash(path: Path) -> str:
    """file:checksum as STAC writes it: a sha2-256 multihash in hex."""
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return "1220" + digest.hexdigest()


def write_web_cog(source: Path, target: Path) -> None:
    """Reproject a raster to a Web Mercator COG with band statistics and a full set of overviews."""
    import rasterio
    from rasterio.shutil import copy

    scratch = target.with_name(target.name + ".partial")
    try:
        with rasterio.Env(GDAL_PAM_ENABLED="NO"):
            copy(
                str(source),
                str(scratch),
                driver="COG",
                TARGET_SRS="EPSG:3857",
                COMPRESS="DEFLATE",
                PREDICTOR="YES",
                RESAMPLING="BILINEAR",
                OVERVIEW_RESAMPLING="AVERAGE",
                STATISTICS="YES",
                BLOCKSIZE=512,
                BIGTIFF="IF_SAFER",
            )
        scratch.replace(target)
    finally:
        scratch.unlink(missing_ok=True)


def _crs_code(path: Path) -> int | None:
    """The raster's EPSG code; 0 for a CRS with no code; None for a file without one."""
    import rasterio

    with rasterio.open(path) as src:
        if src.crs is None:
            return None
        return src.crs.to_epsg() or 0


def _grid(path: Path) -> dict[str, Any]:
    """The projection extension's grid fields for a file, so an item's own (for the data file) don't apply to it."""
    import rasterio

    with rasterio.open(path) as src:
        return {
            "proj:bbox": list(src.bounds),
            "proj:shape": [src.height, src.width],
            "proj:transform": list(src.transform.to_gdal()),
        }


def _stac_documents(collection_dir: Path) -> list[Path]:
    docs = [collection_dir / "collection.json"]
    docs += sorted(p for p in collection_dir.glob("*/*.json") if p.stem == p.parent.name)
    return [d for d in docs if d.is_file()]


def web_overviews(collection_dir: Path, writer=write_web_cog, crs_of=_crs_code, grid_of=_grid) -> list[Path]:
    """Add a Web Mercator overview to each STAC object whose data COG is in another projection.

    Objects that already have a `visual` asset are left alone (a publisher's own overview, or one made by an earlier
    upload). Returns the files written, for the caller to upload.
    """
    written: list[Path] = []
    for doc_path in _stac_documents(collection_dir):
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
        assets = doc.get("assets")
        if not isinstance(assets, dict) or any("visual" in (a.get("roles") or []) for a in assets.values() if isinstance(a, dict)):
            continue
        data = [a for a in assets.values() if isinstance(a, dict) and "data" in (a.get("roles") or []) and _is_cog(a)]
        source = _local(doc_path, str(data[0].get("href", ""))) if len(data) == 1 else None
        if source is None:
            continue
        code = crs_of(source)
        if code is None or code in WEB_MERCATOR:
            continue
        target = source.with_name(source.name.rsplit(".", 1)[0] + WEB_SUFFIX)
        writer(source, target)
        key = VISUAL_KEY if VISUAL_KEY not in assets else "web-overview"
        assets[key] = {
            "href": "./" + target.relative_to(doc_path.parent.resolve()).as_posix(),
            "type": COG_TYPE,
            "title": "Web map overview",
            "description": "The data reprojected to Web Mercator (EPSG:3857) for drawing on web maps. Use the data file for analysis.",
            "roles": ["visual"],
            "proj:code": "EPSG:3857",
            **grid_of(target),
            "file:size": target.stat().st_size,
            "file:checksum": _multihash(target),
        }
        doc_path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        written.append(target)
    return written

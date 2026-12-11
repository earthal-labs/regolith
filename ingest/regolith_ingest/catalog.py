"""Edits to the STAC documents Portolan writes, and the summary the wizard shows.

The worker starts each job in a new, empty local catalog. Before it pushes, the local root documents are rebased on
the published ones, so the push keeps the catalog's own title and every other dataset. Portolan's push also merges
child links into a root that changed in the meantime, so two jobs at once don't drop each other's dataset.
"""

from __future__ import annotations

import json
import posixpath
from pathlib import Path
from typing import Any

from .jobs import Details

CONTACTS_EXT = "https://stac-extensions.github.io/contacts/v0.1.1/schema.json"


def read_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, doc: dict[str, Any]) -> None:
    path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _child_hrefs(doc: dict[str, Any]) -> set[str]:
    return {posixpath.normpath(str(link.get("href"))) for link in doc.get("links", []) if link.get("rel") == "child"}


def rebase_root(root: Path, remote_catalog: dict[str, Any] | None, remote_versions: dict[str, Any] | None) -> list[str]:
    """Make the local catalog.json and versions.json the published ones plus what this job added.

    Returns the child hrefs this job adds to the catalog.
    """
    local = read_json(root / "catalog.json")
    added: list[str] = []
    if remote_catalog is not None:
        known = _child_hrefs(remote_catalog)
        merged = dict(remote_catalog)
        merged["links"] = list(remote_catalog.get("links", []))
        for link in local.get("links", []):
            href = posixpath.normpath(str(link.get("href")))
            if link.get("rel") == "child" and href not in known:
                merged["links"].append(link)
                known.add(href)
                added.append(href)
        write_json(root / "catalog.json", merged)
    else:
        added = sorted(_child_hrefs(local))
    versions_path = root / "versions.json"
    if remote_versions is not None and versions_path.exists():
        mine = read_json(versions_path)
        merged_versions = dict(remote_versions)
        merged_versions["collections"] = {**(remote_versions.get("collections") or {}), **(mine.get("collections") or {})}
        write_json(versions_path, merged_versions)
    return added


MEDIA_NAMES = {
    "application/vnd.apache.parquet": "GeoParquet",
    "application/x-parquet": "GeoParquet",
    "image/tiff; application=geotiff; profile=cloud-optimized": "Cloud-optimized GeoTIFF",
    "application/vnd.pmtiles": "PMTiles",
    "application/geo+json": "GeoJSON",
    "application/geopackage+sqlite3": "GeoPackage",
    "image/jpeg": "Thumbnail",
    "image/png": "Thumbnail",
}

MEDIA_DESCRIPTIONS = {
    "GeoParquet": "{title} as GeoParquet: every feature and attribute, for analysis and download.",
    "Cloud-optimized GeoTIFF": "{title} as a cloud-optimized GeoTIFF, readable in pieces over the web.",
    "PMTiles": "{title} as PMTiles vector tiles, for drawing on web maps.",
    "GeoJSON": "{title} as GeoJSON.",
    "GeoPackage": "{title} as a GeoPackage.",
    "Thumbnail": "Preview image of {title}.",
}


def apply_details(path: Path, details: Details, *, now: str, new: bool, keep_title: bool = False, host: dict[str, Any] | None = None) -> dict[str, Any]:
    """Write what the person typed into collection.json: title, description, tags, licence, source, publisher, dates.

    `host` is the catalog itself as a STAC provider with the "host" role, which Portolan's check asks for.
    """
    doc = read_json(path)
    if details.title and not keep_title:
        doc["title"] = details.title
    if details.description:
        doc["description"] = details.description
    if details.keywords:
        doc["keywords"] = list(dict.fromkeys([*doc.get("keywords", []), *details.keywords]))
    if details.license:
        doc["license"] = details.license
        links = [link for link in doc.get("links", []) if link.get("rel") != "license"]
        if details.license_url:
            links.append({"rel": "license", "href": details.license_url, "title": "Licence"})
        doc["links"] = links
    if details.provider:
        provider: dict[str, Any] = {"name": details.provider, "roles": ["producer", "licensor"]}
        if details.provider_url:
            provider["url"] = details.provider_url
        others = [p for p in doc.get("providers", []) if p.get("name") != details.provider]
        doc["providers"] = [provider, *others]
        if details.provider_url:
            # Data from someone else is a mirror; Portolan asks for a link back to where it came from.
            links = [link for link in doc.get("links", []) if not (link.get("rel") == "via" and link.get("type") == "text/html")]
            links.append({"rel": "via", "href": details.provider_url, "type": "text/html", "title": details.provider})
            doc["links"] = links
    if host and host.get("name"):
        # The organization's own description (Organization > Site) replaces whatever host the dataset had; a host
        # guessed from the catalog's title only fills a gap.
        hosts = [p for p in doc.get("providers", []) if "host" in (p.get("roles") or [])]
        if not hosts or host.get("official"):
            entry = {k: v for k, v in host.items() if v and k != "official"}
            others = [p for p in doc.get("providers", []) if "host" not in (p.get("roles") or [])]
            doc["providers"] = [*others, {**entry, "roles": ["host"]}]
    # Name and describe each file by what it is, so the item page and STAC browsers don't show bare file names, and
    # Portolan's check finds a title and a description on every asset.
    title = doc.get("title") or ""
    for asset in (doc.get("assets") or {}).values():
        kind = MEDIA_NAMES.get(str(asset.get("type", "")).lower())
        if kind and not asset.get("title"):
            asset["title"] = f"{title} ({kind})" if title and kind != "Thumbnail" else kind
        if kind and not asset.get("description"):
            asset["description"] = MEDIA_DESCRIPTIONS[kind].format(title=title or "this dataset")
    if details.publisher.get("name"):
        contact: dict[str, Any] = {"name": details.publisher["name"], "roles": ["publisher"]}
        if details.publisher.get("email"):
            contact["emails"] = [{"value": details.publisher["email"]}]
        if details.publisher.get("logo"):
            contact["logo"] = {"href": details.publisher["logo"], "rel": "icon"}
        others = [c for c in doc.get("contacts", []) if "publisher" not in (c.get("roles") or [])]
        if new or not any("publisher" in (c.get("roles") or []) for c in doc.get("contacts", [])):
            doc["contacts"] = [contact, *others]
        extensions = doc.setdefault("stac_extensions", [])
        if CONTACTS_EXT not in extensions:
            extensions.append(CONTACTS_EXT)
    if new or not doc.get("created"):
        doc["created"] = now
    doc["updated"] = now
    write_json(path, doc)
    return doc


def note_source(collection_dir: Path, details: Details) -> bool:
    """Say where the data comes from in the generated README.md, which Portolan only fills from its own metadata.yaml.

    Returns whether it added a Source section. Nothing is added when the person named no source.
    """
    readme = collection_dir / "README.md"
    if not details.provider or not readme.exists():
        return False
    text = readme.read_text(encoding="utf-8")
    if "\n## Source" in text:
        return False
    source = f"[{details.provider}]({details.provider_url})" if details.provider_url else details.provider
    readme.write_text(text.rstrip("\n") + f"\n\n## Source\n\nProduced by {source}.\n", encoding="utf-8")
    return True


def summarize(collection_dir: Path) -> dict[str, Any]:
    """What the wizard's Check step shows about a dataset Portolan made."""
    doc = read_json(collection_dir / "collection.json")
    items = sorted(p.name for p in collection_dir.iterdir() if p.is_dir() and (p / f"{p.name}.json").exists())
    bbox = ((doc.get("extent") or {}).get("spatial") or {}).get("bbox") or [None]
    interval = ((doc.get("extent") or {}).get("temporal") or {}).get("interval") or [[None, None]]
    columns = [c.get("name") for c in doc.get("table:columns", []) if c.get("name") not in ("geometry", "bbox")]
    assets = doc.get("assets") or {}
    raster = any("image/tiff" in str(a.get("type", "")) for a in assets.values())
    if items and not raster:
        first = read_json(collection_dir / items[0] / f"{items[0]}.json")
        raster = any("image/tiff" in str(a.get("type", "")) for a in (first.get("assets") or {}).values())
    summary: dict[str, Any] = {
        "id": doc.get("id"),
        "title": doc.get("title"),
        "kind": "raster" if raster else "vector" if doc.get("geoparquet:geometry_type") or columns else "data",
        "bbox": bbox[0],
        "interval": interval[0],
        "items": len(items),
        "featureCount": doc.get("geoparquet:feature_count") or doc.get("table:row_count"),
        "geometryTypes": doc.get("geoparquet:geometry_type") or [],
        "columns": columns[:50],
        "crs": doc.get("proj:code") or None,
    }
    return {k: v for k, v in summary.items() if v not in (None, [], "")}


def findings_for(check_report: dict[str, Any], collection: str) -> list[dict[str, str]]:
    """Portolan check's findings for one collection, without the ones the wizard can't act on."""
    data = check_report.get("data") or {}
    out = []
    for f in data.get("findings") or []:
        path = str(f.get("path", ""))
        if not (path == collection or path.startswith(collection + "/")):
            continue
        out.append({k: str(f.get(k, "")) for k in ("severity", "rule_id", "message", "fix_hint")})
    severity = {"error": 0, "warning": 1, "info": 2}
    return sorted(out, key=lambda f: severity.get(f["severity"], 3))

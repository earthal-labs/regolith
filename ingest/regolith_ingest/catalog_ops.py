"""Jobs on the published catalog itself, started from the portal: delete a dataset, restore one of its versions,
check the whole catalog with `portolan check`, and protect a dataset's files or open them again.

Protecting moves a dataset from catalog/<path>/ to restricted/<path>/, which CloudFront serves only with a signed cookie
for that folder (docs/sharing.md). Nothing public names it afterwards: the catalog stops linking it, the root
versions.json drops its entry, and its links that pointed out of its folder become site paths. The work bucket's
protected/<id>.json records where it went and what was changed, so unprotecting puts everything back.

The catalog bucket is versioned, so nothing here destroys data: deleting writes delete markers, and restoring copies
an older object version back on top. Portolan's versions.json says when each version was made; the files a version
had are the object versions that were current just before the next version was made.
"""

from __future__ import annotations

import posixpath
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .jobs import JobError

# More object versions than this under one dataset is more than a job should copy one by one.
MAX_OBJECTS = 20000
# Catalog documents read for a check: the JSON and Markdown only, never the data.
MAX_CHECK_DOCS = 5000
MAX_FINDINGS = 500
RESTRICTED_PREFIX = "restricted"


def _when(text: str) -> datetime:
    value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _bump(version: str) -> str:
    major, minor, patch = (int(x) for x in version.split("."))
    return f"{major}.{minor}.{patch + 1}"


def restore_plan(object_versions: list[dict[str, Any]], cutoff: datetime) -> tuple[list[tuple[str, str]], list[str]]:
    """What to copy back and what to delete so every key is as it was just before `cutoff`.

    `object_versions` are S3's versions and delete markers: Key, VersionId, LastModified (datetime), IsLatest and
    DeleteMarker. versions.json is left alone: the restore adds its own entry to it.
    Returns ([(key, version_id) to copy], [keys to delete]).
    """
    by_key: dict[str, list[dict[str, Any]]] = {}
    for v in object_versions:
        if v["Key"].endswith("/versions.json") or v["Key"] == "versions.json":
            continue
        by_key.setdefault(v["Key"], []).append(v)
    copy: list[tuple[str, str]] = []
    delete: list[str] = []
    for key, versions in sorted(by_key.items()):
        latest = next((v for v in versions if v.get("IsLatest")), None)
        then = max((v for v in versions if v["LastModified"] < cutoff), key=lambda v: v["LastModified"], default=None)
        if then is None or then.get("DeleteMarker"):
            if latest and not latest.get("DeleteMarker"):
                delete.append(key)
        elif not latest or latest["VersionId"] != then["VersionId"]:
            copy.append((key, then["VersionId"]))
    return copy, delete


class CatalogOps:
    def __init__(self, job, settings, store, portolan, status, work: Path):
        self.job, self.settings, self.store, self.portolan, self.status, self.work = job, settings, store, portolan, status, work

    @property
    def area(self) -> str:
        return RESTRICTED_PREFIX if self.job.area == "restricted" else self.settings.catalog_prefix

    @property
    def prefix(self) -> str:
        return f"{self.area}/{self.job.path}/"

    @property
    def record_key(self) -> str:
        return f"protected/{self.job.collection}.json"

    def _invalidate(self, paths: list[str]) -> None:
        if self.settings.distribution_id:
            self.store.invalidate(self.settings.distribution_id, paths)

    # -- restore ----------------------------------------------------------------------------------------------
    def restore(self) -> None:
        bucket, prefix, job = self.settings.catalog_bucket, self.prefix, self.job
        log = self.store.get_json(bucket, f"{prefix}versions.json")
        versions = (log or {}).get("versions") or []
        names = [str(v.get("version")) for v in versions]
        if job.version not in names:
            raise JobError(f"This dataset has no version {job.version}.")
        current = str(log.get("current_version") or names[-1])
        if job.version == current:
            raise JobError(f"Version {job.version} is already the current one.")
        index = names.index(job.version)
        if index + 1 >= len(versions):
            raise JobError(f"Version {job.version} is already the current one.")
        cutoff = _when(str(versions[index + 1].get("created")))
        object_versions = self.store.list_versions(bucket, prefix)
        if len(object_versions) > MAX_OBJECTS:
            raise JobError("This dataset has too many files to restore here. Restore it with Portolan CLI.")
        copy, delete = restore_plan(object_versions, cutoff)
        for key, version_id in copy:
            self.store.copy_version(bucket, key, version_id)
        for key in delete:
            self.store.delete_key(bucket, key)
        self.status.note(f"Restored {len(copy)} file(s), removed {len(delete)} added since")

        # A restore is a new version with the old one's files, so the history reads forwards.
        now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f+00:00")
        newest = max(names + [current], key=lambda v: tuple(int(x) for x in v.split(".")) if _plain(v) else (0, 0, 0))
        restored = dict(versions[index])
        entry = {
            "version": _bump(newest),
            "created": now,
            "breaking": False,
            "assets": restored.get("assets") or {},
            "changes": sorted((restored.get("assets") or {}).keys()),
            "message": f"Restored from {job.version}",
        }
        log["versions"] = [*versions, entry]
        log["current_version"] = entry["version"]
        self.store.put_json(bucket, f"{prefix}versions.json", log)
        collection = self.store.get_json(bucket, f"{prefix}collection.json")
        if collection is not None:
            collection["updated"] = now
            self.store.put_json(bucket, f"{prefix}collection.json", collection)
        if self.area == RESTRICTED_PREFIX:
            self._invalidate([f"/{prefix}*"])
        else:
            self._root_versions(lambda entries: _set_current(entries, collection, job, entry, now))
            self._invalidate([f"/{prefix}*", f"/{self.settings.catalog_prefix}/versions.json"])
        self.status.result["version"] = entry["version"]

    # -- delete -----------------------------------------------------------------------------------------------
    def delete(self) -> None:
        bucket, prefix, job = self.settings.catalog_bucket, self.prefix, self.job
        keys = self.store.list_keys(bucket, prefix)
        if f"{prefix}collection.json" not in keys:
            raise JobError("That dataset isn't in the catalog.")
        # The catalog stops linking it first, so no page offers a half-deleted dataset.
        parent_key = job.parent_key or f"{self.settings.catalog_prefix}/catalog.json"
        parent = self.store.get_json(bucket, parent_key)
        paths = [f"/{prefix}*", f"/{self.settings.catalog_prefix}/versions.json"]
        if parent is not None:
            target = f"{prefix}collection.json"
            links = parent.get("links") or []
            kept = [link for link in links if not (link.get("rel") == "child" and _resolve(parent_key, str(link.get("href", ""))) == target)]
            if len(kept) != len(links):
                parent["links"] = kept
                self.store.put_json(bucket, parent_key, parent)
                paths.append(f"/{parent_key}")
        for key in keys:
            self.store.delete_key(bucket, key)
        self.status.note(f"Deleted {len(keys)} file(s); the bucket keeps their earlier versions")
        self._root_versions(lambda entries: entries.pop(job.collection or job.path.split("/")[-1], None))
        if self.area == RESTRICTED_PREFIX and job.collection:
            self.store.delete_key(self.settings.work_bucket, self.record_key)
        self._invalidate(paths)

    # -- protect and unprotect ------------------------------------------------------------------------------------
    def protect(self) -> None:
        s, job, bucket = self.settings, self.job, self.settings.catalog_bucket
        src, dst = f"{s.catalog_prefix}/{job.path}/", f"{RESTRICTED_PREFIX}/{job.path}/"
        keys = self.store.list_keys(bucket, src)
        if f"{src}collection.json" not in keys:
            raise JobError("That dataset isn't in the public catalog.")
        if len(keys) > MAX_OBJECTS:
            raise JobError("This dataset has too many files to move here.")
        parent_key = job.parent_key or f"{s.catalog_prefix}/catalog.json"
        # The API may have written the record already (with the job's id), so the share dialog says the files are moving.
        record: dict[str, Any] = {**(self.store.get_json(s.work_bucket, self.record_key) or {})}
        record.update({"id": job.collection, "path": job.path, "parentKey": parent_key, "state": "moving", "hrefs": {}})
        self.store.put_json(s.work_bucket, self.record_key, record)
        # The catalog stops linking it before anything moves: no page offers a dataset whose files are half gone.
        record["parentLinks"] = self._unlink(parent_key, f"{src}collection.json")
        for key in keys:
            rel = key[len(src) :]
            if key.endswith(".json"):
                doc = self.store.get_json(bucket, key)
                if isinstance(doc, dict):
                    changed = _point_outside_to_site(doc, key, src)
                    if changed:
                        record["hrefs"][rel] = changed
                    self.store.put_json(bucket, f"{dst}{rel}", doc)
                    continue
            self.store.copy_key(bucket, key, f"{dst}{rel}")
        self.status.note(f"Copied {len(keys)} file(s) behind sign-in")
        removed: dict[str, Any] = {}
        self._root_versions(lambda entries: removed.update({"entry": entries.pop(job.collection, None)}))
        record["rootVersion"] = removed.get("entry")
        for key in keys:
            self.store.delete_key(bucket, key)
        record["state"] = "protected"
        self.store.put_json(s.work_bucket, self.record_key, record)
        self.status.note("Removed the public copy; the bucket keeps its earlier versions")
        self._invalidate([f"/{src}*", f"/{parent_key}", f"/{s.catalog_prefix}/versions.json"])

    def unprotect(self) -> None:
        s, job, bucket = self.settings, self.job, self.settings.catalog_bucket
        record = self.store.get_json(s.work_bucket, self.record_key)
        if not record or record.get("path") != job.path:
            raise JobError("That dataset's files aren't protected.")
        src, dst = f"{RESTRICTED_PREFIX}/{job.path}/", f"{s.catalog_prefix}/{job.path}/"
        keys = self.store.list_keys(bucket, src)
        if f"{src}collection.json" not in keys:
            raise JobError("That dataset's protected files are missing.")
        record["state"] = "moving"
        self.store.put_json(s.work_bucket, self.record_key, record)
        hrefs = record.get("hrefs") or {}
        for key in keys:
            rel = key[len(src) :]
            if key.endswith(".json"):
                doc = self.store.get_json(bucket, key)
                if isinstance(doc, dict):
                    _put_back(doc, hrefs.get(rel) or [])
                    self.store.put_json(bucket, f"{dst}{rel}", doc)
                    continue
            self.store.copy_key(bucket, key, f"{dst}{rel}")
        parent_key = str(record.get("parentKey") or f"{s.catalog_prefix}/catalog.json")
        parent = self.store.get_json(bucket, parent_key)
        if parent is not None:
            links = parent.setdefault("links", [])
            for link in record.get("parentLinks") or []:
                if link not in links:
                    links.append(link)
            self.store.put_json(bucket, parent_key, parent)
        entry = record.get("rootVersion")
        if isinstance(entry, dict):
            self._root_versions(lambda entries: entries.setdefault(job.collection, entry))
        for key in keys:
            self.store.delete_key(bucket, key)
        self.store.delete_key(s.work_bucket, self.record_key)
        self.status.note(f"Moved {len(keys)} file(s) back to the public catalog")
        self._invalidate([f"/{dst}*", f"/{parent_key}", f"/{s.catalog_prefix}/versions.json"])

    def _unlink(self, parent_key: str, target: str) -> list[dict[str, Any]]:
        """Removes the parent's child links to `target`, and returns them."""
        bucket = self.settings.catalog_bucket
        parent = self.store.get_json(bucket, parent_key)
        if parent is None:
            return []
        links = parent.get("links") or []
        gone = [link for link in links if link.get("rel") == "child" and _resolve(parent_key, str(link.get("href", ""))) == target]
        if gone:
            parent["links"] = [link for link in links if link not in gone]
            self.store.put_json(bucket, parent_key, parent)
        return gone

    def _root_versions(self, change) -> None:
        key = f"{self.settings.catalog_prefix}/versions.json"
        doc = self.store.get_json(self.settings.catalog_bucket, key)
        if not doc or not isinstance(doc.get("collections"), dict):
            return
        change(doc["collections"])
        doc["updated"] = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f+00:00")
        self.store.put_json(self.settings.catalog_bucket, key, doc)

    # -- check ------------------------------------------------------------------------------------------------
    def read(self) -> None:
        """Download the catalog's documents (JSON and Markdown) to check them."""
        root = self.work / "catalog"
        prefix = f"{self.settings.catalog_prefix}/"
        keys = [k for k in self.store.list_keys(self.settings.catalog_bucket, prefix) if k.endswith((".json", ".md"))]
        if f"{prefix}catalog.json" not in keys:
            raise JobError("The catalog is empty: there is nothing to check yet.")
        for key in keys[:MAX_CHECK_DOCS]:
            rel = key[len(prefix) :]
            if ".." in rel.split("/"):
                continue
            self.store.download(self.settings.catalog_bucket, key, root / rel)
        self.status.note(f"Read {min(len(keys), MAX_CHECK_DOCS)} catalog document(s)")

    def check(self) -> None:
        root = self.work / "catalog"
        base = self.settings.public_url.rstrip("/")
        report = self.portolan.check_published(root, f"{base}/{self.settings.catalog_prefix}/" if base else "")
        findings = health_findings(report)
        self.status.result["findings"] = len(findings)
        self.store.put_json(
            self.settings.work_bucket,
            "health/latest.json",
            {"checked": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), "state": "idle", "findings": findings[:MAX_FINDINGS]},
        )


def health_findings(report: dict[str, Any]) -> list[dict[str, str]]:
    """`portolan check --json` findings as the Organization > Status page lists them: errors first."""
    data = report.get("data") or {}
    out = []
    for f in data.get("findings") or []:
        if not isinstance(f, dict):
            continue
        path = str(f.get("path", ""))
        finding = {"severity": str(f.get("severity") or "info"), "message": str(f.get("message") or "")}
        if f.get("rule_id"):
            finding["rule"] = str(f["rule_id"])
        if f.get("fix_hint"):
            finding["fix"] = str(f["fix_hint"])
        if f.get("requirement"):
            finding["requirement"] = str(f["requirement"])
        if f.get("remediation") in ("auto", "instruct", "external"):
            finding["remediation"] = str(f["remediation"])
        if "/" in path:
            finding["dataset"] = str(f.get("object_id") or path.split("/")[0])
        out.append(finding)
    order = {"error": 0, "warning": 1, "info": 2}
    return sorted(out, key=lambda f: order.get(f["severity"], 3))


def _plain(version: str) -> bool:
    parts = version.split(".")
    return len(parts) == 3 and all(p.isdigit() for p in parts)


def _resolve(base_key: str, href: str) -> str:
    if not href or "://" in href or href.startswith("/"):
        return ""
    return posixpath.normpath(posixpath.join(posixpath.dirname(base_key), href))


def _set_current(entries: dict[str, Any], collection: dict[str, Any] | None, job, entry: dict[str, Any], now: str) -> None:
    cid = str((collection or {}).get("id") or job.collection or job.path.split("/")[-1])
    if cid in entries and isinstance(entries[cid], dict):
        entries[cid]["current_version"] = entry["version"]
        entries[cid]["updated"] = now


def _point_outside_to_site(doc: dict[str, Any], key: str, folder: str) -> list[list[Any]]:
    """Links and assets that leave the dataset's folder become site paths (/catalog/...), which still work once the
    folder has moved. Returns what changed as [where, index or name, the old href], to put back later."""
    changed: list[list[Any]] = []
    for i, link in enumerate(doc.get("links") or []):
        if isinstance(link, dict):
            target = _resolve(key, str(link.get("href", "")))
            if target and not target.startswith(folder):
                changed.append(["links", i, link["href"]])
                link["href"] = f"/{target}"
    for name, asset in (doc.get("assets") or {}).items():
        if isinstance(asset, dict):
            target = _resolve(key, str(asset.get("href", "")))
            if target and not target.startswith(folder):
                changed.append(["assets", name, asset["href"]])
                asset["href"] = f"/{target}"
    return changed


def _put_back(doc: dict[str, Any], changed: list[list[Any]]) -> None:
    for where, at, href in changed:
        try:
            doc[where][at]["href"] = href
        except (KeyError, IndexError, TypeError):
            continue

"""Runs one Add Data job from start to finish and reports each step to `jobs/<id>/status.json`.

Two kinds of job:
  inspect  converts the files (or lists a service's layers) in a scratch catalog and reports what Portolan made and
           what `portolan check` thinks of it. Nothing is published.
  publish  does the same in a catalog rebased on the published one, writes the person's details into the
           collection, checks it, pushes it with `portolan push`, and clears the CDN cache for it.
"""

from __future__ import annotations

import posixpath
import shutil
import tempfile
import traceback
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from . import catalog, overviews, staging
from .catalog_ops import CatalogOps
from .jobs import CATALOG_KINDS, SERVICE_SOURCES, Job, JobError, parse_job, slugify
from .portolan import Portolan, PortolanError

STEPS = {
    "inspect": ["fetch", "convert", "check"],
    "publish": ["fetch", "convert", "describe", "check", "publish"],
    "delete": ["delete"],
    "restore": ["restore"],
    "check": ["read", "check"],
    "protect": ["protect"],
    "unprotect": ["unprotect"],
}
STEP_LABELS = {
    "fetch": "Get the data",
    "convert": "Convert to cloud-native formats",
    "describe": "Write the details",
    "check": "Check against the Portolan spec",
    "publish": "Publish to the catalog",
    "delete": "Delete the dataset",
    "restore": "Restore the version",
    "read": "Read the catalog",
    "protect": "Move the files behind sign-in",
    "unprotect": "Move the files back to the public catalog",
}


class Store(Protocol):
    def get_json(self, bucket: str, key: str) -> dict[str, Any] | None: ...
    def put_json(self, bucket: str, key: str, doc: dict[str, Any]) -> None: ...
    def download(self, bucket: str, key: str, path: Path) -> None: ...
    def list_keys(self, bucket: str, prefix: str) -> list[str]: ...
    def list_versions(self, bucket: str, prefix: str) -> list[dict[str, Any]]: ...
    def copy_version(self, bucket: str, key: str, version_id: str) -> None: ...
    def copy_key(self, bucket: str, source: str, target: str) -> None: ...
    def delete_key(self, bucket: str, key: str) -> None: ...
    def invalidate(self, distribution_id: str, paths: list[str]) -> None: ...
    def upload(self, bucket: str, key: str, path: Path, content_type: str) -> None: ...


@dataclass
class Settings:
    work_bucket: str
    catalog_bucket: str
    catalog_prefix: str = "catalog"
    distribution_id: str = ""
    catalog_title: str = ""
    public_url: str = ""
    workdir: Path | None = None

    @property
    def remote(self) -> str:
        return f"s3://{self.catalog_bucket}/{self.catalog_prefix}"


def now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class Status:
    """The job's status document. Written after every change, so the wizard can follow along."""

    job_id: str
    kind: str
    save: Callable[[dict[str, Any]], None]
    state: str = "running"
    steps: list[dict[str, str]] = field(default_factory=list)
    log: list[str] = field(default_factory=list)
    result: dict[str, Any] = field(default_factory=dict)
    error: str = ""
    started: str = field(default_factory=now_iso)

    def __post_init__(self) -> None:
        self.steps = [{"id": s, "label": STEP_LABELS[s], "state": "waiting"} for s in STEPS.get(self.kind, [])]

    def doc(self) -> dict[str, Any]:
        return {
            "id": self.job_id,
            "kind": self.kind,
            "state": self.state,
            "steps": self.steps,
            "result": self.result,
            "error": self.error,
            "log": self.log[-200:],
            "started": self.started,
            "updated": now_iso(),
        }

    def write(self) -> None:
        self.save(self.doc())

    def step(self, step_id: str, state: str) -> None:
        for s in self.steps:
            if s["id"] == step_id:
                s["state"] = state
        self.write()

    def note(self, line: str) -> None:
        self.log.append(line[:2000])


def run_job(job_id: str, settings: Settings, store: Store, portolan: Portolan | None = None) -> dict[str, Any]:
    """Run the job stored at jobs/<job_id>/job.json. Never raises: failures end up in the status document."""
    status_key = f"jobs/{job_id}/status.json"
    raw = store.get_json(settings.work_bucket, f"jobs/{job_id}/job.json") or {}
    status = Status(job_id, str(raw.get("kind", "")), lambda doc: store.put_json(settings.work_bucket, status_key, doc))
    status.write()
    current = ""
    work = Path(tempfile.mkdtemp(prefix=f"job-{job_id[:12]}-", dir=settings.workdir))
    try:
        job = parse_job(raw)
        portolan = portolan or Portolan()
        portolan.log = status.note
        steps = CatalogOps(job, settings, store, portolan, status, work) if job.kind in CATALOG_KINDS else Steps(job, settings, store, portolan, status, work)
        for step_id in STEPS[job.kind]:
            current = step_id
            status.step(step_id, "running")
            getattr(steps, step_id)()
            status.step(step_id, "done")
        status.state = "succeeded"
    except (JobError, PortolanError) as e:
        status.state = "failed"
        status.error = str(e)
        if isinstance(e, PortolanError) and e.messages:
            status.result["messages"] = e.messages
    except Exception as e:  # noqa: BLE001 - anything else is a bug, but the person still needs an answer
        status.state = "failed"
        status.error = "Something went wrong on our side while running this job. The log has the details."
        status.note(traceback.format_exc())
        print(traceback.format_exc())
        del e
    finally:
        if current and status.state == "failed":
            status.step(current, "failed")
        if status.kind == "check" and status.state == "failed":
            # Organization > Status shows why the check stopped, and keeps the last findings it had.
            last = store.get_json(settings.work_bucket, "health/latest.json") or {}
            store.put_json(settings.work_bucket, "health/latest.json", {**last, "state": "failed", "error": status.error, "job": job_id})
        status.write()
        shutil.rmtree(work, ignore_errors=True)
    return status.doc()


class Steps:
    def __init__(self, job: Job, settings: Settings, store: Store, portolan: Portolan, status: Status, work: Path):
        self.job, self.settings, self.store, self.portolan, self.status = job, settings, store, portolan, status
        self.work = work
        self.staged = work / "staged"
        self.root = work / "catalog"
        self.collections: list[str] = []
        self.remote_catalog: dict[str, Any] | None = None
        self.new_collections: set[str] = set()
        self.overviews: list[Path] = []

    # -- fetch ------------------------------------------------------------------------------------------------
    def fetch(self) -> None:
        job = self.job
        self.staged.mkdir(parents=True, exist_ok=True)
        if job.source == "upload":
            files = []
            for name in job.files:
                target = self.staged / staging.safe_name(name)
                self.store.download(self.settings.work_bucket, f"uploads/{job.upload_id}/{name}", target)
                files.append(target)
            self.files = staging.expand(files, self.staged)
        elif job.source == "url":
            self.files = staging.expand([staging.download(job.url, self.staged)], self.staged)
        else:
            self.files = []
        self.status.note(f"Got {len(self.files)} file(s)" if self.files else f"Source: {job.source} {job.url}")

    # -- convert ----------------------------------------------------------------------------------------------
    def _catalog_identity(self) -> tuple[str, str]:
        """The published catalog's id and title, so a push never renames it."""
        prefix = self.settings.catalog_prefix
        self.remote_catalog = self.store.get_json(self.settings.catalog_bucket, f"{prefix}/catalog.json")
        if self.remote_catalog:
            return str(self.remote_catalog.get("id") or "catalog"), str(self.remote_catalog.get("title") or "")
        # A fresh install with no SiteTitle is named after the product; its id stays "catalog".
        title = self.settings.catalog_title or "Regolith"
        return (slugify(self.settings.catalog_title) if self.settings.catalog_title else "catalog"), title

    def convert(self) -> None:
        job, d = self.job, self.job.details
        catalog_id, title = self._catalog_identity() if job.kind == "publish" else ("inspect", "Inspect")
        licence = d.license or "CC-BY-4.0"  # inspect runs before the person picks one; the published value is theirs
        if job.source in SERVICE_SOURCES:
            out = self.work / "extract"
            if job.kind == "inspect":
                report = self.portolan.extract(
                    job.source, job.url, out, catalog_id=catalog_id, layers=job.layers, license=licence, license_url=d.license_url, dry_run=True
                )
                self.status.result["layers"] = service_layers(report)
                return
            self.portolan.extract(job.source, job.url, out, catalog_id=catalog_id, layers=job.layers, license=licence, license_url=d.license_url)
            out.rename(self.root)
            self.collections = [p.parent.name for p in sorted(self.root.glob("*/collection.json"))]
        else:
            self.portolan.init(self.root, catalog_id, title, licence, d.license_url)
            collection = job.collection or slugify(Path(self.files[0]).stem if self.files else job.url.rsplit("/", 1)[-1])
            if job.kind == "publish" and job.append:
                self.pull(collection)
            if job.kind == "publish" and job.replace:
                self.files = self.take_place_of(collection, self.files)
            if job.source == "external":
                self.portolan.add_external(self.root, job.url, collection, d.title, d.description, licence, d.license_url)
            else:
                targets, skipped = staging.layout(self.files, self.root, collection, item=job.item, datetime=d.datetime)
                if skipped:
                    self.status.result["skipped"] = skipped
                report = self.portolan.add(self.root, targets, datetime=d.datetime)
                self.status.result["added"] = (report.get("data") or {}).get("added", [])
            self.collections = [collection]
        if not self.collections:
            raise JobError("Portolan made no dataset from this source.")
        if job.kind == "publish":
            links = (self.remote_catalog or {}).get("links", [])
            hrefs = {posixpath.normpath(str(c.get("href", ""))).split("/")[0] for c in links if c.get("rel") == "child"}
            self.new_collections = {c for c in self.collections if c not in hrefs}
            clash = [c for c in self.collections if c in hrefs and not job.append]
            if clash:
                raise JobError(f"The catalog already has a dataset called {clash[0]}. Choose another id, or add to that dataset.")
        self.status.result["datasets"] = [catalog.summarize(self.root / c) for c in self.collections]

    def pull(self, collection: str) -> None:
        """Bring a published dataset down to add to it: its files with `portolan pull`, then its STAC documents.

        Portolan 0.10's pull fetches the data files and versions.json but not collection.json or the item JSON. Without
        them, `portolan add` would write a collection holding only the new files, and the push would drop the rest.
        """
        prefix = f"{self.settings.catalog_prefix}/{collection}/"
        keys = self.store.list_keys(self.settings.catalog_bucket, prefix)
        if f"{prefix}collection.json" not in keys:
            raise JobError(f"The catalog has no dataset called {collection} to add to.")
        self.portolan.pull(self.root, self.settings.remote, collection)
        for key in keys:
            rel = key[len(prefix) :]
            if rel.endswith(".json") and rel != "versions.json" and ".." not in rel.split("/"):
                self.store.download(self.settings.catalog_bucket, key, self.root / collection / rel)

    def take_place_of(self, collection: str, files: list[Path]) -> list[Path]:
        """Upload new version: drop the dataset's data and source files, and give the upload the old data file's name.

        Portolan then converts it into the same asset, and its versions.json records a new version of the dataset.
        Works on datasets kept as one file (a table or vector layer); a dataset of many items is added to instead.
        """
        coll = self.root / collection
        doc = catalog.read_json(coll / "collection.json")
        if any(p.is_dir() and (p / f"{p.name}.json").exists() for p in coll.iterdir()):
            raise JobError("This dataset is made of several items. Add the new files to it instead of replacing it.")
        assets = doc.get("assets") or {}
        data = [a for a in assets.values() if "data" in (a.get("roles") or [])]
        if len(data) != 1:
            raise JobError("This dataset doesn't keep its data in one file, so a new version can't take its place.")
        stem = Path(str(data[0].get("href", ""))).stem
        stems = {_stem(p) for p in files if p.is_file()}
        if len(stems) != 1:
            raise JobError("Upload one dataset as the new version (a shapefile's parts are fine).")
        for name, asset in list(assets.items()):
            if {"data", "source"} & set(asset.get("roles") or []):
                href = str(asset.get("href", ""))
                local = (coll / href).resolve()
                if href and not href.startswith(("http:", "https:", "s3:")) and local.is_relative_to(coll.resolve()):
                    local.unlink(missing_ok=True)
                del assets[name]
        catalog.write_json(coll / "collection.json", doc)
        renamed = []
        for p in files:
            target = p.with_name(stem + p.name[len(_stem(p)) :]) if p.is_file() else p
            if target != p:
                p.rename(target)
            renamed.append(target)
        self.status.note(f"The upload replaces {stem}")
        return renamed

    # -- describe ---------------------------------------------------------------------------------------------
    def describe(self) -> None:
        now = now_iso()
        many = len(self.collections) > 1
        if self.job.details.host.get("name"):
            host: dict[str, Any] = {**self.job.details.host, "official": True}
            host.setdefault("url", self.settings.public_url)
        else:
            host_name = str((self.remote_catalog or {}).get("title") or self.settings.catalog_title or "")
            host = {"name": host_name, "url": self.settings.public_url}
        for c in self.collections:
            catalog.apply_details(self.root / c / "collection.json", self.job.details, now=now, new=c in self.new_collections, keep_title=many, host=host)
            # README.md is generated from the STAC metadata; regenerate it now that the details are in.
            self.portolan.readme(self.root, c)
            catalog.note_source(self.root / c, self.job.details)
            made = overviews.web_overviews(self.root / c)
            for path in made:
                self.status.note(f"Made a Web Mercator overview of {path.name.removesuffix(overviews.WEB_SUFFIX)} for web maps")
            self.overviews += made
        self.status.result["datasets"] = [catalog.summarize(self.root / c) for c in self.collections]

    # -- check ------------------------------------------------------------------------------------------------
    def check(self) -> None:
        report = self.portolan.check(self.root)
        self.status.result["findings"] = {c: catalog.findings_for(report, c) for c in self.collections}

    # -- publish ----------------------------------------------------------------------------------------------
    def publish(self) -> None:
        prefix = self.settings.catalog_prefix
        versions = self.store.get_json(self.settings.catalog_bucket, f"{prefix}/versions.json")
        catalog.rebase_root(self.root, self.remote_catalog, versions)
        # Overviews aren't tracked by Portolan (see overviews.py): upload them before the JSON that names them.
        for path in self.overviews:
            key = f"{prefix}/{path.relative_to(self.root).as_posix()}"
            self.store.upload(self.settings.catalog_bucket, key, path, overviews.COG_TYPE)
        for c in self.collections:
            self.portolan.push(self.root, self.settings.remote, c)
        if self.settings.distribution_id:
            paths = [f"/{prefix}/catalog.json", f"/{prefix}/versions.json", *[f"/{prefix}/{c}/*" for c in self.collections]]
            self.store.invalidate(self.settings.distribution_id, paths)
        self.status.result["published"] = [f"{prefix}/{c}/collection.json" for c in self.collections]


def service_layers(report: dict[str, Any]) -> list[dict[str, Any]]:
    """The layers a dry run of `portolan extract` lists, in a shape the wizard can show."""
    data = report.get("data") if isinstance(report.get("data"), dict) else report
    layers = data.get("layers") or []
    out = []
    for layer in layers:
        if not isinstance(layer, dict):
            continue
        out.append(
            {
                "id": str(layer.get("id", layer.get("name", ""))),
                "name": str(layer.get("name", layer.get("id", ""))),
                "skipped": layer.get("status") == "skipped",
                "reason": str(layer.get("error") or ""),
            }
        )
    return out


def _stem(path: Path) -> str:
    """A file's name without its extension, counting sidecars such as parks.shp.xml as parks."""
    name = path.name
    for double in (".shp.xml", ".aux.xml", ".tif.ovr"):
        if name.lower().endswith(double):
            return name[: -len(double)]
    return path.stem

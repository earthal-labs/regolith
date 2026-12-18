"""The job a person asks for in the Add Data wizard, checked before anything runs.

A job is JSON written by the API to ``jobs/<id>/job.json`` in the work bucket. Everything in it came from a browser,
so every field is checked here: ids become paths and S3 keys, URLs are fetched from inside the stack.
"""

from __future__ import annotations

import ipaddress
import re
import socket
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

KINDS = ("inspect", "publish", "delete", "restore", "check", "protect", "unprotect")
# Jobs on the published catalog itself, started by the portal API rather than the Add Data wizard.
CATALOG_KINDS = ("delete", "restore", "check", "protect", "unprotect")
SOURCES = ("upload", "url", "arcgis", "wfs", "carto", "external")
SERVICE_SOURCES = ("arcgis", "wfs", "carto")

# Collection and item ids become directory names, S3 keys and URL parts.
ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
JOB_ID_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
# A dataset's folder under the catalog prefix: one to four ids, as Portolan nests them.
PATH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}(/[A-Za-z0-9][A-Za-z0-9_.-]{0,62}){0,3}$")
VERSION_RE = re.compile(r"^\d{1,6}\.\d{1,6}\.\d{1,6}$")
# Upload file names, as the browser sent them (the API already stored them under these names).
FILE_RE = re.compile(r"^[^/\\\x00-\x1f]{1,200}$")
SPDX_RE = re.compile(r"^[A-Za-z0-9.+-]{1,64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$")
MAX_FILES = 50


class JobError(ValueError):
    """A job that can't run as written. The message is shown to the person who asked for it."""


@dataclass
class Details:
    title: str = ""
    description: str = ""
    keywords: list[str] = field(default_factory=list)
    license: str = ""
    license_url: str = ""
    provider: str = ""
    provider_url: str = ""
    datetime: str = ""
    publisher: dict[str, str] = field(default_factory=dict)
    # The organization hosting the catalog (Organization > Site), written as the collection's host provider.
    host: dict[str, str] = field(default_factory=dict)


@dataclass
class Job:
    id: str
    kind: str
    source: str
    url: str = ""
    upload_id: str = ""
    files: list[str] = field(default_factory=list)
    layers: list[str] = field(default_factory=list)
    collection: str = ""
    item: str = ""
    append: bool = False
    # Upload new version: the uploaded file takes the place of the dataset's data instead of joining it.
    replace: bool = False
    # Catalog jobs: the dataset's folder, the catalog document that links it, and the version to restore.
    path: str = ""
    parent_key: str = ""
    version: str = ""
    # "restricted" for a dataset whose files are protected (restricted/<path>/), otherwise the public catalog.
    area: str = ""
    details: Details = field(default_factory=Details)
    requested_by: str = ""


def _str(value: Any, name: str, limit: int, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise JobError(f"{name} must be text")
    value = value.strip()
    if len(value) > limit:
        raise JobError(f"{name} is longer than {limit} characters")
    if required and not value:
        raise JobError(f"{name} is required")
    return value


def slugify(text: str) -> str:
    """A collection id from a title or file name: lower case, a-z 0-9 _ -, at most 63 characters."""
    slug = re.sub(r"[^a-z0-9_-]+", "-", text.lower()).strip("-_")
    return slug[:63].rstrip("-_") or "dataset"


def check_public_url(url: str, *, schemes: tuple[str, ...] = ("https",), resolve=socket.getaddrinfo) -> str:
    """Refuse URLs that point inside the stack's network.

    The task runs with AWS credentials it reads from 169.254.170.2, so a URL that reaches link-local, private or
    loopback addresses must never be fetched. A name is resolved here; every address it resolves to must be public.
    """
    parsed = urlparse(url)
    if parsed.scheme not in schemes:
        raise JobError(f"The link must start with {' or '.join(s + '://' for s in schemes)}")
    if parsed.scheme == "s3":
        if not parsed.netloc:
            raise JobError("The S3 link needs a bucket name")
        return url
    host = parsed.hostname
    if not host or parsed.username or parsed.password:
        raise JobError("The link has no host name, or includes a password")
    try:
        infos = resolve(host, parsed.port or 443, proto=socket.IPPROTO_TCP)
    except OSError as e:
        raise JobError(f"{host} could not be found") from e
    for info in infos:
        address = ipaddress.ip_address(info[4][0])
        if not address.is_global:
            raise JobError(f"{host} is not a public address")
    return url


def parse_job(raw: dict[str, Any], *, resolve=socket.getaddrinfo) -> Job:
    if not isinstance(raw, dict):
        raise JobError("The job is not a JSON object")
    job_id = _str(raw.get("id"), "id", 64, required=True)
    if not JOB_ID_RE.match(job_id):
        raise JobError("The job id is not valid")
    kind = raw.get("kind")
    if kind not in KINDS:
        raise JobError(f"kind must be one of {', '.join(KINDS)}")
    if kind in CATALOG_KINDS:
        return _catalog_job(raw, job_id, kind)
    src = raw.get("source") or {}
    if not isinstance(src, dict) or src.get("type") not in SOURCES:
        raise JobError(f"source.type must be one of {', '.join(SOURCES)}")
    job = Job(id=job_id, kind=kind, source=src["type"], requested_by=_str(raw.get("requestedBy"), "requestedBy", 200))

    if job.source == "upload":
        job.upload_id = _str(src.get("uploadId"), "source.uploadId", 64, required=True)
        if not JOB_ID_RE.match(job.upload_id):
            raise JobError("The upload id is not valid")
        files = src.get("files")
        if not isinstance(files, list) or not files:
            raise JobError("Choose at least one file")
        if len(files) > MAX_FILES:
            raise JobError(f"Add at most {MAX_FILES} files at a time")
        for name in files:
            if not isinstance(name, str) or not FILE_RE.match(name) or name in (".", ".."):
                raise JobError(f"{name!r} is not a usable file name")
        job.files = list(files)
    elif job.source == "external":
        job.url = check_public_url(_str(src.get("url"), "source.url", 2000, required=True), schemes=("https", "s3"), resolve=resolve)
    else:
        job.url = check_public_url(_str(src.get("url"), "source.url", 2000, required=True), resolve=resolve)
    if job.source in SERVICE_SOURCES:
        layers = src.get("layers") or []
        if not isinstance(layers, list) or not all(isinstance(x, str) and 0 < len(x) <= 200 and "," not in x for x in layers):
            raise JobError("source.layers must be a list of layer names")
        job.layers = layers

    target = raw.get("target") or {}
    if not isinstance(target, dict):
        raise JobError("target must be an object")
    job.collection = _str(target.get("collection"), "target.collection", 63)
    job.item = _str(target.get("item"), "target.item", 63)
    job.append = bool(target.get("append"))
    job.replace = bool(target.get("replace"))
    if job.replace:
        if job.source != "upload":
            raise JobError("Upload the file for the new version")
        job.append = True
    for name, value in (("collection", job.collection), ("item", job.item)):
        if value and not ID_RE.match(value):
            raise JobError(f"The {name} id may use only lower-case letters, digits, - and _ (got {value!r})")

    d = raw.get("details") or {}
    if not isinstance(d, dict):
        raise JobError("details must be an object")
    keywords = d.get("keywords") or []
    if not isinstance(keywords, list) or len(keywords) > 30:
        raise JobError("Use at most 30 tags")
    publisher = d.get("publisher") or {}
    if not isinstance(publisher, dict):
        raise JobError("details.publisher must be an object")
    host = d.get("host") or {}
    if not isinstance(host, dict):
        raise JobError("details.host must be an object")
    job.details = Details(
        title=_str(d.get("title"), "Title", 200),
        description=_str(d.get("description"), "Description", 5000),
        keywords=[_str(k, "Tag", 60) for k in keywords if isinstance(k, str) and k.strip()],
        license=_str(d.get("license"), "Licence", 64),
        license_url=_str(d.get("licenseUrl"), "Licence link", 2000),
        provider=_str(d.get("provider"), "Provider", 200),
        provider_url=_str(d.get("providerUrl"), "Provider link", 2000),
        datetime=_str(d.get("datetime"), "Date", 40),
        publisher={k: _str(publisher.get(k), f"publisher.{k}", 2000) for k in ("name", "email", "logo") if publisher.get(k)},
        host={k: _str(host.get(k), f"host.{k}", 2000) for k in ("name", "url", "email") if host.get(k)},
    )
    if job.details.license and not SPDX_RE.match(job.details.license):
        raise JobError("The licence must be an SPDX identifier such as CC-BY-4.0, or 'other'")
    if job.details.license == "other" and not job.details.license_url:
        raise JobError("A licence of 'other' needs a link to the licence text")
    for name, link in (
        ("Licence link", job.details.license_url),
        ("Provider link", job.details.provider_url),
        ("Publisher logo", job.details.publisher.get("logo", "")),
        ("Organization link", job.details.host.get("url", "")),
    ):
        if link and urlparse(link).scheme != "https":
            raise JobError(f"{name} must start with https://")
    if job.details.datetime and not DATE_RE.match(job.details.datetime):
        raise JobError("The date must look like 2026-12-09 or 2026-12-09T15:00Z")

    if job.kind == "publish":
        if not job.collection:
            raise JobError("Choose an id for the dataset")
        if not job.details.license:
            raise JobError("Choose a licence, so people know how they may use the data")
    return job


def _catalog_job(raw: dict[str, Any], job_id: str, kind: str) -> Job:
    """A delete, restore, check, protect or unprotect job. The API found the dataset; its folder must still be a plain path."""
    job = Job(id=job_id, kind=kind, source="catalog", requested_by=_str(raw.get("requestedBy"), "requestedBy", 200))
    if kind == "check":
        return job
    target = raw.get("target") or {}
    if not isinstance(target, dict):
        raise JobError("target must be an object")
    job.path = _str(target.get("path"), "target.path", 300, required=True)
    if not PATH_RE.match(job.path) or ".." in job.path.split("/"):
        raise JobError("The dataset's folder is not valid")
    job.collection = _str(target.get("collection"), "target.collection", 200)
    job.parent_key = _str(target.get("parentKey"), "target.parentKey", 400)
    if job.parent_key and (".." in job.parent_key.split("/") or not job.parent_key.endswith(".json")):
        raise JobError("The dataset's catalog is not valid")
    job.area = _str(target.get("area"), "target.area", 20)
    if job.area not in ("", "catalog", "restricted"):
        raise JobError("target.area must be catalog or restricted")
    if kind in ("protect", "unprotect") and not job.collection:
        raise JobError("Say which dataset to move")
    if kind == "restore":
        job.version = _str(target.get("version"), "target.version", 20, required=True)
        if not VERSION_RE.match(job.version):
            raise JobError("Say which version to restore, such as 1.0.2")
    return job

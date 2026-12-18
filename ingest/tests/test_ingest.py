"""Unit tests for the ingest worker. No Portolan, AWS or network: Portolan and the store are fakes.

An end-to-end run against real Portolan CLI and a local S3 is described in docs/add-data.md.
"""

import hashlib
import json
import socket
import sys
import tempfile
import unittest
import unittest.mock
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from regolith_ingest import catalog, overviews, staging  # noqa: E402
from regolith_ingest.catalog_ops import health_findings, restore_plan  # noqa: E402
from regolith_ingest.jobs import Details, JobError, check_public_url, parse_job, slugify  # noqa: E402
from regolith_ingest.portolan import Portolan, PortolanError, parse_report  # noqa: E402
from regolith_ingest.runner import Settings, Status, Steps, run_job  # noqa: E402


def resolver(address):
    return lambda host, port, proto=0: [(socket.AF_INET, socket.SOCK_STREAM, proto, "", (address, port))]


PUBLIC = resolver("93.184.216.34")
JOB_ID = "a1b2c3d4-0000-4000-8000-000000000001"
UPLOAD_ID = "u1b2c3d4-0000-4000-8000-000000000001"


def publish_job(**over):
    job = {
        "id": JOB_ID,
        "kind": "publish",
        "source": {"type": "upload", "uploadId": UPLOAD_ID, "files": ["parks.geojson"]},
        "target": {"collection": "parks"},
        "details": {"title": "Parks", "license": "CC-BY-4.0", "publisher": {"name": "Ada"}},
    }
    job.update(over)
    return job


class JobTests(unittest.TestCase):
    def test_a_good_job_parses(self):
        job = parse_job(publish_job(), resolve=PUBLIC)
        self.assertEqual((job.kind, job.source, job.collection, job.files), ("publish", "upload", "parks", ["parks.geojson"]))

    def test_ids_that_would_escape_a_path_are_refused(self):
        for bad in ("../x", "Parks", "a/b", "", "x" * 64):
            with self.subTest(bad=bad), self.assertRaises(JobError):
                parse_job(publish_job(target={"collection": bad}), resolve=PUBLIC)
        for bad in ("../job.json", "a/b.tif", "..", "x\x00y"):
            with self.subTest(bad=bad), self.assertRaises(JobError):
                parse_job(publish_job(source={"type": "upload", "uploadId": UPLOAD_ID, "files": [bad]}), resolve=PUBLIC)

    def test_publishing_needs_a_licence(self):
        with self.assertRaisesRegex(JobError, "licence"):
            parse_job(publish_job(details={"title": "Parks"}), resolve=PUBLIC)
        with self.assertRaisesRegex(JobError, "link"):
            parse_job(publish_job(details={"license": "other"}), resolve=PUBLIC)

    def test_urls_inside_the_stack_are_refused(self):
        # The task reads its AWS credentials from 169.254.170.2; nothing a person types may reach it.
        for address in ("169.254.170.2", "169.254.169.254", "10.0.0.5", "127.0.0.1", "::1", "fd00::1"):
            with self.subTest(address=address), self.assertRaisesRegex(JobError, "not a public address"):
                check_public_url("https://example.org/data.zip", resolve=resolver(address))
        for url in ("http://example.org/x", "file:///etc/passwd", "ftp://example.org/x", "https://user:pw@example.org/x"):
            with self.subTest(url=url), self.assertRaises(JobError):
                check_public_url(url, resolve=PUBLIC)
        self.assertEqual(check_public_url("https://example.org/x.tif", resolve=PUBLIC), "https://example.org/x.tif")
        self.assertEqual(check_public_url("s3://bucket/x/*", schemes=("https", "s3"), resolve=PUBLIC), "s3://bucket/x/*")

    def test_slugify(self):
        self.assertEqual(slugify("Parks & Open Space (2024)"), "parks-open-space-2024")
        self.assertEqual(slugify("!!!"), "dataset")


class StagingTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())

    def zip_with(self, *names):
        path = self.dir / "a.zip"
        with zipfile.ZipFile(path, "w") as z:
            for n in names:
                z.writestr(n, "x")
        return path

    def test_unzip_refuses_paths_outside_the_folder(self):
        for bad in ("../evil.txt", "/etc/evil", "a/../../evil", "C:/evil"):
            with self.subTest(bad=bad), self.assertRaises(JobError):
                staging.unzip(self.zip_with("ok.shp", bad), self.dir / "out")

    def test_unzip_flattens_and_skips_mac_debris(self):
        files = staging.unzip(self.zip_with("data/roads.shp", "data/roads.dbf", "__MACOSX/data/._roads.shp", "x.gdb/a0000001.gdbtable"), self.dir / "out")
        self.assertEqual(sorted(p.relative_to(self.dir / "out").as_posix() for p in files), ["roads.dbf", "roads.shp", "x.gdb/a0000001.gdbtable"])

    def test_layout_puts_vectors_in_the_collection_and_rasters_in_items(self):
        stage = self.dir / "s"
        stage.mkdir()
        for n in ("roads.shp", "roads.dbf", "notes.docx"):
            (stage / n).write_text("x")
        targets, skipped = staging.layout(sorted(stage.iterdir()), self.dir / "cat", "roads")
        self.assertEqual((targets, skipped), (["roads"], ["notes.docx"]))
        self.assertTrue((self.dir / "cat/roads/roads.shp").exists())

        (stage / "t.tif").write_text("x")
        targets, _ = staging.layout([stage / "t.tif"], self.dir / "cat", "temp", datetime="2026-12-09T15:00Z")
        self.assertEqual(targets, ["temp/2026-12-09"])

    def test_layout_refuses_mixed_rasters_and_vectors(self):
        stage = self.dir / "s"
        stage.mkdir()
        for n in ("t.tif", "roads.gpkg"):
            (stage / n).write_text("x")
        with self.assertRaisesRegex(JobError, "separate"):
            staging.layout(sorted(stage.iterdir()), self.dir / "cat", "x")

    def test_download_refuses_a_connection_that_reached_a_private_address(self):
        # DNS rebinding: the name passed the first check, then resolved inside the network when the download connected.
        sock = unittest.mock.Mock()
        sock.getpeername.return_value = ("169.254.170.2", 443)
        with self.assertRaises(JobError):
            staging.check_peer(sock)
        sock.close.assert_called_once()
        sock.getpeername.return_value = ("93.184.215.14", 443)
        staging.check_peer(sock)

    def test_download_uses_the_checked_connection(self):
        built = []

        def build_opener(*handlers):
            built.extend(handlers)
            raise RuntimeError("stop before the network")

        with (
            unittest.mock.patch.object(staging, "check_public_url"),
            unittest.mock.patch.object(staging.urllib.request, "build_opener", build_opener),
            self.assertRaises(RuntimeError),
        ):
            staging.download("https://example.org/x.zip", Path(tempfile.mkdtemp()))
        self.assertTrue(any(isinstance(h, staging._PublicHTTPSHandler) for h in built))

    def test_download_refuses_a_redirect_into_the_stack(self):
        handler = staging._NoPrivateRedirects()
        with unittest.mock.patch("socket.getaddrinfo", resolver("169.254.170.2")), self.assertRaises(JobError):
            handler.redirect_request(None, None, 302, "Found", {}, "https://internal.example/creds")


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())

    def test_rebase_keeps_the_published_catalog_and_adds_the_new_dataset(self):
        catalog.write_json(self.dir / "catalog.json", {"id": "inspect", "title": "Wrong", "links": [{"rel": "child", "href": "./parks/collection.json"}]})
        catalog.write_json(self.dir / "versions.json", {"collections": {"parks": {"current_version": "1.0.0"}}})
        remote = {
            "id": "olympia",
            "title": "Olympia",
            "links": [{"rel": "root", "href": "./catalog.json"}, {"rel": "child", "href": "./roads/collection.json"}],
        }
        added = catalog.rebase_root(self.dir, remote, {"collections": {"roads": {"current_version": "2.0.0"}}})
        doc = catalog.read_json(self.dir / "catalog.json")
        self.assertEqual((doc["id"], doc["title"]), ("olympia", "Olympia"))
        self.assertEqual([link["href"] for link in doc["links"] if link["rel"] == "child"], ["./roads/collection.json", "./parks/collection.json"])
        self.assertEqual(added, ["parks/collection.json"])
        self.assertEqual(sorted(catalog.read_json(self.dir / "versions.json")["collections"]), ["parks", "roads"])

    def test_details_land_in_the_collection(self):
        path = self.dir / "collection.json"
        catalog.write_json(path, {"id": "parks", "title": "Parks", "links": [], "assets": {"parks": {"type": "application/vnd.apache.parquet"}}})
        d = Details(
            title="City parks",
            description="Every park",
            keywords=["parks"],
            license="CC-BY-4.0",
            provider="City of Olympia",
            provider_url="https://olympiawa.gov",
            publisher={"name": "Ada", "logo": "https://img.example/c.png"},
        )
        doc = catalog.apply_details(path, d, now="2026-12-09T00:00:00Z", new=True, host={"name": "Olympia data", "url": "https://d1.cloudfront.net/"})
        self.assertEqual(doc["title"], "City parks")
        self.assertEqual(doc["contacts"], [{"name": "Ada", "roles": ["publisher"], "logo": {"href": "https://img.example/c.png", "rel": "icon"}}])
        self.assertEqual([p["roles"] for p in doc["providers"]], [["producer", "licensor"], ["host"]])
        self.assertIn({"rel": "via", "href": "https://olympiawa.gov", "type": "text/html", "title": "City of Olympia"}, doc["links"])
        self.assertEqual(doc["assets"]["parks"]["title"], "City parks (GeoParquet)")
        self.assertTrue(doc["assets"]["parks"]["description"].startswith("City parks as GeoParquet"))
        self.assertEqual((doc["created"], doc["updated"]), ("2026-12-09T00:00:00Z", "2026-12-09T00:00:00Z"))

        later = catalog.apply_details(path, Details(license="CC-BY-4.0", publisher={"name": "Someone else"}), now="2026-12-10T00:00:00Z", new=False)
        self.assertEqual(later["created"], "2026-12-09T00:00:00Z", "adding to a dataset keeps when it was first published")
        self.assertEqual(later["updated"], "2026-12-10T00:00:00Z")
        self.assertEqual(later["contacts"][0]["name"], "Ada", "the first publisher stays the byline")

    def test_the_readme_says_where_the_data_comes_from(self):
        readme = self.dir / "README.md"
        readme.write_text("# City parks\n\nEvery park.\n", encoding="utf-8")
        self.assertFalse(catalog.note_source(self.dir, Details(license="CC-BY-4.0")), "no source named, nothing made up")
        d = Details(license="CC-BY-4.0", provider="City of Olympia", provider_url="https://olympiawa.gov")
        self.assertTrue(catalog.note_source(self.dir, d))
        self.assertTrue(readme.read_text(encoding="utf-8").endswith("## Source\n\nProduced by [City of Olympia](https://olympiawa.gov).\n"))
        self.assertFalse(catalog.note_source(self.dir, d), "written once")


class OverviewTests(unittest.TestCase):
    """Web Mercator overviews for rasters in other projections (the GDAL work itself is faked)."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()) / "relief"
        (self.dir / "a").mkdir(parents=True)
        (self.dir / "a" / "a.tif").write_bytes(b"tif")
        catalog.write_json(self.dir / "collection.json", {"id": "relief", "assets": {}})
        self.item = self.dir / "a" / "a.json"
        catalog.write_json(
            self.item,
            {"id": "a", "properties": {"proj:code": "EPSG:2056"}, "assets": {"data": {"href": "./a.tif", "type": overviews.COG_TYPE, "roles": ["data"]}}},
        )
        self.made = []

    def run_overviews(self, code):
        def writer(source, target):
            self.made.append((source.name, target.name))
            target.write_bytes(b"web")

        return overviews.web_overviews(self.dir, writer=writer, crs_of=lambda p: code, grid_of=lambda p: {"proj:shape": [1, 1]})

    def test_a_raster_in_another_projection_gets_a_visual_overview_once(self):
        written = self.run_overviews(2056)
        self.assertEqual([p.name for p in written], ["a.web.tif"])
        visual = catalog.read_json(self.item)["assets"]["visual"]
        self.assertEqual((visual["href"], visual["roles"], visual["proj:code"], visual["file:size"]), ("./a.web.tif", ["visual"], "EPSG:3857", 3))
        self.assertEqual(visual["file:checksum"], "1220" + hashlib.sha256(b"web").hexdigest())
        self.assertEqual(self.run_overviews(2056), [], "an object with a visual asset is left alone")

    def test_web_mercator_and_unprojected_rasters_need_none(self):
        self.assertEqual(self.run_overviews(3857), [])
        self.assertEqual(self.run_overviews(None), [])
        self.assertNotIn("visual", catalog.read_json(self.item)["assets"])

    def test_the_publish_step_uploads_overviews_before_the_push(self):
        store = FakeStore()
        steps = Steps(parse_job(publish_job()), Settings("work", "cat"), store, FakePortolan(), Status(JOB_ID, "publish", lambda doc: None), self.dir.parent)
        steps.root = self.dir.parent
        catalog.write_json(self.dir.parent / "catalog.json", {"id": "c", "links": [{"rel": "child", "href": "./relief/collection.json"}]})
        steps.collections = ["relief"]
        steps.overviews = [self.dir / "a" / "a.web.tif"]
        (self.dir / "a" / "a.web.tif").write_bytes(b"web")
        order = []
        steps.portolan.run = lambda args, cwd, check=True: order.append(("push", ("cat", "catalog/relief/a/a.web.tif") in store.objects)) or {"success": True}
        steps.publish()
        self.assertEqual(store.objects[("cat", "catalog/relief/a/a.web.tif")], {"uploaded": "web", "type": overviews.COG_TYPE})
        self.assertEqual(order, [("push", True)])


class FakeStore:
    def __init__(self, files=None):
        self.objects = {}
        self.files = files or {}
        self.invalidations = []
        self.history = {}
        self.copied = []
        self.deleted = []

    def get_json(self, bucket, key):
        return self.objects.get((bucket, key))

    def put_json(self, bucket, key, doc):
        self.objects[(bucket, key)] = json.loads(json.dumps(doc))

    def download(self, bucket, key, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(self.files.get(key, b"x"))

    def list_keys(self, bucket, prefix):
        return [k for (b, k) in self.objects if b == bucket and k.startswith(prefix)]

    def invalidate(self, distribution_id, paths):
        self.invalidations.append(paths)

    def upload(self, bucket, key, path, content_type):
        self.objects[(bucket, key)] = {"uploaded": path.read_bytes().decode(), "type": content_type}

    # The versioned catalog bucket: (bucket, key) -> [(version_id, when, doc or None for a delete marker)].
    def list_versions(self, bucket, prefix):
        out = []
        for (b, k), history in getattr(self, "history", {}).items():
            if b != bucket or not k.startswith(prefix):
                continue
            for i, (vid, when, doc) in enumerate(history):
                entry = {"Key": k, "VersionId": vid, "LastModified": when, "IsLatest": i == len(history) - 1}
                if doc is None:
                    entry["DeleteMarker"] = True
                out.append(entry)
        return out

    def copy_version(self, bucket, key, version_id):
        doc = next(d for v, _, d in self.history[(bucket, key)] if v == version_id)
        self.copied.append((key, version_id))
        self.objects[(bucket, key)] = doc

    def copy_key(self, bucket, source, target):
        self.objects[(bucket, target)] = json.loads(json.dumps(self.objects[(bucket, source)]))

    def delete_key(self, bucket, key):
        self.deleted.append(key)
        self.objects.pop((bucket, key), None)


class FakePortolan(Portolan):
    """Answers like Portolan does, and makes the files `add` would make."""

    def __init__(self, fail_on=None):
        super().__init__(log=lambda line: None)
        self.calls = []
        self.fail_on = fail_on

    def run(self, args, cwd, *, check=True):
        self.calls.append(args)
        if args[0] == self.fail_on:
            raise PortolanError(args[0], ["parks.geojson: could not read the file"])
        if args[0] == "init":
            catalog.write_json(Path(cwd) / "catalog.json", {"id": args[args.index("--id") + 1], "links": []})
            catalog.write_json(Path(cwd) / "versions.json", {"collections": {}})
        if args[0] == "add":
            for target in [a for a in args[1:] if not a.startswith("--")][:1]:
                coll = Path(cwd) / target.split("/")[0]
                catalog.write_json(coll / "collection.json", {"id": coll.name, "title": coll.name.title(), "links": [], "geoparquet:feature_count": 3})
                doc = catalog.read_json(Path(cwd) / "catalog.json")
                doc["links"].append({"rel": "child", "href": f"./{coll.name}/collection.json"})
                catalog.write_json(Path(cwd) / "catalog.json", doc)
        if args[0] == "check":
            return {"success": False, "data": {"findings": [{"severity": "error", "rule_id": "PTL-X", "message": "m", "path": "parks/collection.json"}]}}
        return {"success": True, "data": {}}

    def readme(self, root, collection):
        return True


class RunnerTests(unittest.TestCase):
    def run_job(self, job, store=None, portolan=None, resolve=PUBLIC):
        store = store or FakeStore()
        store.objects[("work", f"jobs/{JOB_ID}/job.json")] = job
        portolan = portolan or FakePortolan()
        with unittest.mock.patch("socket.getaddrinfo", resolve):
            status = run_job(JOB_ID, Settings("work", "cat", distribution_id="E1"), store, portolan)
        return status, store, portolan

    def test_a_publish_job_converts_describes_checks_pushes_and_clears_the_cache(self):
        store = FakeStore()
        store.objects[("cat", "catalog/catalog.json")] = {"id": "olympia", "title": "Olympia", "links": []}
        status, store, portolan = self.run_job(publish_job(), store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        self.assertEqual([s["state"] for s in status["steps"]], ["done"] * 5)
        self.assertEqual([c[0] for c in portolan.calls], ["init", "add", "check", "push"])
        self.assertIn(["init", "--auto", "--json", "--id", "olympia", "--license", "CC-BY-4.0", "--title", "Olympia"], portolan.calls)
        self.assertEqual(portolan.calls[-1], ["push", "s3://cat/catalog", "--collection", "parks", "--json"])
        self.assertEqual(store.invalidations, [["/catalog/catalog.json", "/catalog/versions.json", "/catalog/parks/*"]])
        self.assertEqual(status["result"]["findings"]["parks"][0]["rule_id"], "PTL-X")
        self.assertEqual(store.objects[("work", f"jobs/{JOB_ID}/status.json")]["state"], "succeeded")

    def test_a_dataset_id_already_in_the_catalog_is_not_overwritten(self):
        store = FakeStore()
        store.objects[("cat", "catalog/catalog.json")] = {"id": "olympia", "links": [{"rel": "child", "href": "./parks/collection.json"}]}
        status, _, portolan = self.run_job(publish_job(), store)
        self.assertEqual(status["state"], "failed")
        self.assertIn("already has a dataset called parks", status["error"])
        self.assertNotIn("push", [c[0] for c in portolan.calls])

    def test_portolan_errors_reach_the_person(self):
        status, _, _ = self.run_job(publish_job(), portolan=FakePortolan(fail_on="add"))
        self.assertEqual(status["state"], "failed")
        self.assertEqual(status["error"], "parks.geojson: could not read the file")
        self.assertEqual([s["state"] for s in status["steps"]], ["done", "failed", "waiting", "waiting", "waiting"])

    def test_a_bad_job_fails_without_running_anything(self):
        status, _, portolan = self.run_job(publish_job(source={"type": "url", "url": "https://metadata.internal/x"}), resolve=resolver("169.254.169.254"))
        self.assertEqual(status["state"], "failed")
        self.assertEqual(portolan.calls, [])

    def test_inspect_publishes_nothing(self):
        status, store, portolan = self.run_job(publish_job(kind="inspect", target={}, details={}))
        self.assertEqual(status["state"], "succeeded", status["error"])
        self.assertEqual([c[0] for c in portolan.calls], ["init", "add", "check"])
        self.assertEqual(status["result"]["datasets"][0]["featureCount"], 3)
        self.assertEqual(store.invalidations, [])


def at(day):
    return datetime(2026, 12, day, 12, tzinfo=UTC)


VERSIONS = {
    "current_version": "1.0.1",
    "versions": [
        {"version": "1.0.0", "created": "2026-12-01T12:00:00+00:00", "assets": {"parks.parquet": {}}, "changes": ["parks.parquet"]},
        {"version": "1.0.1", "created": "2026-12-05T12:00:00+00:00", "assets": {"parks.parquet": {}, "extra.parquet": {}}, "changes": ["extra.parquet"]},
    ],
}


class CatalogJobTests(unittest.TestCase):
    def run_job(self, job, store):
        store.objects[("work", f"jobs/{JOB_ID}/job.json")] = {"id": JOB_ID, **job}
        return run_job(JOB_ID, Settings("work", "cat", distribution_id="E1", public_url="https://maps.example.org/"), store, FakePortolan())

    def test_catalog_jobs_take_only_plain_paths_and_versions(self):
        ok = parse_job({"id": JOB_ID, "kind": "restore", "target": {"path": "weather/temp", "version": "1.0.0", "parentKey": "catalog/weather/catalog.json"}})
        self.assertEqual((ok.path, ok.version, ok.parent_key), ("weather/temp", "1.0.0", "catalog/weather/catalog.json"))
        for target in ({"path": "../x", "version": "1.0.0"}, {"path": "a", "version": "latest"}, {"path": "a/../../b", "version": "1.0.0"}):
            with self.subTest(target=target), self.assertRaises(JobError):
                parse_job({"id": JOB_ID, "kind": "restore", "target": target})

    def test_restore_puts_back_the_files_a_version_had_and_logs_a_new_version(self):
        store = FakeStore()
        store.history = {
            ("cat", "catalog/parks/parks.parquet"): [("v1", at(1), {"n": 1}), ("v2", at(5), {"n": 2})],
            ("cat", "catalog/parks/extra.parquet"): [("e1", at(5), {"x": 1})],
            ("cat", "catalog/parks/collection.json"): [("c1", at(1), {"id": "parks", "title": "Old"}), ("c2", at(6), {"id": "parks", "title": "New"})],
        }
        for (b, k), h in store.history.items():
            store.objects[(b, k)] = h[-1][2]
        store.objects[("cat", "catalog/parks/versions.json")] = json.loads(json.dumps(VERSIONS))
        store.objects[("cat", "catalog/versions.json")] = {"collections": {"parks": {"current_version": "1.0.1"}}}
        status = self.run_job({"kind": "restore", "target": {"path": "parks", "collection": "parks", "version": "1.0.0"}}, store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        self.assertEqual(sorted(store.copied), [("catalog/parks/collection.json", "c1"), ("catalog/parks/parks.parquet", "v1")])
        self.assertEqual(store.deleted, ["catalog/parks/extra.parquet"])
        log = store.objects[("cat", "catalog/parks/versions.json")]
        self.assertEqual((log["current_version"], log["versions"][-1]["message"]), ("1.0.2", "Restored from 1.0.0"))
        self.assertEqual(store.objects[("cat", "catalog/versions.json")]["collections"]["parks"]["current_version"], "1.0.2")
        self.assertEqual(store.invalidations, [["/catalog/parks/*", "/catalog/versions.json"]])

    def test_the_current_version_is_not_restored(self):
        store = FakeStore()
        store.objects[("cat", "catalog/parks/versions.json")] = json.loads(json.dumps(VERSIONS))
        status = self.run_job({"kind": "restore", "target": {"path": "parks", "version": "1.0.1"}}, store)
        self.assertEqual(status["state"], "failed")
        self.assertIn("already the current one", status["error"])

    def test_restore_plan_leaves_untouched_files_alone(self):
        versions = [{"Key": "p/a", "VersionId": "1", "LastModified": at(1), "IsLatest": True}]
        self.assertEqual(restore_plan(versions, at(3)), ([], []))

    def test_delete_unlinks_the_dataset_then_deletes_its_files(self):
        store = FakeStore()
        store.objects[("cat", "catalog/catalog.json")] = {
            "links": [{"rel": "child", "href": "./parks/collection.json"}, {"rel": "child", "href": "./roads/collection.json"}]
        }
        store.objects[("cat", "catalog/parks/collection.json")] = {"id": "parks"}
        store.objects[("cat", "catalog/parks/parks.parquet")] = {}
        store.objects[("cat", "catalog/versions.json")] = {"collections": {"parks": {}, "roads": {}}}
        status = self.run_job({"kind": "delete", "target": {"path": "parks", "collection": "parks", "parentKey": "catalog/catalog.json"}}, store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        self.assertEqual(store.objects[("cat", "catalog/catalog.json")]["links"], [{"rel": "child", "href": "./roads/collection.json"}])
        self.assertEqual(sorted(store.deleted), ["catalog/parks/collection.json", "catalog/parks/parks.parquet"])
        self.assertEqual(list(store.objects[("cat", "catalog/versions.json")]["collections"]), ["roads"])

    def protected_catalog(self):
        store = FakeStore()
        store.objects[("cat", "catalog/catalog.json")] = {
            "type": "Catalog",
            "links": [{"rel": "child", "href": "./secret-wells/collection.json", "title": "Secret wells"}, {"rel": "child", "href": "./roads/collection.json"}],
        }
        store.objects[("cat", "catalog/secret-wells/collection.json")] = {
            "type": "Collection",
            "id": "secret-wells",
            "title": "Secret wells",
            "links": [{"rel": "root", "href": "../catalog.json"}, {"rel": "parent", "href": "../catalog.json"}, {"rel": "item", "href": "./w/w.json"}],
            "assets": {"thumbnail": {"href": "./thumbnails/t.png"}},
        }
        store.objects[("cat", "catalog/secret-wells/w/w.json")] = {"type": "Feature", "links": [{"rel": "root", "href": "../../catalog.json"}]}
        store.objects[("cat", "catalog/secret-wells/w/w.parquet")] = {"bytes": "Secret wells data"}
        store.objects[("cat", "catalog/secret-wells/versions.json")] = {"collection": "secret-wells"}
        store.objects[("cat", "catalog/roads/collection.json")] = {"type": "Collection", "id": "roads"}
        store.objects[("cat", "catalog/versions.json")] = {"collections": {"secret-wells": {"title": "Secret wells"}, "roads": {}}}
        return store

    def test_protecting_a_dataset_leaves_nothing_public_that_names_it(self):
        """The leak test: after a protect job, no key outside restricted/ mentions the dataset's id or title."""
        store = self.protected_catalog()
        target = {"path": "secret-wells", "collection": "secret-wells", "parentKey": "catalog/catalog.json"}
        status = self.run_job({"kind": "protect", "target": target}, store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        public = {k: v for (b, k), v in store.objects.items() if b == "cat" and not k.startswith("restricted/")}
        for key, doc in public.items():
            text = json.dumps(doc).lower()
            self.assertNotIn("secret-wells", text, key)
            self.assertNotIn("secret wells", text, key)
            self.assertFalse(key.startswith("catalog/secret-wells/"), key)
        self.assertEqual(public["catalog/catalog.json"]["links"], [{"rel": "child", "href": "./roads/collection.json"}])
        moved = store.objects[("cat", "restricted/secret-wells/collection.json")]
        self.assertEqual([link["href"] for link in moved["links"]], ["/catalog/catalog.json", "/catalog/catalog.json", "./w/w.json"])
        self.assertEqual(store.objects[("cat", "restricted/secret-wells/w/w.json")]["links"][0]["href"], "/catalog/catalog.json")
        self.assertEqual(store.objects[("cat", "restricted/secret-wells/w/w.parquet")], {"bytes": "Secret wells data"})
        record = store.objects[("work", "protected/secret-wells.json")]
        self.assertEqual((record["state"], record["path"], record["parentKey"]), ("protected", "secret-wells", "catalog/catalog.json"))
        self.assertIn("/catalog/secret-wells/*", store.invalidations[-1])

    def test_unprotecting_puts_the_dataset_back_as_it_was(self):
        store = self.protected_catalog()
        before = json.loads(json.dumps({"|".join(k): v for k, v in store.objects.items()}))
        before = {tuple(k.split("|")): v for k, v in before.items()}
        target = {"path": "secret-wells", "collection": "secret-wells", "parentKey": "catalog/catalog.json"}
        self.assertEqual(self.run_job({"kind": "protect", "target": target}, store)["state"], "succeeded")
        status = self.run_job({"kind": "unprotect", "target": {**target, "area": "restricted"}}, store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        after = {k: v for k, v in store.objects.items() if not k[0] == "work"}
        before_links = sorted(json.dumps(link, sort_keys=True) for link in before[("cat", "catalog/catalog.json")]["links"])
        self.assertEqual(sorted(json.dumps(link, sort_keys=True) for link in after.pop(("cat", "catalog/catalog.json"))["links"]), before_links)
        before.pop(("cat", "catalog/catalog.json"))
        self.maxDiff = None
        after[("cat", "catalog/versions.json")].pop("updated", None)  # the root log says when it last changed
        self.assertEqual(after, before)
        self.assertNotIn(("work", "protected/secret-wells.json"), store.objects)

    def test_unprotect_refuses_a_dataset_that_isnt_protected(self):
        status = self.run_job({"kind": "unprotect", "target": {"path": "roads", "collection": "roads"}}, self.protected_catalog())
        self.assertEqual(status["state"], "failed")
        self.assertIn("aren't protected", status["error"])

    def test_deleting_a_protected_dataset_deletes_its_record_too(self):
        store = self.protected_catalog()
        target = {"path": "secret-wells", "collection": "secret-wells", "parentKey": "catalog/catalog.json"}
        self.run_job({"kind": "protect", "target": target}, store)
        status = self.run_job({"kind": "delete", "target": {**target, "area": "restricted"}}, store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        self.assertFalse([k for (b, k) in store.objects if k.startswith("restricted/")])
        self.assertNotIn(("work", "protected/secret-wells.json"), store.objects)

    def test_a_check_reads_the_documents_and_writes_the_findings(self):
        store = FakeStore()
        store.objects[("cat", "catalog/catalog.json")] = {}
        store.objects[("cat", "catalog/parks/collection.json")] = {}
        store.objects[("cat", "catalog/parks/parks.parquet")] = {}
        status = self.run_job({"kind": "check"}, store)
        self.assertEqual(status["state"], "succeeded", status["error"])
        health = store.objects[("work", "health/latest.json")]
        self.assertEqual((health["state"], health["findings"][0]["rule"], health["findings"][0]["dataset"]), ("idle", "PTL-X", "parks"))

    def test_a_failed_check_says_why_on_the_status_page(self):
        status = self.run_job({"kind": "check"}, FakeStore())
        self.assertEqual(status["state"], "failed")
        self.assertIn("nothing to check", status["error"])

    def test_findings_sort_errors_first(self):
        report = {
            "data": {"findings": [{"severity": "info", "message": "i", "path": "catalog.json"}, {"severity": "error", "message": "e", "path": "a/b.json"}]}
        }
        self.assertEqual([f["severity"] for f in health_findings(report)], ["error", "info"])

    def test_findings_keep_the_rule_wording_and_who_can_fix_it(self):
        report = {
            "data": {
                "findings": [
                    {
                        "severity": "warning",
                        "rule_id": "PTL-AST-010",
                        "message": "asset 'data' has no description",
                        "path": "parks/collection.json",
                        "requirement": "Give the asset a title and a description.",
                        "remediation": "instruct",
                    },
                    {"severity": "info", "message": "m", "path": "catalog.json", "remediation": "whatever"},
                ]
            }
        }
        first, second = health_findings(report)
        self.assertEqual((first["requirement"], first["remediation"]), ("Give the asset a title and a description.", "instruct"))
        self.assertNotIn("remediation", second)


class ReplaceTests(unittest.TestCase):
    def test_a_new_version_takes_the_old_data_file_s_name(self):
        from regolith_ingest.runner import Steps

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "catalog"
            coll = root / "parks"
            coll.mkdir(parents=True)
            (coll / "parks.parquet").write_text("old")
            (coll / "parks.geojson").write_text("old")
            catalog.write_json(
                coll / "collection.json",
                {
                    "assets": {
                        "parks": {"href": "./parks.parquet", "roles": ["data"]},
                        "src": {"href": "./parks.geojson", "roles": ["source"]},
                        "t": {"href": "./t.jpg", "roles": ["thumbnail"]},
                    }
                },
            )
            staged = Path(tmp) / "staged"
            staged.mkdir()
            upload = staged / "parks-2026.shp"
            upload.write_text("new")
            (staged / "parks-2026.dbf").write_text("new")
            steps = Steps.__new__(Steps)
            steps.root = root
            steps.status = SimpleNamespace(note=lambda line: None)
            files = steps.take_place_of("parks", [upload, staged / "parks-2026.dbf"])
            self.assertEqual(sorted(p.name for p in files), ["parks.dbf", "parks.shp"])
            self.assertFalse((coll / "parks.parquet").exists())
            self.assertEqual(list(catalog.read_json(coll / "collection.json")["assets"]), ["t"])


class PortolanTests(unittest.TestCase):
    def test_reports_are_parsed_after_log_lines(self):
        self.assertEqual(parse_report('Endpoint x\n→ Pulling\n{"success": true}'), {"success": True})

    def test_a_failed_command_raises_with_portolan_s_messages(self):
        out = json.dumps({"success": False, "errors": [{"message": "bad"}], "data": {"failures": [{"path": "/x/a.shp", "error": "no .prj"}]}})
        p = Portolan(runner=lambda *a, **k: SimpleNamespace(returncode=1, stdout=out, stderr=""), log=lambda line: None)
        with self.assertRaises(PortolanError) as ctx:
            p.add(Path("."), ["a"])
        self.assertEqual(ctx.exception.messages, ["bad", "a.shp: no .prj"])

    def test_secrets_are_kept_out_of_the_log(self):
        lines = []
        p = Portolan(runner=lambda *a, **k: SimpleNamespace(returncode=0, stdout="{}", stderr=""), log=lines.append)
        p.run(["extract", "arcgis", "https://x", "--token", "SECRET"], Path("."))
        self.assertNotIn("SECRET", "".join(lines))


if __name__ == "__main__":
    unittest.main()

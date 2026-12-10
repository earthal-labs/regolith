"""Unit tests for lib/catalog_emptier.py with fake S3, CloudFormation and response endpoint (no AWS)."""

import importlib.util
import json
import os
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("catalog_emptier", os.path.join(os.path.dirname(__file__), "..", "lib", "catalog_emptier.py"))
emptier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(emptier)


class FakeS3:
    def __init__(self, keys, page=2, missing=False):
        self.objects = [{"Key": k, "VersionId": "v1"} for k in keys]
        self.page, self.missing, self.deletes = page, missing, 0

    def list_object_versions(self, Bucket, MaxKeys):
        if self.missing:
            e = Exception("gone")
            e.response = {"Error": {"Code": "NoSuchBucket"}}
            raise e
        return {"Versions": self.objects[: self.page]}

    def delete_objects(self, Bucket, Delete):
        gone = {o["Key"] for o in Delete["Objects"]}
        self.objects = [o for o in self.objects if o["Key"] not in gone]
        self.deletes += 1
        return {}


class FakeCfn:
    def __init__(self, status):
        self.status = status

    def describe_stacks(self, StackName):
        return {"Stacks": [{"StackStatus": self.status}]}


class Context:
    log_stream_name = "stream"


def event(kind):
    return {
        "RequestType": kind,
        "ResponseURL": "https://example.invalid/r",
        "StackId": "arn:stack",
        "RequestId": "req",
        "LogicalResourceId": "CatalogEmptier",
        "ResourceProperties": {"BucketName": "b"},
    }


class EmptierTest(unittest.TestCase):
    def run_handler(self, kind, s3, cfn):
        sent = []
        with mock.patch.object(emptier.urllib.request, "urlopen", lambda req, timeout: sent.append(json.loads(req.data))):
            emptier.handler(event(kind), Context(), s3=s3, cfn=cfn)
        self.assertEqual(len(sent), 1)
        return sent[0]

    def test_empties_every_page_when_the_stack_is_deleted(self):
        s3 = FakeS3(["catalog/catalog.json", "catalog/a.parquet", "viewer/index.html"], page=2)
        reply = self.run_handler("Delete", s3, FakeCfn("DELETE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "SUCCESS")
        self.assertEqual(s3.objects, [])
        self.assertEqual(s3.deletes, 2)

    def test_leaves_data_alone_when_only_the_resource_is_removed(self):
        # CatalogOnDelete switched back to Retain: the stack is updating, not deleting.
        s3 = FakeS3(["catalog/catalog.json"])
        reply = self.run_handler("Delete", s3, FakeCfn("UPDATE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "SUCCESS")
        self.assertEqual(len(s3.objects), 1)

    def test_create_and_update_do_nothing(self):
        for kind in ("Create", "Update"):
            s3 = FakeS3(["catalog/catalog.json"])
            self.assertEqual(self.run_handler(kind, s3, FakeCfn("DELETE_IN_PROGRESS"))["Status"], "SUCCESS")
            self.assertEqual(len(s3.objects), 1)

    def test_a_missing_bucket_counts_as_empty(self):
        reply = self.run_handler("Delete", FakeS3([], missing=True), FakeCfn("DELETE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "SUCCESS")

    def test_reports_failure_instead_of_hanging(self):
        class Broken(FakeS3):
            def delete_objects(self, Bucket, Delete):
                return {"Errors": [{"Key": "x", "Code": "AccessDenied"}]}

        reply = self.run_handler("Delete", Broken(["x"]), FakeCfn("DELETE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "FAILED")
        self.assertIn("AccessDenied", reply["Reason"])


if __name__ == "__main__":
    unittest.main()

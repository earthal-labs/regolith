"""Unit tests for lib/own_bucket.py with fake S3, CloudFormation and response endpoint (no AWS)."""

import importlib.util
import json
import os
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("own_bucket", os.path.join(os.path.dirname(__file__), "..", "lib", "own_bucket.py"))
own = importlib.util.module_from_spec(spec)
spec.loader.exec_module(own)


class FakeS3:
    def __init__(self, keys=(), region="eu-central-1"):
        self.keys, self.region, self.calls = list(keys), region, []

    def get_bucket_location(self, Bucket):
        return {"LocationConstraint": None if self.region == "us-east-1" else self.region}

    def list_object_versions(self, Bucket, MaxKeys):
        return {"Versions": [{"Key": k} for k in self.keys[:MaxKeys]]}

    def list_objects_v2(self, Bucket, MaxKeys):
        return {"KeyCount": min(len(self.keys), MaxKeys)}

    def __getattr__(self, name):
        if name.startswith("put_"):
            return lambda **kw: self.calls.append(name)
        raise AttributeError(name)


class FakeCfn:
    def __init__(self, status):
        self.status = status

    def describe_stacks(self, StackName):
        return {"Stacks": [{"StackStatus": self.status}]}


class Context:
    log_stream_name = "stream"


def event(kind, old=None, **props):
    e = {
        "RequestType": kind,
        "ResponseURL": "https://example.invalid/r",
        "StackId": "arn:stack",
        "RequestId": "req",
        "LogicalResourceId": "OwnCatalogBucketSetup",
        "ResourceProperties": {"BucketName": "mine", "Region": "eu-central-1", **props},
    }
    if old is not None:
        e["OldResourceProperties"] = {"BucketName": old, "Region": "eu-central-1"}
    return e


class OwnBucketTest(unittest.TestCase):
    def run_handler(self, ev, s3, cfn):
        sent = []
        with mock.patch.object(own.urllib.request, "urlopen", lambda req, timeout: sent.append(json.loads(req.data))):
            own.handler(ev, Context(), s3=s3, cfn=cfn)
        self.assertEqual(len(sent), 1)
        return sent[0]

    def test_sets_up_an_empty_bucket_at_install(self):
        s3 = FakeS3()
        reply = self.run_handler(event("Create"), s3, FakeCfn("CREATE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "SUCCESS")
        for call in ("put_public_access_block", "put_bucket_versioning", "put_bucket_encryption", "put_bucket_cors", "put_bucket_lifecycle_configuration"):
            self.assertIn(call, s3.calls)

    def test_refuses_a_bucket_with_anything_in_it(self):
        s3 = FakeS3(["data.parquet"])
        reply = self.run_handler(event("Create"), s3, FakeCfn("CREATE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "FAILED")
        self.assertIn("isn't empty", reply["Reason"])
        self.assertEqual(s3.calls, [])

    def test_refuses_another_region(self):
        reply = self.run_handler(event("Create"), FakeS3(region="us-east-1"), FakeCfn("CREATE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "FAILED")
        self.assertIn("us-east-1", reply["Reason"])

    def test_refuses_to_start_on_a_running_site(self):
        s3 = FakeS3()
        reply = self.run_handler(event("Create"), s3, FakeCfn("UPDATE_IN_PROGRESS"))
        self.assertEqual(reply["Status"], "FAILED")
        self.assertIn("only be set when the stack is created", reply["Reason"])
        self.assertEqual(s3.calls, [])

    def test_refuses_a_different_bucket_on_update(self):
        self.assertEqual(self.run_handler(event("Update", old="other"), FakeS3(), FakeCfn("UPDATE_IN_PROGRESS"))["Status"], "FAILED")
        self.assertEqual(self.run_handler(event("Update", old="mine"), FakeS3(), FakeCfn("UPDATE_IN_PROGRESS"))["Status"], "SUCCESS")

    def test_leaves_the_bucket_alone_on_delete(self):
        s3 = FakeS3(["catalog/catalog.json"])
        self.assertEqual(self.run_handler(event("Delete"), s3, FakeCfn("DELETE_IN_PROGRESS"))["Status"], "SUCCESS")
        self.assertEqual(s3.calls, [])


if __name__ == "__main__":
    unittest.main()

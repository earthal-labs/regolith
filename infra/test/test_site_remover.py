"""Unit tests for lib/site_remover.py (Delete site) with fake S3 and CloudFormation (no AWS)."""

import importlib.util
import os
import unittest

spec = importlib.util.spec_from_file_location("site_remover", os.path.join(os.path.dirname(__file__), "..", "lib", "site_remover.py"))
remover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remover)

ENV = {"STACK_ID": "arn:stack/Regolith/1", "CATALOG_BUCKET": "catalog", "SERVICE_ROLE_ARN": "arn:role/remover"}


class FakeS3:
    def __init__(self, keys):
        self.objects = [{"Key": k, "VersionId": "v1"} for k in keys]
        self.bucket_deleted = False
        self.calls = []

    def list_object_versions(self, Bucket, MaxKeys):
        self.calls.append("list")
        return {"Versions": self.objects[:2], "DeleteMarkers": []}

    def delete_objects(self, Bucket, Delete):
        gone = {o["Key"] for o in Delete["Objects"]}
        self.objects = [o for o in self.objects if o["Key"] not in gone]
        return {}

    def delete_bucket(self, Bucket):
        assert not self.objects, "bucket deleted while it still held objects"
        self.bucket_deleted = True


class FakeCfn:
    def __init__(self, status="UPDATE_COMPLETE", log=None):
        self.status, self.deleted, self.log = status, None, log

    def describe_stacks(self, StackName):
        return {"Stacks": [{"StackStatus": self.status}]}

    def delete_stack(self, StackName, RoleARN):
        self.deleted = (StackName, RoleARN)
        if self.log is not None:
            self.log.append("delete_stack")


class SiteRemoverTest(unittest.TestCase):
    def test_deletes_the_stack_as_the_remover_role_and_keeps_the_catalog(self):
        s3, cfn = FakeS3(["catalog/catalog.json"]), FakeCfn()
        self.assertEqual(remover.handler({"deleteData": False}, None, s3=s3, cfn=cfn, env=ENV), {"started": True})
        self.assertEqual(cfn.deleted, ("arn:stack/Regolith/1", "arn:role/remover"))
        self.assertEqual(s3.calls, [])
        self.assertFalse(s3.bucket_deleted)

    def test_deletes_every_object_and_the_bucket_before_the_stack_when_asked(self):
        s3, cfn = FakeS3(["a", "b", "c", "d", "e"]), FakeCfn()
        remover.handler({"deleteData": True}, None, s3=s3, cfn=cfn, env=ENV)
        self.assertTrue(s3.bucket_deleted)
        self.assertEqual(s3.objects, [])
        self.assertIsNotNone(cfn.deleted)

    def test_only_a_real_true_deletes_data(self):
        s3, cfn = FakeS3(["a"]), FakeCfn()
        remover.handler({"deleteData": "yes"}, None, s3=s3, cfn=cfn, env=ENV)
        self.assertFalse(s3.bucket_deleted)

    def test_does_nothing_while_the_stack_is_already_being_deleted(self):
        s3, cfn = FakeS3(["a"]), FakeCfn("DELETE_IN_PROGRESS")
        self.assertEqual(remover.handler({"deleteData": True}, None, s3=s3, cfn=cfn, env=ENV)["started"], False)
        self.assertIsNone(cfn.deleted)
        self.assertFalse(s3.bucket_deleted)


if __name__ == "__main__":
    unittest.main()

"""Unit tests for lib/site_remover.py (Delete site) with fake S3 and CloudFormation (no AWS)."""

import importlib.util
import os
import unittest

spec = importlib.util.spec_from_file_location("site_remover", os.path.join(os.path.dirname(__file__), "..", "lib", "site_remover.py"))
remover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remover)

ENV = {"STACK_ID": "arn:stack/Regolith/1", "CATALOG_BUCKET": "catalog", "SERVICE_ROLE_ARN": "arn:role/remover"}


class FakeS3:
    """Records tagging calls. Any call that deletes data fails the test: the bucket must outlive the website uploads."""

    def __init__(self, tags=None, log=None):
        self.tags, self.log, self.calls = tags, log, []

    def get_bucket_tagging(self, Bucket):
        self.calls.append("get_tags")
        if self.tags is None:
            e = Exception("none")
            e.response = {"Error": {"Code": "NoSuchTagSet"}}
            raise e
        return {"TagSet": [{"Key": k, "Value": v} for k, v in self.tags.items()]}

    def put_bucket_tagging(self, Bucket, Tagging):
        self.calls.append("put_tags")
        self.tags = {t["Key"]: t["Value"] for t in Tagging["TagSet"]}
        if self.log is not None:
            self.log.append("tag")

    def __getattr__(self, name):
        raise AssertionError(f"Delete site called s3.{name}: the bucket must go last, from the stack's emptier")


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
        s3, cfn = FakeS3(), FakeCfn()
        self.assertEqual(remover.handler({"deleteData": False}, None, s3=s3, cfn=cfn, env=ENV), {"started": True})
        self.assertEqual(cfn.deleted, ("arn:stack/Regolith/1", "arn:role/remover"))
        self.assertEqual(s3.calls, [])

    def test_tags_the_bucket_for_the_emptier_then_deletes_the_stack(self):
        log = []
        s3, cfn = FakeS3(tags={"regolith:stack": "Regolith"}, log=log), FakeCfn(log=log)
        remover.handler({"deleteData": True}, None, s3=s3, cfn=cfn, env=ENV)
        self.assertEqual(log, ["tag", "delete_stack"])
        self.assertEqual(s3.tags, {"regolith:stack": "Regolith", "regolith:delete-with-site": "true"})

    def test_tags_a_bucket_that_had_no_tags(self):
        s3, cfn = FakeS3(), FakeCfn()
        remover.handler({"deleteData": True}, None, s3=s3, cfn=cfn, env=ENV)
        self.assertEqual(s3.tags, {"regolith:delete-with-site": "true"})

    def test_only_a_real_true_deletes_data(self):
        s3, cfn = FakeS3(), FakeCfn()
        remover.handler({"deleteData": "yes"}, None, s3=s3, cfn=cfn, env=ENV)
        self.assertEqual(s3.calls, [])

    def test_does_nothing_while_the_stack_is_already_being_deleted(self):
        s3, cfn = FakeS3(), FakeCfn("DELETE_IN_PROGRESS")
        self.assertEqual(remover.handler({"deleteData": True}, None, s3=s3, cfn=cfn, env=ENV)["started"], False)
        self.assertIsNone(cfn.deleted)
        self.assertEqual(s3.calls, [])


if __name__ == "__main__":
    unittest.main()

# Empties a Regolith bucket when the whole stack is deleted. Runs as a CloudFormation custom resource, and does
# nothing on create, update, or a delete that isn't the stack's own (an update that drops it must not touch data).
# The catalog's copy gets OnDelete (the CatalogOnDelete parameter): with Delete it empties the bucket for
# CloudFormation to remove; with Retain it keeps the data, unless Delete site tagged the bucket TAG=true, and then
# it removes the bucket itself. The website uploads depend on it, so they have cleaned up by then.
import json
import urllib.request


def send(event, context, status, reason=""):
    body = json.dumps(
        {
            "Status": status,
            "Reason": reason or "See CloudWatch log stream " + context.log_stream_name,
            "PhysicalResourceId": event.get("PhysicalResourceId") or event["LogicalResourceId"],
            "StackId": event["StackId"],
            "RequestId": event["RequestId"],
            "LogicalResourceId": event["LogicalResourceId"],
        }
    ).encode()
    req = urllib.request.Request(event["ResponseURL"], data=body, method="PUT", headers={"Content-Type": "", "Content-Length": str(len(body))})
    urllib.request.urlopen(req, timeout=30)


def stack_is_deleting(cfn, stack_id):
    stacks = cfn.describe_stacks(StackName=stack_id)["Stacks"]
    return bool(stacks) and stacks[0]["StackStatus"] == "DELETE_IN_PROGRESS"


def empty_bucket(s3, bucket):
    deleted = 0
    while True:
        try:
            page = s3.list_object_versions(Bucket=bucket, MaxKeys=1000)
        except Exception as e:
            if getattr(e, "response", {}).get("Error", {}).get("Code") == "NoSuchBucket":
                return deleted
            raise
        objs = [{"Key": v["Key"], "VersionId": v["VersionId"]} for v in page.get("Versions", []) + page.get("DeleteMarkers", [])]
        if not objs:
            return deleted
        res = s3.delete_objects(Bucket=bucket, Delete={"Objects": objs, "Quiet": True})
        if res.get("Errors"):
            raise RuntimeError("Could not delete {}".format(res["Errors"][0]))
        deleted += len(objs)


TAG = "regolith:delete-with-site"


def tagged(s3, bucket):
    try:
        tags = s3.get_bucket_tagging(Bucket=bucket).get("TagSet", [])
    except Exception as e:
        if getattr(e, "response", {}).get("Error", {}).get("Code") in ("NoSuchTagSet", "NoSuchBucket"):
            return False
        raise
    return any(t["Key"] == TAG and t["Value"] == "true" for t in tags)


def handler(event, context, s3=None, cfn=None):
    try:
        if event["RequestType"] == "Delete":
            if s3 is None or cfn is None:
                import boto3

                s3, cfn = boto3.client("s3"), boto3.client("cloudformation")
            props = event["ResourceProperties"]
            bucket, on_delete = props["BucketName"], props.get("OnDelete", "Delete")
            if not stack_is_deleting(cfn, event["StackId"]):
                print(f"Stack is not being deleted; leaving {bucket} alone")
            elif on_delete == "Delete":
                print(f"Deleted {empty_bucket(s3, bucket)} objects from {bucket}")
            elif tagged(s3, bucket):
                n = empty_bucket(s3, bucket)
                s3.delete_bucket(Bucket=bucket)
                print(f"Delete site: deleted {n} objects and the bucket {bucket}")
            else:
                print(f"Keeping {bucket} (CatalogOnDelete={on_delete})")
        send(event, context, "SUCCESS")
    except Exception as e:
        print(f"Failed: {e!r}")
        send(event, context, "FAILED", str(e)[:400])

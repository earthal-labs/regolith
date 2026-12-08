# Empties the catalog bucket when the stack is deleted with CatalogOnDelete=Delete.
# Runs as a CloudFormation custom resource. It only deletes when the whole stack is being deleted:
# switching CatalogOnDelete back to Retain also removes this resource, and that must not touch the data.
import json
import urllib.request


def send(event, context, status, reason=""):
    body = json.dumps({
        "Status": status,
        "Reason": reason or "See CloudWatch log stream " + context.log_stream_name,
        "PhysicalResourceId": event.get("PhysicalResourceId") or event["LogicalResourceId"],
        "StackId": event["StackId"],
        "RequestId": event["RequestId"],
        "LogicalResourceId": event["LogicalResourceId"],
    }).encode()
    req = urllib.request.Request(event["ResponseURL"], data=body, method="PUT",
                                 headers={"Content-Type": "", "Content-Length": str(len(body))})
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
        objs = [{"Key": v["Key"], "VersionId": v["VersionId"]}
                for v in page.get("Versions", []) + page.get("DeleteMarkers", [])]
        if not objs:
            return deleted
        res = s3.delete_objects(Bucket=bucket, Delete={"Objects": objs, "Quiet": True})
        if res.get("Errors"):
            raise RuntimeError("Could not delete %s" % res["Errors"][0])
        deleted += len(objs)


def handler(event, context, s3=None, cfn=None):
    try:
        if event["RequestType"] == "Delete":
            if s3 is None or cfn is None:
                import boto3
                s3, cfn = boto3.client("s3"), boto3.client("cloudformation")
            bucket = event["ResourceProperties"]["BucketName"]
            if stack_is_deleting(cfn, event["StackId"]):
                print("Deleted %d objects from %s" % (empty_bucket(s3, bucket), bucket))
            else:
                print("Stack is not being deleted; leaving %s alone" % bucket)
        send(event, context, "SUCCESS")
    except Exception as e:
        print("Failed: %r" % e)
        send(event, context, "FAILED", str(e)[:400])

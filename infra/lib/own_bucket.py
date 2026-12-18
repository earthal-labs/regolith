# Sets up your own catalog bucket at install: see ownBucket() in regolith-stack.ts.
import json
import urllib.request


def rule(m, h, e):
    return {"AllowedMethods": m, "AllowedOrigins": ["*"], "AllowedHeaders": h, "ExposeHeaders": e, "MaxAgeSeconds": 3600}


CORS = {"CORSRules": [rule(["GET", "HEAD"], ["*"], ["Content-Range", "Content-Length", "Accept-Ranges", "ETag"]), rule(["PUT"], ["content-type"], ["ETag"])]}
ON = {"Status": "Enabled", "Filter": {}}
LIFECYCLE = {
    "Rules": [
        {"ID": "expire-old-versions", **ON, "NoncurrentVersionExpiration": {"NoncurrentDays": 30}, "Expiration": {"ExpiredObjectDeleteMarker": True}},
        {"ID": "abort-incomplete-uploads", **ON, "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 7}},
    ]
}


def send(event, context, status, reason=""):
    keep = {k: event[k] for k in ("StackId", "RequestId", "LogicalResourceId")}
    pid = event.get("PhysicalResourceId") or event["ResourceProperties"]["BucketName"]
    body = json.dumps({"Status": status, "Reason": reason or "See log " + context.log_stream_name, "PhysicalResourceId": pid, **keep}).encode()
    req = urllib.request.Request(event["ResponseURL"], data=body, method="PUT", headers={"Content-Type": "", "Content-Length": str(len(body))})
    urllib.request.urlopen(req, timeout=30)


def check(s3, cfn, event):
    props = event["ResourceProperties"]
    bucket, region = props["BucketName"], props["Region"]
    status = cfn.describe_stacks(StackName=event["StackId"])["Stacks"][0]["StackStatus"]
    if status != "CREATE_IN_PROGRESS":
        return "OwnCatalogBucket can only be set when the stack is created."
    try:
        where = s3.get_bucket_location(Bucket=bucket).get("LocationConstraint") or "us-east-1"
    except Exception as e:
        return f"Can't reach the bucket {bucket}: {getattr(e, 'response', {}).get('Error', {}).get('Code', e)}"
    if where != region:
        return f"The bucket {bucket} is in {where}, the stack in {region}."
    if s3.list_object_versions(Bucket=bucket, MaxKeys=1).get("Versions") or s3.list_objects_v2(Bucket=bucket, MaxKeys=1).get("KeyCount"):
        return f"The bucket {bucket} isn't empty. Use an empty bucket."
    return None


def set_up(s3, bucket):
    block = dict.fromkeys(["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"], True)
    s3.put_public_access_block(Bucket=bucket, PublicAccessBlockConfiguration=block)
    s3.put_bucket_ownership_controls(Bucket=bucket, OwnershipControls={"Rules": [{"ObjectOwnership": "BucketOwnerEnforced"}]})
    sse = {"Rules": [{"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}}]}
    s3.put_bucket_encryption(Bucket=bucket, ServerSideEncryptionConfiguration=sse)
    s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    s3.put_bucket_lifecycle_configuration(Bucket=bucket, LifecycleConfiguration=LIFECYCLE)
    s3.put_bucket_cors(Bucket=bucket, CORSConfiguration=CORS)


def handler(event, context, s3=None, cfn=None):
    try:
        kind = event["RequestType"]
        if kind == "Delete":
            send(event, context, "SUCCESS")
            return
        if kind == "Update":
            old = event.get("OldResourceProperties", {}).get("BucketName")
            if old != event["ResourceProperties"]["BucketName"]:
                send(event, context, "FAILED", f"OwnCatalogBucket can't change on a running site. Put back {old}.")
            else:
                send(event, context, "SUCCESS")
            return
        if s3 is None or cfn is None:
            import boto3

            s3, cfn = boto3.client("s3"), boto3.client("cloudformation")
        reason = check(s3, cfn, event)
        if reason:
            send(event, context, "FAILED", reason)
            return
        set_up(s3, event["ResourceProperties"]["BucketName"])
        print("Set up " + event["ResourceProperties"]["BucketName"])
        send(event, context, "SUCCESS")
    except Exception as e:
        print(e)
        send(event, context, "FAILED", str(e)[:200])

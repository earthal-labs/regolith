# Delete site (Organization > Deployment): removes this Regolith stack from the AWS account. The API starts it, after
# checking that an administrator asked and typed the stack's name; nothing else can invoke it.
#
# With delete_data, the catalog bucket (every object, every old version) goes first, so a catalog kept by
# CatalogOnDelete=Retain doesn't outlive the site. Then CloudFormation deletes the stack as the site-remover role,
# which the stack keeps (DeletionPolicy Retain): a role can't delete itself, so it is the one thing left behind.
import os


def empty_and_delete_bucket(s3, bucket):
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
            break
        res = s3.delete_objects(Bucket=bucket, Delete={"Objects": objs, "Quiet": True})
        if res.get("Errors"):
            raise RuntimeError("Could not delete {}".format(res["Errors"][0]))
        deleted += len(objs)
    s3.delete_bucket(Bucket=bucket)
    return deleted


def handler(event, context, s3=None, cfn=None, env=None):
    env = env or os.environ
    if s3 is None or cfn is None:
        import boto3

        s3, cfn = boto3.client("s3"), boto3.client("cloudformation")
    stack_id = env["STACK_ID"]
    status = cfn.describe_stacks(StackName=stack_id)["Stacks"][0]["StackStatus"]
    if status.startswith("DELETE_"):
        print(f"Stack is already {status}; nothing to do")
        return {"started": False, "status": status}
    if event.get("deleteData") is True:
        bucket = env["CATALOG_BUCKET"]
        print(f"Deleted {empty_and_delete_bucket(s3, bucket)} objects and the bucket {bucket}")
    cfn.delete_stack(StackName=stack_id, RoleARN=env["SERVICE_ROLE_ARN"])
    print(f"Deleting {stack_id} as {env['SERVICE_ROLE_ARN']}")
    return {"started": True}

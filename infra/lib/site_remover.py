# Delete site (Organization > Deployment): removes this Regolith stack from the AWS account. The API starts it, after
# checking that an administrator asked and typed the stack's name; nothing else can invoke it.
#
# With deleteData, the catalog bucket is tagged so the stack's catalog emptier removes it (every object, every old
# version, then the bucket) late in the stack delete, and a catalog kept by CatalogOnDelete=Retain doesn't outlive the
# site. CloudFormation deletes the stack as the site-remover role, which the stack keeps (DeletionPolicy Retain): a role
# can't delete itself, so it is the one thing left behind.
import os

TAG = "regolith:delete-with-site"


def mark_for_deletion(s3, bucket):
    """Tags the catalog bucket so the stack's catalog emptier removes it, data and all, once the stack is deleting.

    The bucket can't go first: the website uploads clean their files out of it as the stack is deleted, and fail on a
    bucket that is already gone. Keeps the bucket's other tags (put_bucket_tagging replaces the whole set)."""
    try:
        tags = s3.get_bucket_tagging(Bucket=bucket).get("TagSet", [])
    except Exception as e:
        if getattr(e, "response", {}).get("Error", {}).get("Code") != "NoSuchTagSet":
            raise
        tags = []
    tags = [t for t in tags if t["Key"] != TAG] + [{"Key": TAG, "Value": "true"}]
    s3.put_bucket_tagging(Bucket=bucket, Tagging={"TagSet": tags})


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
        mark_for_deletion(s3, env["CATALOG_BUCKET"])
        print(f"Tagged {env['CATALOG_BUCKET']} to be deleted with the stack")
    cfn.delete_stack(StackName=stack_id, RoleARN=env["SERVICE_ROLE_ARN"])
    print(f"Deleting {stack_id} as {env['SERVICE_ROLE_ARN']}")
    return {"started": True}

# Publishing to a Regolith stack

How catalog data gets into a stack from outside it: a person with Portolan CLI, or a scheduled pipeline. Like the rest of the stack, none of this has been run in AWS yet.

## Catalog data from a pipeline (the writer role)

Set the `WriterPrincipal` parameter to who may publish. That's either a 12-digit AWS account ID (any role in that account
whose own policy allows `sts:AssumeRole` on the writer role) or one role ARN. The stack then creates a role and
outputs its ARN as `WriterRoleArn`. The role can do only these things:

- list, read, write and delete objects under `catalog/` in the catalog bucket (including multipart uploads);
- create and read invalidations on this stack's CloudFront distribution.

It can't touch the viewer or anything else in the account. Leave `WriterPrincipal` blank and the role
isn't created.

Prefer a role ARN. An account ID trusts every role in that account that is allowed to assume roles, which is
fine for your own test account but broad for production.

A pipeline in another stack or account publishes like this:

```bash
# Assume the writer role (or use a profile with role_arn = <WriterRoleArn> and source_profile = ...)
creds=$(aws sts assume-role --role-arn "$WRITER_ROLE_ARN" --role-session-name forecast-run --query Credentials --output json)
export AWS_ACCESS_KEY_ID=$(echo "$creds" | jq -r .AccessKeyId)
export AWS_SECRET_ACCESS_KEY=$(echo "$creds" | jq -r .SecretAccessKey)
export AWS_SESSION_TOKEN=$(echo "$creds" | jq -r .SessionToken)

portolan push "s3://$CATALOG_BUCKET/catalog"
aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" --paths "/catalog/*.json" "/catalog/*items.parquet"
```

From code, the same three steps are an STS `AssumeRole`, the upload with those credentials, and CloudFront
`CreateInvalidation`. The pipeline's own role needs `sts:AssumeRole` on `WriterRoleArn`. To change who may
publish, update the stack with a new `WriterPrincipal`.

## Undoing a bad push

The catalog bucket keeps every replaced or deleted object as an old version for 30 days. To bring a file back,
open it in the S3 console, choose **Versions**, and restore (copy) the version you want; or with the CLI:

```bash
aws s3api list-object-versions --bucket "$CATALOG_BUCKET" --prefix catalog/path/to/file.json
aws s3api copy-object --bucket "$CATALOG_BUCKET" --key catalog/path/to/file.json \
  --copy-source "$CATALOG_BUCKET/catalog/path/to/file.json?versionId=<VersionId>"
```

Then invalidate the path. A run that rewrites large files every day keeps up to 30 days of old copies, which
shows up on the storage bill.

## Cache lifetimes

| Path                      | Default lifetime | Longest  | What it covers                                                                       |
| ------------------------- | ---------------- | -------- | ------------------------------------------------------------------------------------ |
| `/catalog/*.json`         | 60 seconds       | 1 hour   | catalog, collection and item JSON, MapLibre styles                                   |
| `/catalog/*items.parquet` | 60 seconds       | 1 hour   | Portolan's `items.parquet` index of each collection's items, rewritten on every push |
| `/catalog/*`              | 1 day            | 365 days | PMTiles, COG, GeoParquet and other data files                                        |
| everything else           | 1 day            | 1 year   | the built-in viewer (invalidated on every stack update)                              |

A `Cache-Control: max-age=N` set on upload wins, within those bounds. So a new forecast run is visible within a
minute without an invalidation, as long as the run writes **new** data file names (for example a run id or time in
the path) and updates the JSON that points at them. If a data file is replaced under the same name, invalidate it,
or browsers mixing old and new bytes of a PMTiles or COG file will fail.

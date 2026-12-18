"""The worker's S3 and CloudFront calls (boto3, which the container image installs)."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any


class AwsStore:
    def __init__(self, s3=None, cloudfront=None):
        import boto3

        self.s3 = s3 or boto3.client("s3")
        self.cloudfront = cloudfront or boto3.client("cloudfront")

    def get_json(self, bucket: str, key: str) -> dict[str, Any] | None:
        try:
            body = self.s3.get_object(Bucket=bucket, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None
        except Exception as e:  # 403 when the key is missing and the role can't list
            if getattr(e, "response", {}).get("Error", {}).get("Code") in ("AccessDenied", "403", "NoSuchKey", "404"):
                return None
            raise
        return json.loads(body)

    def put_json(self, bucket: str, key: str, doc: dict[str, Any]) -> None:
        self.s3.put_object(Bucket=bucket, Key=key, Body=json.dumps(doc).encode(), ContentType="application/json", CacheControl="no-store")

    def download(self, bucket: str, key: str, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.s3.download_file(bucket, key, str(path))

    def upload(self, bucket: str, key: str, path: Path, content_type: str) -> None:
        self.s3.upload_file(str(path), bucket, key, ExtraArgs={"ContentType": content_type})

    def list_keys(self, bucket: str, prefix: str) -> list[str]:
        keys: list[str] = []
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
            keys.extend(o["Key"] for o in page.get("Contents", []))
        return keys

    def list_versions(self, bucket: str, prefix: str) -> list[dict[str, Any]]:
        """Every object version and delete marker under a prefix (the catalog bucket is versioned)."""
        out: list[dict[str, Any]] = []
        for page in self.s3.get_paginator("list_object_versions").paginate(Bucket=bucket, Prefix=prefix):
            for v in page.get("Versions", []):
                out.append({"Key": v["Key"], "VersionId": v["VersionId"], "LastModified": v["LastModified"], "IsLatest": v["IsLatest"]})
            for m in page.get("DeleteMarkers", []):
                out.append({"Key": m["Key"], "VersionId": m["VersionId"], "LastModified": m["LastModified"], "IsLatest": m["IsLatest"], "DeleteMarker": True})
        return out

    def copy_version(self, bucket: str, key: str, version_id: str) -> None:
        """Make an earlier version of a key the current one again (a new version with its bytes)."""
        self.s3.copy({"Bucket": bucket, "Key": key, "VersionId": version_id}, bucket, key)

    def copy_key(self, bucket: str, source: str, target: str) -> None:
        """Copy an object within the bucket (a managed copy, so files over 5 GB copy too)."""
        self.s3.copy({"Bucket": bucket, "Key": source}, bucket, target)

    def delete_key(self, bucket: str, key: str) -> None:
        """Delete the current version (a delete marker in a versioned bucket; the earlier versions stay)."""
        self.s3.delete_object(Bucket=bucket, Key=key)

    def invalidate(self, distribution_id: str, paths: list[str]) -> None:
        self.cloudfront.create_invalidation(
            DistributionId=distribution_id,
            InvalidationBatch={"Paths": {"Quantity": len(paths), "Items": paths}, "CallerReference": f"regolith-ingest-{time.time_ns()}"},
        )

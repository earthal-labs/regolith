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

    def list_keys(self, bucket: str, prefix: str) -> list[str]:
        keys: list[str] = []
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
            keys.extend(o["Key"] for o in page.get("Contents", []))
        return keys

    def invalidate(self, distribution_id: str, paths: list[str]) -> None:
        self.cloudfront.create_invalidation(
            DistributionId=distribution_id,
            InvalidationBatch={"Paths": {"Quantity": len(paths), "Items": paths}, "CallerReference": f"regolith-ingest-{time.time_ns()}"},
        )

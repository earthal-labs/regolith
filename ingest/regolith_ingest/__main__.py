"""Entry point of the ingest task: `python -m regolith_ingest` with the job id in JOB_ID."""

import os
import sys

from .aws import AwsStore
from .runner import Settings, run_job


def main() -> int:
    settings = Settings(
        work_bucket=os.environ["WORK_BUCKET"],
        catalog_bucket=os.environ["CATALOG_BUCKET"],
        catalog_prefix=os.environ.get("CATALOG_PREFIX", "catalog"),
        distribution_id=os.environ.get("DISTRIBUTION_ID", ""),
        catalog_title=os.environ.get("CATALOG_TITLE", ""),
        public_url=os.environ.get("PUBLIC_URL", ""),
    )
    status = run_job(os.environ["JOB_ID"], settings, AwsStore())
    print(f"Job {status['id']}: {status['state']} {status.get('error', '')}")
    # The status document carries the outcome; a failed job is not a failed task.
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""
Delete selected public/pages/<slug>/ objects from Cloudflare R2.

Usage:
    python3 scripts/delete_from_r2.py /tmp/slugs_to_delete.txt

Reads credentials the same way upload_to_r2.py does (env vars first,
then R2_ENV_FILE / .env.r2 fallback). Lists every object under
pages/<slug>/ for each given slug, sums their size, then deletes them
in batches of 1000 (S3 delete_objects limit). Prints total bytes freed.
"""
import os
import sys

import boto3
from botocore.config import Config

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV_FILE = os.environ.get("R2_ENV_FILE") or os.path.join(ROOT, ".env.r2")


def load_env():
    env = {}
    if os.path.exists(ENV_FILE):
        with open(ENV_FILE) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    for key in ("R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    for key in list(env.keys()):
        env[key] = env[key].strip()
    if "R2_ENDPOINT" not in env and env.get("R2_ACCOUNT_ID"):
        env["R2_ENDPOINT"] = f"https://{env['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    missing = [k for k in ("R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_ENDPOINT") if not env.get(k)]
    if missing:
        print(f"Missing required R2 credentials: {missing}")
        sys.exit(1)
    return env


def main():
    if len(sys.argv) != 2:
        print("Usage: delete_from_r2.py <slugs_file>")
        sys.exit(1)
    with open(sys.argv[1]) as f:
        slugs = [l.strip() for l in f if l.strip()]

    env = load_env()
    s3 = boto3.client(
        "s3",
        endpoint_url=env["R2_ENDPOINT"],
        aws_access_key_id=env["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=env["R2_SECRET_ACCESS_KEY"],
        config=Config(signature_version="s3v4"),
        region_name="auto",
    )
    bucket = env["R2_BUCKET"]

    total_bytes = 0
    total_objects = 0
    to_delete = []
    per_slug_bytes = {}

    for slug in slugs:
        prefix = f"pages/{slug}/"
        paginator = s3.get_paginator("list_objects_v2")
        slug_bytes = 0
        for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
            for obj in page.get("Contents", []):
                to_delete.append({"Key": obj["Key"]})
                slug_bytes += obj["Size"]
        per_slug_bytes[slug] = slug_bytes
        total_bytes += slug_bytes
        total_objects += 0  # counted below

    total_objects = len(to_delete)
    print(f"Found {total_objects} objects across {len(slugs)} books, {total_bytes} bytes ({total_bytes/1024/1024:.1f} MB)")

    missing_slugs = [s for s, b in per_slug_bytes.items() if b == 0]
    if missing_slugs:
        print(f"WARNING: {len(missing_slugs)} slugs had no objects found on R2 (already gone or wrong prefix):")
        for s in missing_slugs:
            print(f"  {s}")

    deleted = 0
    for i in range(0, len(to_delete), 1000):
        batch = to_delete[i:i + 1000]
        resp = s3.delete_objects(Bucket=bucket, Delete={"Objects": batch, "Quiet": True})
        errors = resp.get("Errors", [])
        if errors:
            print(f"Errors in batch {i//1000}: {errors}")
        deleted += len(batch) - len(errors)

    print(f"Deleted {deleted}/{total_objects} objects, freeing {total_bytes} bytes ({total_bytes/1024/1024:.1f} MB) from R2 bucket2")


if __name__ == "__main__":
    main()

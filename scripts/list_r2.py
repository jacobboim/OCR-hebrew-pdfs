#!/usr/bin/env python3
"""
Read-only audit: list every object actually sitting in a Cloudflare R2
bucket right now and report total object count + bytes, broken down by
top-level public/pages/<slug> prefix.

Never deletes or modifies anything -- this is purely to get a live,
authoritative number straight from R2's API (bypassing the dashboard's
"Bucket Size" metric, which is a once-a-day rollup and can lag storage
by 24-48 hours).

Usage:
    python3 scripts/list_r2.py [optional_prefix]

Reads credentials the same way upload_to_r2.py / delete_from_r2.py do
(env vars first, then a local .env.r2 / .env.r2-bucket2 file via
R2_ENV_FILE override).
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
    prefix = sys.argv[1] if len(sys.argv) > 1 else "pages/"
    env = load_env()
    s3 = boto3.client(
        "s3",
        endpoint_url=env["R2_ENDPOINT"],
        aws_access_key_id=env["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=env["R2_SECRET_ACCESS_KEY"],
        config=Config(signature_version="s3v4", max_pool_connections=64),
        region_name="auto",
    )
    bucket = env["R2_BUCKET"]
    print(f"Listing bucket={bucket!r} prefix={prefix!r} ...")

    per_slug_bytes = {}
    per_slug_count = {}
    total_objects = 0
    total_bytes = 0

    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
        for obj in page.get("Contents", []):
            key = obj["Key"]
            size = obj["Size"]
            total_objects += 1
            total_bytes += size
            # key looks like "pages/<slug>/<file>"
            parts = key.split("/", 2)
            slug = parts[1] if len(parts) > 1 else "(unknown)"
            per_slug_bytes[slug] = per_slug_bytes.get(slug, 0) + size
            per_slug_count[slug] = per_slug_count.get(slug, 0) + 1
        if total_objects and total_objects % 5000 < page.get("KeyCount", 0):
            print(f"  ...scanned {total_objects} objects so far")

    print("")
    print(f"=== TOTAL: {total_objects} objects, {total_bytes} bytes ({total_bytes / 1024 / 1024 / 1024:.2f} GB) ===")
    print(f"=== across {len(per_slug_bytes)} distinct book/slug prefixes ===")
    print("")
    print("Smallest 10 books by byte size (useful for spotting partial/truncated uploads):")
    for slug, size in sorted(per_slug_bytes.items(), key=lambda kv: kv[1])[:10]:
        print(f"  {slug}: {per_slug_count[slug]} files, {size} bytes")


if __name__ == "__main__":
    main()

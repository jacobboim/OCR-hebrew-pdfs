#!/usr/bin/env python3
"""
Upload selected public/pages/<slug>/ folders to Cloudflare R2.

Usage:
    python3 scripts/upload_to_r2.py /tmp/migrate_dirs.txt

Reads credentials from environment variables (R2_ACCOUNT_ID, R2_BUCKET,
R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) -- this is how it runs in CI, via
GitHub Actions secrets. Falls back to a local .env.r2 file in the repo
root (gitignored) for local/manual runs.
Resumable: keeps a progress log at /tmp/r2_upload_progress.txt listing
slugs that have been fully uploaded (all files present with matching
size), so a restart just skips those and re-verifies the rest.
"""
import concurrent.futures
import os
import sys
import threading

import boto3
from botocore.config import Config

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# R2_ENV_FILE lets you point this at a different local creds file, e.g.
# .env.r2-bucket2 for the second Cloudflare account's bucket, without
# touching the default .env.r2 (bucket 1) file.
ENV_FILE = os.environ.get("R2_ENV_FILE") or os.path.join(ROOT, ".env.r2")
PROGRESS_FILE = os.environ.get("R2_PROGRESS_FILE") or "/tmp/r2_upload_progress.txt"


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
    # Defensively strip whitespace/newlines -- a stray trailing newline or
    # space from copy-pasting into a GitHub Actions secret is invisible but
    # breaks SigV4 signing with a misleading SignatureDoesNotMatch.
    for key in list(env.keys()):
        env[key] = env[key].strip()
    if "R2_ENDPOINT" not in env and env.get("R2_ACCOUNT_ID"):
        env["R2_ENDPOINT"] = f"https://{env['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    missing = [k for k in ("R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_ENDPOINT") if not env.get(k)]
    if missing:
        print(f"Missing required R2 credentials: {missing}")
        sys.exit(1)
    # Debug: print lengths/char-classes only, never the actual secret values,
    # so we can confirm the secrets arrived intact without exposing them.
    print(
        "[debug] R2_ACCOUNT_ID len=%d R2_BUCKET=%r R2_ACCESS_KEY_ID len=%d (hex=%s) "
        "R2_SECRET_ACCESS_KEY len=%d (hex=%s) R2_ENDPOINT=%r"
        % (
            len(env.get("R2_ACCOUNT_ID", "")),
            env.get("R2_BUCKET"),
            len(env["R2_ACCESS_KEY_ID"]),
            all(c in "0123456789abcdef" for c in env["R2_ACCESS_KEY_ID"]),
            len(env["R2_SECRET_ACCESS_KEY"]),
            all(c in "0123456789abcdef" for c in env["R2_SECRET_ACCESS_KEY"]),
            env.get("R2_ENDPOINT"),
        )
    )
    return env


def main():
    if len(sys.argv) != 2:
        print("usage: upload_to_r2.py <dirs_list_file>")
        sys.exit(1)

    env = load_env()
    s3 = boto3.client(
        "s3",
        endpoint_url=env["R2_ENDPOINT"],
        aws_access_key_id=env["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=env["R2_SECRET_ACCESS_KEY"],
        config=Config(
            signature_version="s3v4",
            max_pool_connections=64,
            # botocore >= 1.36 defaults to adding x-amz-checksum-* headers/
            # trailers to every request, which R2 doesn't fully support and
            # rejects with a (misleading) SignatureDoesNotMatch. Disable
            # that unless an operation specifically requires it.
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
        region_name="auto",
    )
    bucket = env["R2_BUCKET"]

    with open(sys.argv[1]) as f:
        dirs = [l.strip() for l in f if l.strip()]

    done = set()
    if os.path.exists(PROGRESS_FILE):
        with open(PROGRESS_FILE) as f:
            done = set(l.strip() for l in f if l.strip())

    lock = threading.Lock()

    def upload_one_file(local_path, key, size):
        try:
            existing = s3.head_object(Bucket=bucket, Key=key)
            if existing["ContentLength"] == size:
                return
        except Exception:
            pass
        s3.upload_file(local_path, bucket, key)

    total_dirs = len(dirs)
    for i, d in enumerate(dirs, 1):
        slug = os.path.basename(d.rstrip("/"))
        if slug in done:
            print(f"[{i}/{total_dirs}] {slug}: already done, skipping")
            continue

        files = []
        for fn in os.listdir(d):
            fp = os.path.join(d, fn)
            if os.path.isfile(fp):
                files.append((fp, f"pages/{slug}/{fn}", os.path.getsize(fp)))

        print(f"[{i}/{total_dirs}] {slug}: uploading {len(files)} files...")
        errors = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=24) as ex:
            futs = {ex.submit(upload_one_file, fp, key, size): fp for fp, key, size in files}
            for fut in concurrent.futures.as_completed(futs):
                try:
                    fut.result()
                except Exception as e:
                    errors.append((futs[fut], str(e)))

        if errors:
            print(f"  !! {len(errors)} errors in {slug}, NOT marking done. First: {errors[0]}")
        else:
            with lock:
                with open(PROGRESS_FILE, "a") as f:
                    f.write(slug + "\n")
            print(f"  done: {slug} ({len(files)} files)")

    print("=== UPLOAD SCRIPT FINISHED ===")


if __name__ == "__main__":
    main()

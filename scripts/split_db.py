#!/usr/bin/env python3
"""
Split the monolithic data/index.db (built by ocr_index.py / text_index.py)
into a format that can live in git forever without ever producing a single
file anywhere near GitHub's 100MB hard per-file limit, no matter how many
more seforim get added later:

  data/books/<slug>.db
      One tiny file per book: that book's page dimensions (for the
      word-highlight viewer) and its word bounding boxes. This table is
      by far the largest part of the original db (~775MB of ~825MB at
      time of writing) — splitting it per book means each new book adds
      exactly one new small file; no existing file ever grows.

  data/search/shard-NNNN.db
      The FTS5 search index (book metadata + normalized page text),
      sharded: each shard is sealed once it's built and a new one is
      started once the running shard would exceed SHARD_CAP_BYTES.
      A shard, once sealed, never changes again — only new shards are
      added as more books come in. The search API queries every shard
      and merges results in JS.

  data/manifest.json
      {"books": {slug: {"author":..., "title":..., "page_count":...,
      "shard": "shard-0007"}}} — lets the app find which shard holds a
      given book without opening every shard file, and lets this script
      know (on a future run) which books are already split so it can
      skip them.

Usage: python3 scripts/split_db.py [data/index.db]
Safe to re-run: books already present in data/manifest.json are skipped
for the per-book split, and already-sharded books are skipped for search
too (so this is also how you pick up newly-OCR'd books incrementally —
no need to re-split everything each time).
"""
import json
import os
import sqlite3
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_DB = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "data" / "index.db"
BOOKS_DIR = REPO_ROOT / "data" / "books"
SEARCH_DIR = REPO_ROOT / "data" / "search"
MANIFEST_PATH = REPO_ROOT / "data" / "manifest.json"

# Stay well under GitHub's 100MB hard limit, with headroom for the one
# book that pushes a shard over the edge mid-insert.
SHARD_CAP_BYTES = 80 * 1024 * 1024


def load_manifest():
    if MANIFEST_PATH.exists():
        return json.loads(MANIFEST_PATH.read_text())
    return {"books": {}}


def save_manifest(manifest):
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False, sort_keys=True))


def split_book_file(src, slug):
    """Write data/books/<slug>.db with that book's pages (dims) + words."""
    dest = BOOKS_DIR / f"{slug}.db"
    if dest.exists():
        return
    BOOKS_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(dest)
    conn.execute("CREATE TABLE pages (page INTEGER PRIMARY KEY, width INTEGER NOT NULL, height INTEGER NOT NULL)")
    conn.execute(
        "CREATE TABLE words (page INTEGER NOT NULL, norm_word TEXT NOT NULL, "
        "x0 INTEGER NOT NULL, y0 INTEGER NOT NULL, x1 INTEGER NOT NULL, y1 INTEGER NOT NULL)"
    )
    conn.execute("CREATE INDEX idx_words_page ON words(page, norm_word)")
    pages = src.execute("SELECT page, width, height FROM pages WHERE book_slug=?", (slug,)).fetchall()
    conn.executemany("INSERT INTO pages VALUES (?,?,?)", pages)
    words = src.execute(
        "SELECT page, norm_word, x0, y0, x1, y1 FROM words WHERE book_slug=?", (slug,)
    ).fetchall()
    conn.executemany("INSERT INTO words VALUES (?,?,?,?,?,?)", words)
    conn.commit()
    conn.close()


def find_or_create_shard_index():
    """Return (shard_number, shard_path) of the shard to write into next."""
    SEARCH_DIR.mkdir(parents=True, exist_ok=True)
    existing = sorted(SEARCH_DIR.glob("shard-*.db"))
    if not existing:
        return 0, SEARCH_DIR / "shard-0000.db"
    last = existing[-1]
    num = int(last.stem.split("-")[1])
    if last.stat().st_size < SHARD_CAP_BYTES:
        return num, last
    return num + 1, SEARCH_DIR / f"shard-{num + 1:04d}.db"


def ensure_shard_schema(shard_path):
    conn = sqlite3.connect(shard_path)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS books (slug TEXT PRIMARY KEY, title TEXT NOT NULL, "
        "author TEXT NOT NULL, page_count INTEGER NOT NULL)"
    )
    conn.execute(
        "CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5("
        "norm_text, book_slug UNINDEXED, page UNINDEXED, "
        "tokenize = 'unicode61 remove_diacritics 0')"
    )
    conn.commit()
    return conn


def split_book_into_search_shard(src, slug, title, author, page_count, manifest):
    shard_num, shard_path = find_or_create_shard_index()
    conn = ensure_shard_schema(shard_path)
    conn.execute("INSERT OR REPLACE INTO books VALUES (?,?,?,?)", (slug, title, author, page_count))
    rows = src.execute("SELECT norm_text, page FROM pages WHERE book_slug=? ORDER BY page", (slug,)).fetchall()
    conn.executemany(
        "INSERT INTO pages_fts (norm_text, book_slug, page) VALUES (?,?,?)",
        [(norm_text, slug, page) for norm_text, page in rows],
    )
    conn.commit()
    conn.close()
    shard_name = shard_path.stem
    manifest["books"][slug] = {
        "title": title,
        "author": author,
        "page_count": page_count,
        "shard": shard_name,
    }
    return shard_name


DRIVE_LINKS_PATH = Path(__file__).resolve().parent.parent / "data" / "drive_links.json"


def load_drive_links():
    """Optional slug -> Google Drive URL map (data/drive_links.json), built
    up separately as we learn each book's source file in Drive. Not every
    book will have one (e.g. ones the user downloaded/unzipped directly) —
    the app just hides the "Open in Drive" link when it's missing."""
    if DRIVE_LINKS_PATH.exists():
        return json.loads(DRIVE_LINKS_PATH.read_text(encoding="utf-8"))
    return {}


def apply_drive_links(manifest):
    """Backfill manifest['books'][slug]['drive_url'] from drive_links.json.
    Cheap to re-run every time, so new links discovered later (for books
    already split) still make it into the manifest on the next run."""
    links = load_drive_links()
    changed = False
    for slug, url in links.items():
        book = manifest["books"].get(slug)
        if book and book.get("drive_url") != url:
            book["drive_url"] = url
            changed = True
    return changed


def main():
    if not SOURCE_DB.exists():
        print(f"No source db at {SOURCE_DB}, nothing to split.")
        return
    src = sqlite3.connect(SOURCE_DB)
    manifest = load_manifest()

    books = src.execute("SELECT slug, title, author, page_count FROM books ORDER BY slug").fetchall()
    print(f"Source has {len(books)} books.")

    split_count = 0
    for slug, title, author, page_count in books:
        already = manifest["books"].get(slug)
        if already and (BOOKS_DIR / f"{slug}.db").exists():
            continue
        split_book_file(src, slug)
        shard_name = split_book_into_search_shard(src, slug, title, author, page_count, manifest)
        save_manifest(manifest)  # save incrementally so a Ctrl-C/crash mid-run loses no progress
        split_count += 1
        print(f"  {slug}: -> data/books/{slug}.db, search -> {shard_name}")

    if apply_drive_links(manifest):
        save_manifest(manifest)
        print("Applied drive_links.json updates to manifest.")

    print(f"Done. Split {split_count} new book(s). {len(manifest['books'])} total in manifest.")
    # Report shard sizes for visibility.
    for shard_path in sorted(SEARCH_DIR.glob("shard-*.db")):
        size_mb = shard_path.stat().st_size / 1e6
        print(f"  {shard_path.name}: {size_mb:.1f} MB")


if __name__ == "__main__":
    main()

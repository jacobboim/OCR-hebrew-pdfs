// Search data lives as plain files committed straight into the git repo —
// no external storage service. Two kinds of SQLite files, built by
// scripts/split_db.py from the working index (data/index.db, itself
// gitignored and never committed):
//
//   data/search/shard-NNNN.db   FTS5 search index, sharded so no single
//                               committed file ever approaches GitHub's
//                               100MB per-file limit. Sealed once built;
//                               new books go into a fresh shard.
//   data/books/<slug>.db        One tiny file per book: page dimensions +
//                               word bounding boxes, for the per-page
//                               viewer. Naturally small forever (one new
//                               small file per book, nothing ever grows).
//
// data/manifest.json maps book slug -> {title, author, page_count, shard}.
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

// process.cwd(), not __dirname: Next.js bundles API routes with webpack, which
// changes what __dirname resolves to at runtime (it stops pointing at the
// real lib/ directory). process.cwd() is the project root in both `next dev`
// and `next start`.
const REPO_ROOT = process.cwd();
const SEARCH_DIR = path.join(REPO_ROOT, "data", "search");
const BOOKS_DIR = path.join(REPO_ROOT, "data", "books");
const MANIFEST_PATH = path.join(REPO_ROOT, "data", "manifest.json");

let _manifest = null;
function getManifest() {
  if (_manifest) return _manifest;
  if (!fs.existsSync(MANIFEST_PATH)) return { books: {} };
  _manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  return _manifest;
}

let _shardDbs = null;
function getShardDbs() {
  if (_shardDbs) return _shardDbs;
  if (!fs.existsSync(SEARCH_DIR)) {
    _shardDbs = [];
    return _shardDbs;
  }
  const files = fs
    .readdirSync(SEARCH_DIR)
    .filter((f) => f.endsWith(".db"))
    .sort();
  _shardDbs = files.map((f) => new DatabaseSync(path.join(SEARCH_DIR, f), { readOnly: true }));
  return _shardDbs;
}

const _bookDbCache = new Map();
function getBookDb(slug) {
  if (_bookDbCache.has(slug)) return _bookDbCache.get(slug);
  const p = path.join(BOOKS_DIR, `${slug}.db`);
  if (!fs.existsSync(p)) {
    _bookDbCache.set(slug, null);
    return null;
  }
  const db = new DatabaseSync(p, { readOnly: true });
  _bookDbCache.set(slug, db);
  return db;
}

module.exports = { getManifest, getShardDbs, getBookDb };

const { getManifest } = require("../../lib/db");

// Returns every book (slug, title, author, page_count), for the search
// page's per-sefer filter checklist. Comes straight from the manifest
// (built by scripts/split_db.py) rather than querying shard dbs, since
// the manifest already has everything needed and is cheap to read.
export default function handler(req, res) {
  const manifest = getManifest();
  const books = Object.entries(manifest.books || {}).map(([slug, b]) => ({
    slug,
    title: b.title,
    author: b.author,
    page_count: b.page_count ?? null,
  }));
  books.sort((a, b) => a.author.localeCompare(b.author, "he") || a.title.localeCompare(b.title, "he"));
  res.status(200).json({ books });
}

const { getShardDbs } = require("../../lib/db");

// Returns every distinct author with a book count, for the search page's
// author filter dropdown. Aggregates across all search shards.
export default async function handler(req, res) {
  const shards = getShardDbs();
  const counts = new Map();
  for (const db of shards) {
    const rows = db.prepare(`SELECT author, COUNT(*) AS book_count FROM books GROUP BY author`).all();
    for (const r of rows) {
      counts.set(r.author, (counts.get(r.author) || 0) + r.book_count);
    }
  }
  const authors = [...counts.entries()]
    .map(([author, book_count]) => ({ author, book_count }))
    .sort((a, b) => a.author.localeCompare(b.author));
  res.status(200).json({ authors });
}

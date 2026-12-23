const { getDb } = require("../../lib/db");

// Returns every distinct author with a book count, for the search page's
// author filter dropdown.
export default async function handler(req, res) {
  const db = await getDb();
  const rows = db
    .prepare(
      `SELECT author, COUNT(*) AS book_count
       FROM books
       GROUP BY author
       ORDER BY author`
    )
    .all();
  res.status(200).json({ authors: rows });
}

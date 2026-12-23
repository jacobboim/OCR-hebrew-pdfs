const { getDb } = require("../../lib/db");
const { normalize } = require("../../lib/normalize");

// FTS5 special characters that need escaping when a token is wrapped in quotes.
function ftsQuote(token) {
  return `"${token.replace(/"/g, '""')}"`;
}

export default async function handler(req, res) {
  const q = (req.query.q || "").toString().trim();
  if (!q) return res.status(200).json({ results: [], total: 0 });

  const normQ = normalize(q);
  const tokens = normQ.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return res.status(200).json({ results: [], total: 0 });

  const matchQuery = tokens.map(ftsQuote).join(" "); // implicit AND between quoted tokens

  const author = (req.query.author || "").toString().trim();

  const db = await getDb();
  let rows;
  try {
    rows = db
      .prepare(
        `SELECT f.book_slug, f.page,
                snippet(pages_fts, 0, '\u0001', '\u0002', '…', 12) AS snippet,
                b.title AS book_title, b.author AS author
         FROM pages_fts f
         JOIN books b ON b.slug = f.book_slug
         WHERE pages_fts MATCH ?${author ? " AND b.author = ?" : ""}
         ORDER BY rank
         LIMIT 100`
      )
      .all(...(author ? [matchQuery, author] : [matchQuery]));
  } catch (e) {
    return res.status(200).json({ results: [], total: 0, error: String(e) });
  }

  const results = rows.map((r) => ({
    book_slug: r.book_slug,
    book_title: r.book_title,
    author: r.author,
    page: r.page,
    // split on the sentinel chars so the client can render <mark> around matches
    // without trusting raw HTML from the snippet.
    snippetParts: r.snippet.split("\u0001").flatMap((part, i) => {
      if (i === 0) return [{ text: part, mark: false }];
      const [marked, rest] = part.split("\u0002");
      return [
        { text: marked, mark: true },
        { text: rest ?? "", mark: false },
      ];
    }),
  }));

  res.status(200).json({ results, total: results.length, query: tokens });
}

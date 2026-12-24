const { getShardDbs } = require("../../lib/db");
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

  // Per-sefer filter: a comma-separated list of included book slugs, from
  // the search page's checklist (grouped by author, but resolved to slugs
  // client-side — deselecting a whole author is just deselecting all of
  // that author's slugs). Presence of the param (even empty) means the
  // user has an active filter; absence means search everything.
  const booksParam = req.query.books;
  let bookSlugs = null;
  if (typeof booksParam !== "undefined") {
    bookSlugs = booksParam
      .toString()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (bookSlugs.length === 0) {
      // Every sefer was deselected — nothing to search.
      return res.status(200).json({ results: [], total: 0, query: tokens });
    }
  }

  // The search index is sharded across several small committed db files
  // (see scripts/split_db.py) so no single file ever nears GitHub's 100MB
  // cap. Query every shard and merge: each shard is independent, so a
  // match's rank only compares within its own shard, not across shards —
  // fine in practice since this is "good matches first", not a strict
  // global ranking, and shard count stays small (tens, not thousands).
  const shards = getShardDbs();
  let rows = [];
  for (const db of shards) {
    try {
      const conditions = ["pages_fts MATCH ?"];
      const params = [matchQuery];
      if (author) {
        conditions.push("b.author = ?");
        params.push(author);
      }
      if (bookSlugs) {
        conditions.push(`f.book_slug IN (${bookSlugs.map(() => "?").join(",")})`);
        params.push(...bookSlugs);
      }
      const shardRows = db
        .prepare(
          `SELECT f.book_slug, f.page, rank,
                  snippet(pages_fts, 0, '\u0001', '\u0002', '…', 12) AS snippet,
                  b.title AS book_title, b.author AS author
           FROM pages_fts f
           JOIN books b ON b.slug = f.book_slug
           WHERE ${conditions.join(" AND ")}
           ORDER BY rank
           LIMIT 100`
        )
        .all(...params);
      rows.push(...shardRows);
    } catch (e) {
      // A shard erroring (e.g. malformed MATCH query) shouldn't sink the
      // whole search — skip it and keep the rest.
    }
  }
  rows.sort((a, b) => a.rank - b.rank);
  rows = rows.slice(0, 100);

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

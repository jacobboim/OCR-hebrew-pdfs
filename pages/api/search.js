const { getShardDbs } = require("../../lib/db");
const { normalize, prefixVariants } = require("../../lib/normalize");

// FTS5 special characters that need escaping when a token is wrapped in quotes.
function ftsQuote(token) {
  return `"${token.replace(/"/g, '""')}"`;
}

// Build an FTS5 OR-group covering every prefix variant of a token (see
// lib/normalize.js's prefixVariants — a bare word also matches with ה/ב/ל/ו/מ/כ/ש
// stuck on the front, and a word typed with one of those prefixes also matches
// the bare form), so a search for "תורה" also finds "בתורה", "והתורה", etc.
function variantGroup(token) {
  const variants = prefixVariants(token);
  if (variants.length === 1) return ftsQuote(variants[0]);
  return `(${variants.map(ftsQuote).join(" OR ")})`;
}

export default async function handler(req, res) {
  const q = (req.query.q || "").toString().trim();
  if (!q) return res.status(200).json({ results: [], total: 0 });

  const normQ = normalize(q);
  const tokens = normQ.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return res.status(200).json({ results: [], total: 0 });

  const matchQuery = tokens.map(variantGroup).join(" "); // implicit AND between quoted tokens
  // When the query has 2+ words, also build a NEAR() query: FTS5's native
  // proximity operator, true only when every token appears within N tokens
  // of the others on the same page (order-independent). We use this to
  // rank pages where the search words actually sit near each other above
  // pages that merely contain all the words scattered far apart — the
  // former is almost always what someone searching a multi-word phrase
  // actually means.
  // NEAR() requires each argument to be a single bare term (FTS5 rejects an
  // OR-group inside it), so the proximity tier matches the literal typed
  // tokens only; prefix-variant matching is still applied in matchQuery below
  // so a variant-only match still turns up, just outside the "close match" tier.
  const nearQuery =
    tokens.length > 1 ? `NEAR(${tokens.map(ftsQuote).join(" ")}, 12)` : null;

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

  // Build the common filter conditions/params once (author + per-sefer filter),
  // shared between the near-tier query and the fallback query below.
  const extraConditions = [];
  const extraParams = [];
  if (author) {
    extraConditions.push("b.author = ?");
    extraParams.push(author);
  }
  if (bookSlugs) {
    extraConditions.push(`f.book_slug IN (${bookSlugs.map(() => "?").join(",")})`);
    extraParams.push(...bookSlugs);
  }

  function runQuery(db, ftsQueryStr) {
    const conditions = ["pages_fts MATCH ?", ...extraConditions];
    const params = [ftsQueryStr, ...extraParams];
    return db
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
  }

  // Tier 0: pages where all query words actually sit near each other
  // (see nearQuery above) — this is almost always the more relevant match
  // for a multi-word search. Tier 1: everything else that merely contains
  // all the words somewhere on the page, as a fallback for recall. Tier 0
  // results are always shown first; within each tier, FTS5's own bm25-based
  // `rank` breaks ties (shard-local, as before).
  const nearKeys = new Set();
  let nearRows = [];
  let fallbackRows = [];
  for (const db of shards) {
    if (nearQuery) {
      try {
        const rs = runQuery(db, nearQuery);
        for (const r of rs) nearKeys.add(`${r.book_slug}#${r.page}`);
        nearRows.push(...rs);
      } catch (e) {
        // A malformed NEAR query (rare) just means no proximity tier for
        // this shard — fall through to the plain match below.
      }
    }
    try {
      const rs = runQuery(db, matchQuery);
      fallbackRows.push(...rs);
    } catch (e) {
      // A shard erroring (e.g. malformed MATCH query) shouldn't sink the
      // whole search — skip it and keep the rest.
    }
  }
  nearRows.sort((a, b) => a.rank - b.rank);
  fallbackRows = fallbackRows.filter((r) => !nearKeys.has(`${r.book_slug}#${r.page}`));
  fallbackRows.sort((a, b) => a.rank - b.rank);

  let rows = [...nearRows, ...fallbackRows].slice(0, 100);

  const results = rows.map((r) => ({
    book_slug: r.book_slug,
    book_title: r.book_title,
    author: r.author,
    page: r.page,
    close_match: nearKeys.has(`${r.book_slug}#${r.page}`),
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

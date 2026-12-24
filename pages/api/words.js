const { getBookDb, getManifest } = require("../../lib/db");
const { normalize } = require("../../lib/normalize");
const { resolveR2BaseUrl } = require("../../lib/r2");

export default function handler(req, res) {
  const { book, page, q } = req.query;
  if (!book || !page) return res.status(400).json({ error: "book and page required" });

  const bdb = getBookDb(book.toString());
  if (!bdb) return res.status(404).json({ error: "book not found" });

  const pageRow = bdb.prepare("SELECT width, height FROM pages WHERE page=?").get(Number(page));
  if (!pageRow) return res.status(404).json({ error: "page not found" });

  const manifest = getManifest();
  const bookMeta = manifest.books[book.toString()];

  let boxes = [];
  const normQ = normalize((q || "").toString());
  const tokens = normQ.split(/\s+/).filter(Boolean);
  if (tokens.length > 0) {
    const placeholders = tokens.map(() => "?").join(",");
    boxes = bdb
      .prepare(
        `SELECT norm_word, x0, y0, x1, y1 FROM words
         WHERE page=? AND norm_word IN (${placeholders})`
      )
      .all(Number(page), ...tokens);
  }

  res.status(200).json({
    width: pageRow.width,
    height: pageRow.height,
    boxes,
    bookTitle: bookMeta?.title ?? book,
    pageCount: bookMeta?.page_count ?? null,
    driveUrl: bookMeta?.drive_url ?? null,
    r2BaseUrl: resolveR2BaseUrl(bookMeta?.r2),
  });
}

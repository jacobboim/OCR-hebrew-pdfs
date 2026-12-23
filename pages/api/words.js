const { getDb } = require("../../lib/db");
const { normalize } = require("../../lib/normalize");

export default async function handler(req, res) {
  const { book, page, q } = req.query;
  if (!book || !page) return res.status(400).json({ error: "book and page required" });

  const db = await getDb();
  const pageRow = db
    .prepare("SELECT width, height FROM pages WHERE book_slug=? AND page=?")
    .get(book, Number(page));
  if (!pageRow) return res.status(404).json({ error: "page not found" });

  const bookRow = db.prepare("SELECT title, page_count FROM books WHERE slug=?").get(book);

  let boxes = [];
  const normQ = normalize((q || "").toString());
  const tokens = normQ.split(/\s+/).filter(Boolean);
  if (tokens.length > 0) {
    const placeholders = tokens.map(() => "?").join(",");
    boxes = db
      .prepare(
        `SELECT norm_word, x0, y0, x1, y1 FROM words
         WHERE book_slug=? AND page=? AND norm_word IN (${placeholders})`
      )
      .all(book, Number(page), ...tokens);
  }

  res.status(200).json({
    width: pageRow.width,
    height: pageRow.height,
    boxes,
    bookTitle: bookRow?.title ?? book,
    pageCount: bookRow?.page_count ?? null,
  });
}

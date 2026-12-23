const fs = require("fs");
const path = require("path");
const { ensureBookPages } = require("../../../../lib/blob-assets");

// Serves a single rendered page JPEG. Replaces the old public/pages/<book>/<n>.jpg
// static file (removed from git — see data/blob-manifest.json): on first
// request for a book this downloads+extracts that book's tar.gz bundle from
// Vercel Blob Storage into /tmp, then serves straight from there. A warm
// serverless instance re-uses the extracted files for later page requests.
export default async function handler(req, res) {
  const { book, page } = req.query;
  if (!book || !page) return res.status(400).end("book and page required");

  let dir;
  try {
    dir = await ensureBookPages(book.toString());
  } catch (e) {
    return res.status(404).end(`book not found: ${e.message}`);
  }

  const filePath = path.join(dir, `${Number(page)}.jpg`);
  if (!fs.existsSync(filePath)) return res.status(404).end("page not found");

  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  fs.createReadStream(filePath).pipe(res);
}

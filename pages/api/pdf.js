const fs = require("fs");
const path = require("path");
const { PDFDocument } = require("pdf-lib");
const { getManifest } = require("../../lib/db");
const { resolveR2BaseUrl } = require("../../lib/r2");

// Builds the full book as a single PDF, on demand, by stitching together
// the already-rasterized per-page JPEGs (same ones the viewer shows one
// at a time) -- no original source PDF is kept around for most books, so
// this is generated, not just served. Embedding a JPEG into a PDF page
// with pdf-lib doesn't re-encode it (just wraps the existing JPEG bytes
// in a DCTDecode image stream), so this is fast even for 500+ page books.
//
// Pages already migrated to R2 are fetched over HTTP (in parallel, with
// a concurrency cap) instead of read from local disk.

const CONCURRENCY = 24;

async function readLocal(book, page) {
  return fs.readFileSync(path.join(process.cwd(), "public", "pages", book, `${page}.jpg`));
}

async function fetchRemote(baseUrl, book, page) {
  const res = await fetch(`${baseUrl}/pages/${book}/${page}.jpg`);
  if (!res.ok) throw new Error(`fetch failed for page ${page}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export default async function handler(req, res) {
  const { book } = req.query;
  if (!book) return res.status(400).json({ error: "book required" });

  const manifest = getManifest();
  const bookMeta = manifest.books[book.toString()];
  if (!bookMeta) return res.status(404).json({ error: "book not found" });

  const pageCount = bookMeta.page_count;
  if (!pageCount) return res.status(404).json({ error: "page count unknown" });

  const r2BaseUrl = resolveR2BaseUrl(bookMeta.r2);
  const pageNums = Array.from({ length: pageCount }, (_, i) => i + 1);

  let jpegs;
  try {
    jpegs = await mapWithConcurrency(pageNums, CONCURRENCY, (page) =>
      r2BaseUrl ? fetchRemote(r2BaseUrl, book.toString(), page) : readLocal(book.toString(), page)
    );
  } catch (err) {
    return res.status(502).json({ error: "failed to assemble pages", detail: String(err) });
  }

  const doc = await PDFDocument.create();
  for (const bytes of jpegs) {
    const img = await doc.embedJpg(bytes);
    const page = doc.addPage([img.width, img.height]);
    page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }
  const pdfBytes = await doc.save();

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${book}.pdf"`);
  res.setHeader("Cache-Control", "public, max-age=86400, immutable");
  res.status(200).send(Buffer.from(pdfBytes));
}

export const config = {
  api: { responseLimit: "300mb" },
};

// Give large (500+ page) books more time to assemble on Vercel than the
// default serverless timeout. Ignored (capped) on plans that don't allow it.
export const maxDuration = 60;

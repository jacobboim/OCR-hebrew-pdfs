# rav-kluger-search

A rimm-search-style full-text search engine over a folder of Hebrew sefer
PDFs, built to be self-hosted on Vercel.

## How it works

Many of these PDFs (especially older hebrewbooks.org scans) have an embedded
text layer that looks fine to the eye but extracts as garbage (wrong
font/cmap mapping), so this project doesn't trust the PDF's own text at all.
Instead, for each PDF:

1. **Rasterize** every page to a PNG (`pdftoppm`, 150 dpi).
2. **OCR** each page image with Tesseract (`-l heb`, hOCR output), which
   gives both the page's text and a bounding box for every word.
3. **Normalize** the OCR'd text (strip nikud/cantillation, normalize geresh
   marks) so search is vowel-insensitive, same as the original rimm-search.
4. **Index** the normalized page text into a SQLite FTS5 table, and store
   every word's bounding box in a `words` table, keyed by (book, page).

At runtime, the Next.js app only *reads* `data/index.db` (bundled in the
repo) — no OCR happens on the server, so the app itself is fast and has no
external dependencies.

- `/` — search box, hits snippet-highlighted like the original.
- `/v/[book]/[page]?q=...` — the viewer: shows the page as an image, with
  yellow highlight boxes drawn over every occurrence of the query's words
  (positions come straight from the OCR'd bounding boxes), plus prev/next
  page buttons.

## Adding more books

1. Drop the PDF(s) into `pdfs-source/` (gitignored — large binaries don't
   belong in git).
2. `pip install beautifulsoup4 lxml` (once) and make sure `tesseract`
   (with the `heb` language pack) and `pdftoppm` (poppler-utils) are on
   your PATH.
3. Run:
   ```
   python3 scripts/ocr_index.py
   ```
   It's resumable — rerunning skips pages already indexed in `data/index.db`.
4. Convert the freshly rasterized PNGs in `data/pages/<slug>/` to
   web-sized JPEGs under `public/pages/<slug>/` (the build step the repo
   ships with already does this — see `scripts/make_web_images.py`).
5. Commit `data/index.db` and `public/pages/` and push — Vercel picks up
   the new book on the next deploy automatically.

## Local dev

```
npm install
npm run dev
```

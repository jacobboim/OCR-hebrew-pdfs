#!/usr/bin/env python3
"""
OCR a set of Hebrew sefer PDFs into a searchable SQLite FTS5 index + page
PNGs + per-page word bounding boxes, ready for a Next.js viewer to render
highlights on top of the page image (rimm-search style).

For each <slug>.pdf in INPUT_DIR:
  - rasterize every page to PNG (outputs/pages/<slug>/<page>.png)
  - run tesseract (heb) in hOCR mode to get word text + bounding boxes
  - normalize Hebrew text (strip nikud, strip maqaf/geresh/gershayim marks)
  - write one row per page into the `pages` table + FTS5 `pages_fts` index
  - write one row per word into `words` table (for highlight overlays)
"""
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
INPUT_DIR = REPO_ROOT / "pdfs-source"
OUT_DIR = REPO_ROOT / "data"
PAGES_DIR = OUT_DIR / "pages"
DB_PATH = OUT_DIR / "index.db"
DPI = 150

NIKUD_RE = re.compile(r"[\u0591-\u05C7]")  # cantillation + nikud + geresh marks in that block


def normalize(text: str) -> str:
    """Strip nikud/cantillation so search matches regardless of vocalization."""
    text = NIKUD_RE.sub("", text)
    text = text.replace("\u05f3", "'").replace("\u05f4", '"')  # Hebrew geresh/gershayim -> ascii
    return text


def init_db(conn: sqlite3.Connection):
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS books (
            slug TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            page_count INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pages (
            book_slug TEXT NOT NULL,
            page INTEGER NOT NULL,
            text TEXT NOT NULL,
            norm_text TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            PRIMARY KEY (book_slug, page)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
            norm_text,
            book_slug UNINDEXED,
            page UNINDEXED,
            tokenize = 'unicode61 remove_diacritics 0'
        );
        CREATE TABLE IF NOT EXISTS words (
            book_slug TEXT NOT NULL,
            page INTEGER NOT NULL,
            norm_word TEXT NOT NULL,
            x0 INTEGER NOT NULL,
            y0 INTEGER NOT NULL,
            x1 INTEGER NOT NULL,
            y1 INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_words_lookup ON words(book_slug, page, norm_word);
        """
    )
    conn.commit()


def rasterize(pdf_path: Path, slug: str) -> int:
    out_dir = PAGES_DIR / slug
    out_dir.mkdir(parents=True, exist_ok=True)
    prefix = out_dir / "page"
    subprocess.run(
        ["pdftoppm", "-r", str(DPI), "-png", str(pdf_path), str(prefix)],
        check=True,
    )
    pages = sorted(out_dir.glob("page-*.png"))
    # pdftoppm pads differently depending on page count; normalize names to page-<n>.png (no padding)
    renamed = 0
    for p in pages:
        m = re.search(r"page-0*(\d+)\.png$", p.name)
        if not m:
            continue
        n = int(m.group(1))
        target = out_dir / f"{n}.png"
        if p != target:
            p.rename(target)
        renamed += 1
    return renamed


def ocr_page(png_path: Path):
    """Return (full_text, width, height, [(word, x0,y0,x1,y1), ...]) via tesseract hOCR."""
    from bs4 import BeautifulSoup

    result = subprocess.run(
        ["tesseract", str(png_path), "stdout", "-l", "heb", "--psm", "6", "hocr"],
        capture_output=True,
        text=True,
        check=True,
    )
    soup = BeautifulSoup(result.stdout, "xml")
    page_div = soup.find("div", class_="ocr_page")
    width, height = 0, 0
    if page_div and page_div.get("title"):
        m = re.search(r"bbox 0 0 (\d+) (\d+)", page_div["title"])
        if m:
            width, height = int(m.group(1)), int(m.group(2))
    words = []
    full_text_parts = []
    for span in soup.find_all("span", class_="ocrx_word"):
        title = span.get("title", "")
        m = re.search(r"bbox (\d+) (\d+) (\d+) (\d+)", title)
        if not m:
            continue
        x0, y0, x1, y1 = (int(g) for g in m.groups())
        word = span.get_text().strip()
        if not word:
            continue
        full_text_parts.append(word)
        words.append((normalize(word), x0, y0, x1, y1))
    return " ".join(full_text_parts), width, height, words


def main():
    if not INPUT_DIR.exists():
        print(f"No input dir {INPUT_DIR}", file=sys.stderr)
        sys.exit(1)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    init_db(conn)

    pdfs = sorted(INPUT_DIR.glob("*.pdf"))
    for pdf_path in pdfs:
        slug = pdf_path.stem
        title = slug.replace("-", " ")
        print(f"=== {slug} ===", flush=True)
        n_pages = rasterize(pdf_path, slug)
        conn.execute(
            "INSERT OR REPLACE INTO books (slug, title, page_count) VALUES (?,?,?)",
            (slug, title, n_pages),
        )
        conn.commit()
        for page_num in range(1, n_pages + 1):
            png_path = PAGES_DIR / slug / f"{page_num}.png"
            if not png_path.exists():
                continue
            # skip if already done (resumable)
            existing = conn.execute(
                "SELECT 1 FROM pages WHERE book_slug=? AND page=?", (slug, page_num)
            ).fetchone()
            if existing:
                continue
            text, width, height, words = ocr_page(png_path)
            norm_text = normalize(text)
            conn.execute(
                "INSERT OR REPLACE INTO pages (book_slug, page, text, norm_text, width, height) VALUES (?,?,?,?,?,?)",
                (slug, page_num, text, norm_text, width, height),
            )
            conn.execute(
                "INSERT INTO pages_fts (norm_text, book_slug, page) VALUES (?,?,?)",
                (norm_text, slug, page_num),
            )
            conn.executemany(
                "INSERT INTO words (book_slug, page, norm_word, x0, y0, x1, y1) VALUES (?,?,?,?,?,?,?)",
                [(slug, page_num, w, x0, y0, x1, y1) for (w, x0, y0, x1, y1) in words],
            )
            conn.commit()
            if page_num % 25 == 0:
                print(f"  {slug}: {page_num}/{n_pages} pages OCR'd", flush=True)
        print(f"  {slug}: done, {n_pages} pages", flush=True)

    conn.close()
    print("All done.")


if __name__ == "__main__":
    main()

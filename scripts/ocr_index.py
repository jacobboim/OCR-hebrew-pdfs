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
from concurrent.futures import ThreadPoolExecutor, as_completed

import unidecode

REPO_ROOT = Path(__file__).resolve().parent.parent
INPUT_DIR = REPO_ROOT / "pdfs-source"
OUT_DIR = REPO_ROOT / "data"
PAGES_DIR = OUT_DIR / "pages"
DB_PATH = OUT_DIR / "index.db"
DPI = 150
OCR_WORKERS = int(os.environ.get("OCR_WORKERS", "2"))
AUTHOR = "Rav Kluger"

NIKUD_RE = re.compile(r"[\u0591-\u05C7]")  # cantillation + nikud + geresh marks in that block


def slugify(title: str) -> str:
    """ASCII, URL/filesystem-safe slug derived from a (likely Hebrew) title."""
    s = unidecode.unidecode(title)
    s = s.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = re.sub(r"-+", "-", s).strip("-")
    return s or "untitled"


def resolve_slug_collision(conn: sqlite3.Connection, slug: str, title: str) -> str:
    """unidecode-based slugify() can map two genuinely different Hebrew
    titles to the identical ASCII slug (e.g. two titles differing only in
    a letter unidecode transliterates the same way, like ה vs ח both -> 'h').
    Left unchecked, the second book's own-title-mismatch would be silently
    treated as "this book is already indexed" and its content would never
    get processed at all. If `slug` is already used by a DIFFERENT title,
    append -2, -3, ... until we find a free slug (or the same title, which
    means this really is the same book / a resume)."""
    n = 1
    candidate = slug
    while True:
        row = conn.execute("SELECT title FROM books WHERE slug=?", (candidate,)).fetchone()
        if row is None or row[0] == title:
            return candidate
        n += 1
        candidate = f"{slug}-dup{n}"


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
            page_count INTEGER NOT NULL,
            author TEXT NOT NULL DEFAULT ''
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
    # Defensive migration for DBs created before the `author` column existed.
    cols = [r[1] for r in conn.execute("PRAGMA table_info(books)").fetchall()]
    if "author" not in cols:
        conn.execute("ALTER TABLE books ADD COLUMN author TEXT NOT NULL DEFAULT ''")
    conn.commit()


def pdf_page_count(pdf_path: Path) -> int:
    result = subprocess.run(["pdfinfo", str(pdf_path)], capture_output=True, text=True, check=True)
    m = re.search(r"^Pages:\s+(\d+)", result.stdout, re.MULTILINE)
    return int(m.group(1)) if m else 0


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
    # Optional positional args (all default to the Rav Kluger pilot config,
    # so the original invocation `ocr_index.py` with no args keeps working):
    #   ocr_index.py [input_dir] [db_path] [author] [slug_prefix]
    input_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else INPUT_DIR
    db_path = Path(sys.argv[2]) if len(sys.argv) > 2 else DB_PATH
    author = sys.argv[3] if len(sys.argv) > 3 else AUTHOR
    slug_prefix = sys.argv[4] if len(sys.argv) > 4 else ""

    global PAGES_DIR
    PAGES_DIR = db_path.parent / "pages"

    if not input_dir.exists():
        print(f"No input dir {input_dir}", file=sys.stderr)
        sys.exit(1)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    init_db(conn)

    pdfs = sorted(input_dir.glob("*.pdf"))
    for pdf_path in pdfs:
        title = pdf_path.stem.strip()
        slug = f"{slug_prefix}-{slugify(title)}" if slug_prefix else slugify(title)
        slug = resolve_slug_collision(conn, slug, title)

        # Cheap pre-check: if this book is already fully indexed, skip the
        # (slow) rasterize step entirely instead of redoing it just to find
        # out every page already exists.
        expected_pages = pdf_page_count(pdf_path)
        indexed_count = conn.execute(
            "SELECT COUNT(*) FROM pages WHERE book_slug=?", (slug,)
        ).fetchone()[0]
        if expected_pages and indexed_count >= expected_pages:
            print(f"=== {slug} ({title}) === already fully indexed ({indexed_count} pages), skipping", flush=True)
            continue

        print(f"=== {slug} ({title}) ===", flush=True)
        n_pages = rasterize(pdf_path, slug)
        conn.execute(
            "INSERT OR REPLACE INTO books (slug, title, page_count, author) VALUES (?,?,?,?)",
            (slug, title, n_pages, author),
        )
        conn.commit()

        todo = []
        for page_num in range(1, n_pages + 1):
            png_path = PAGES_DIR / slug / f"{page_num}.png"
            if not png_path.exists():
                continue
            existing = conn.execute(
                "SELECT 1 FROM pages WHERE book_slug=? AND page=?", (slug, page_num)
            ).fetchone()
            if existing:
                continue
            todo.append((page_num, png_path))

        if not todo:
            print(f"  {slug}: already fully indexed, {n_pages} pages", flush=True)
            continue

        done_count = 0
        with ThreadPoolExecutor(max_workers=OCR_WORKERS) as pool:
            futures = {
                pool.submit(ocr_page, png_path): page_num for page_num, png_path in todo
            }
            for fut in as_completed(futures):
                page_num = futures[fut]
                text, width, height, words = fut.result()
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
                done_count += 1
                if done_count % 25 == 0:
                    print(f"  {slug}: {done_count}/{len(todo)} pages OCR'd", flush=True)
        print(f"  {slug}: done, {n_pages} pages", flush=True)

    conn.close()
    print("All done.")


if __name__ == "__main__":
    main()

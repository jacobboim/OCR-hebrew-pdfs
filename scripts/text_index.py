#!/usr/bin/env python3
"""
Index a set of digitally-typeset Hebrew sefer PDFs (ones that already carry
a real, directly-extractable text layer — no OCR needed) into the same
searchable SQLite FTS5 index + page images + word-bounding-box schema used
by scripts/ocr_index.py, so both corpora are searchable from one app.

Unlike ocr_index.py (scanned PDFs -> rasterize -> tesseract hOCR), this
script trusts the PDF's own text layer:
  - rasterize every page to PNG (same as ocr_index.py, for the viewer image)
  - run `pdftotext -bbox` ONCE per PDF to get every page's words + their
    bounding boxes (in PDF points) directly from the text layer
  - scale those boxes from points into the PNG's pixel space
  - write the same pages / pages_fts / words rows ocr_index.py writes,
    tagged with a distinct `author` and a slug prefix so they can never
    collide with another corpus's slugs

This is much faster and more accurate than OCR whenever the source PDF's
text layer is good — confirmed book-by-book before indexing (see
check_text_layer() below): a prose sample is pulled and checked for enough
real Hebrew letters before trusting the rest of that file to this pipeline.
"""
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed

import unidecode
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = REPO_ROOT / "data"
PAGES_DIR = OUT_DIR / "pages"
DB_PATH = OUT_DIR / "index.db"
DPI = 150
WORKERS = int(os.environ.get("TEXT_INDEX_WORKERS", "2"))

NIKUD_RE = re.compile(r"[\u0591-\u05C7]")
HEBREW_RE = re.compile(r"[\u05d0-\u05ea]")
ASCII_LETTER_RE = re.compile(r"[A-Za-z]")


def slugify(title: str) -> str:
    s = unidecode.unidecode(title)
    s = s.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = re.sub(r"-+", "-", s).strip("-")
    return s or "untitled"


def resolve_slug_collision(conn: sqlite3.Connection, slug: str, title: str) -> str:
    """See ocr_index.py's resolve_slug_collision: unidecode-based slugify()
    can map two different Hebrew titles to the identical ASCII slug (e.g.
    ה vs ח both -> 'h'), which would otherwise make the second book look
    "already indexed" under the first book's slug and silently skip it
    entirely. Disambiguate with a -dupN suffix when the title doesn't
    match what's already on that slug."""
    n = 1
    candidate = slug
    while True:
        row = conn.execute("SELECT title FROM books WHERE slug=?", (candidate,)).fetchone()
        if row is None or row[0] == title:
            return candidate
        n += 1
        candidate = f"{slug}-dup{n}"


def normalize(text: str) -> str:
    text = NIKUD_RE.sub("", text)
    text = text.replace("\u05f3", "'").replace("\u05f4", '"')
    return text


def init_db(conn: sqlite3.Connection):
    # Shares the exact schema ocr_index.py creates; safe to call on an
    # existing DB (IF NOT EXISTS) or a fresh one.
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
    subprocess.run(["pdftoppm", "-r", str(DPI), "-png", str(pdf_path), str(prefix)], check=True)
    pages = sorted(out_dir.glob("page-*.png"))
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


def check_text_layer(pdf_path: Path, n_pages: int) -> bool:
    """Sample a few pages' plain-text extraction; bail out (recommend OCR
    instead) if there isn't enough real Hebrew text to trust this pipeline."""
    sample_pages = sorted(set([1, max(1, n_pages // 2), max(1, n_pages - 1)]))
    hebrew_chars = 0
    ascii_chars = 0
    total_chars = 0
    for p in sample_pages:
        if p > n_pages:
            continue
        result = subprocess.run(
            ["pdftotext", "-f", str(p), "-l", str(p), str(pdf_path), "-"],
            capture_output=True, text=True,
        )
        text = result.stdout
        total_chars += len(text)
        hebrew_chars += len(HEBREW_RE.findall(text))
        ascii_chars += len(ASCII_LETTER_RE.findall(text))
    if total_chars < 20:
        return False
    # Accept either real Hebrew text or real (plain-ASCII) English/translation
    # text; reject pages whose "text" is mostly neither (the classic symptom
    # of a scrambled/symbol-mapped font: accented-Latin glyph soup that is
    # neither readable Hebrew nor readable English).
    return (hebrew_chars / total_chars > 0.05) or (ascii_chars / total_chars > 0.3)


def fix_rtl_word(text: str) -> str:
    """`pdftotext -bbox` emits each word's glyphs ordered by increasing
    x-coordinate (visual/left-to-right order) rather than logical reading
    order. For an LTR word that's the same thing, but for a Hebrew (RTL)
    word it comes out character-reversed (e.g. "מוהר\"ן" -> "ן\"רהומ"),
    which silently breaks every exact-text search against it even though
    the word displays fine via its bounding box. Reverse any word that
    contains a Hebrew letter back into logical order; leave pure
    ASCII/number words (page numbers, Latin text) untouched."""
    if HEBREW_RE.search(text):
        return text[::-1]
    return text


def extract_bbox_pages(pdf_path: Path):
    """Run `pdftotext -bbox` once for the whole PDF; return a list (1-indexed
    by position) of (width_pt, height_pt, [(word_text, x0,y0,x1,y1), ...])."""
    from bs4 import BeautifulSoup

    result = subprocess.run(
        ["pdftotext", "-bbox", str(pdf_path), "-"],
        capture_output=True, text=True, check=True,
    )
    soup = BeautifulSoup(result.stdout, "html.parser")
    pages = []
    for page_tag in soup.find_all("page"):
        try:
            w = float(page_tag.get("width", 0))
            h = float(page_tag.get("height", 0))
        except ValueError:
            w = h = 0.0
        words = []
        for word_tag in page_tag.find_all("word"):
            try:
                x0 = float(word_tag["xmin"])
                y0 = float(word_tag["ymin"])
                x1 = float(word_tag["xmax"])
                y1 = float(word_tag["ymax"])
            except (KeyError, ValueError):
                continue
            text = word_tag.get_text().strip()
            if not text:
                continue
            text = fix_rtl_word(text)
            words.append((text, x0, y0, x1, y1))
        pages.append((w, h, words))
    return pages


def process_pdf(pdf_path: Path, conn: sqlite3.Connection, author: str, slug_prefix: str):
    title = pdf_path.stem.strip()
    slug = f"{slug_prefix}-{slugify(title)}"
    slug = resolve_slug_collision(conn, slug, title)

    n_pages = pdf_page_count(pdf_path)
    if not n_pages:
        print(f"  !! {title}: pdfinfo couldn't read page count, skipping", flush=True)
        return

    indexed_count = conn.execute(
        "SELECT COUNT(*) FROM pages WHERE book_slug=?", (slug,)
    ).fetchone()[0]
    if indexed_count >= n_pages:
        print(f"=== {slug} ({title}) === already fully indexed ({indexed_count} pages), skipping", flush=True)
        return

    if not check_text_layer(pdf_path, n_pages):
        print(f"  !! {title}: text layer looks unreliable on sampled pages — "
              f"needs the OCR pipeline (scripts/ocr_index.py) instead, skipping", flush=True)
        return

    print(f"=== {slug} ({title}) ===", flush=True)
    rasterize(pdf_path, slug)
    conn.execute(
        "INSERT OR REPLACE INTO books (slug, title, page_count, author) VALUES (?,?,?,?)",
        (slug, title, n_pages, author),
    )
    conn.commit()

    bbox_pages = extract_bbox_pages(pdf_path)

    done = 0
    for i, (w_pt, h_pt, words) in enumerate(bbox_pages, start=1):
        existing = conn.execute(
            "SELECT 1 FROM pages WHERE book_slug=? AND page=?", (slug, i)
        ).fetchone()
        if existing:
            continue
        png_path = PAGES_DIR / slug / f"{i}.png"
        if png_path.exists():
            with Image.open(png_path) as im:
                px_w, px_h = im.size
        else:
            px_w = round(w_pt * DPI / 72) if w_pt else 0
            px_h = round(h_pt * DPI / 72) if h_pt else 0
        sx = (px_w / w_pt) if w_pt else (DPI / 72)
        sy = (px_h / h_pt) if h_pt else (DPI / 72)

        full_text_parts = []
        word_rows = []
        for text, x0, y0, x1, y1 in words:
            full_text_parts.append(text)
            word_rows.append((normalize(text), round(x0 * sx), round(y0 * sy), round(x1 * sx), round(y1 * sy)))
        full_text = " ".join(full_text_parts)
        norm_text = normalize(full_text)

        conn.execute(
            "INSERT OR REPLACE INTO pages (book_slug, page, text, norm_text, width, height) VALUES (?,?,?,?,?,?)",
            (slug, i, full_text, norm_text, px_w, px_h),
        )
        conn.execute(
            "INSERT INTO pages_fts (norm_text, book_slug, page) VALUES (?,?,?)",
            (norm_text, slug, i),
        )
        conn.executemany(
            "INSERT INTO words (book_slug, page, norm_word, x0, y0, x1, y1) VALUES (?,?,?,?,?,?,?)",
            [(slug, i, w, x0, y0, x1, y1) for (w, x0, y0, x1, y1) in word_rows],
        )
        conn.commit()
        done += 1
        if done % 25 == 0:
            print(f"  {slug}: {done}/{n_pages} pages indexed", flush=True)
    print(f"  {slug}: done, {n_pages} pages", flush=True)


def main():
    if len(sys.argv) < 4:
        print("usage: text_index.py <input_dir> <db_path> <author> [slug_prefix]", file=sys.stderr)
        sys.exit(1)
    input_dir = Path(sys.argv[1])
    db_path = Path(sys.argv[2])
    author = sys.argv[3]
    slug_prefix = sys.argv[4] if len(sys.argv) > 4 else slugify(author)[:8]

    if not input_dir.exists():
        print(f"No input dir {input_dir}", file=sys.stderr)
        sys.exit(1)

    global OUT_DIR, PAGES_DIR
    OUT_DIR = db_path.parent
    PAGES_DIR = OUT_DIR / "pages"
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(db_path)
    init_db(conn)

    pdfs = sorted(input_dir.glob("*.pdf"))
    print(f"Found {len(pdfs)} PDFs in {input_dir}", flush=True)
    for pdf_path in pdfs:
        try:
            process_pdf(pdf_path, conn, author, slug_prefix)
        except Exception as e:
            print(f"  !! {pdf_path.name}: FAILED: {e}", flush=True)

    conn.close()
    print("All done.")


if __name__ == "__main__":
    main()

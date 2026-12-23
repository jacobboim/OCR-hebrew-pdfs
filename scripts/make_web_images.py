#!/usr/bin/env python3
"""Compress the OCR pipeline's rasterized page PNGs (data/pages/) into
web-sized JPEGs (public/pages/) so the git repo and page loads stay small.
Safe to rerun — skips files that already exist.
"""
from pathlib import Path
from PIL import Image

SRC = Path(__file__).resolve().parent.parent / "data" / "pages"
DST = Path(__file__).resolve().parent.parent / "public" / "pages"
QUALITY = 78


def main():
    if not SRC.exists():
        print(f"No {SRC} — run scripts/ocr_index.py first.")
        return
    n = 0
    for book_dir in sorted(SRC.iterdir()):
        if not book_dir.is_dir():
            continue
        out_dir = DST / book_dir.name
        out_dir.mkdir(parents=True, exist_ok=True)
        for png in sorted(book_dir.glob("*.png"), key=lambda p: int(p.stem)):
            out_path = out_dir / f"{png.stem}.jpg"
            if out_path.exists():
                continue
            with Image.open(png) as im:
                im.convert("RGB").save(out_path, "JPEG", quality=QUALITY, optimize=True)
            n += 1
    print(f"Wrote {n} new JPEGs to {DST}")


if __name__ == "__main__":
    main()

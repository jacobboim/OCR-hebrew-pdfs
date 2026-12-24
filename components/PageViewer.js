import { useEffect, useRef, useState } from "react";

// Books migrated to Cloudflare R2 are served from this public bucket URL
// instead of the local /public/pages copy (see data/manifest.json's
// per-book "r2" flag, set by scripts/upload_to_r2.py).
const R2_PUBLIC_URL = "https://pub-46fb8dac16df4cedb3e6ae29de0d0468.r2.dev";

// Renders one page (image + word-highlight boxes + prev/next bar).
// Used both as the full standalone /v/[book]/[page] route and, embedded,
// as the right-hand pane of the desktop split search view.
//
//   - onGoTo(pageNumber): called when the prev/next buttons are pressed
//   - backHref: full mode only — renders a "← לחיפוש" link to this href
//   - onClose: embedded mode only — renders a "✕ close" button
export default function PageViewer({ book, page, q, onGoTo, backHref, onClose, embedded }) {
  const [data, setData] = useState(null);
  const [displaySize, setDisplaySize] = useState(null);
  const imgRef = useRef(null);

  useEffect(() => {
    if (!book || !page) return;
    setData(null);
    setDisplaySize(null);
    const url = `/api/words?book=${book}&page=${page}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
    fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then(setData);
  }, [book, page, q]);

  function onImgLoad() {
    if (imgRef.current) {
      setDisplaySize({
        width: imgRef.current.clientWidth,
        height: imgRef.current.clientHeight,
      });
    }
  }

  if (!book || !page) return null;

  const pageNum = Number(page);
  const pageCount = data?.pageCount;
  const scale = data && displaySize ? displaySize.width / data.width : 0;

  return (
    <div className={embedded ? "viewer viewer-embedded" : "viewer"}>
      <div className="viewer-bar">
        <button onClick={() => onGoTo(pageNum - 1)} disabled={pageNum <= 1}>
          ▶ הקודם
        </button>
        <button onClick={() => onGoTo(pageNum + 1)} disabled={pageCount ? pageNum >= pageCount : false}>
          הבא ◀
        </button>
        <div className="title">
          {data?.bookTitle || book}
          <span className="page-of">
            {" "}
            {pageNum}
            {pageCount ? ` / ${pageCount}` : ""}
          </span>
        </div>
        {embedded ? (
          <button type="button" className="close-btn" onClick={onClose}>
            ✕ סגור
          </button>
        ) : (
          <a href={backHref}>← לחיפוש</a>
        )}
        {data?.driveUrl && (
          <a href={data.driveUrl} target="_blank" rel="noopener noreferrer" className="drive-link">
            פתח בדרייב
          </a>
        )}
      </div>
      <div className="viewer-page-wrap">
        <div className="viewer-page">
          <img
            ref={imgRef}
            src={
              data?.r2
                ? `${R2_PUBLIC_URL}/pages/${book}/${pageNum}.jpg`
                : `/pages/${book}/${pageNum}.jpg`
            }
            alt={`page ${pageNum}`}
            onLoad={onImgLoad}
          />
          {data &&
            displaySize &&
            data.boxes.map((b, i) => (
              <div
                key={i}
                className="highlight-box"
                style={{
                  left: b.x0 * scale,
                  top: b.y0 * scale,
                  width: (b.x1 - b.x0) * scale,
                  height: (b.y1 - b.y0) * scale,
                }}
              />
            ))}
        </div>
      </div>
    </div>
  );
}

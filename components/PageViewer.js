import { useEffect, useRef, useState } from "react";

// Books migrated to Cloudflare R2 are served from a public bucket URL
// instead of the local /public/pages copy. Which bucket (there can be
// more than one -- see lib/r2.js) is resolved server-side by
// /api/words and returned per-page as data.r2BaseUrl.

// Renders one page (image + word-highlight boxes + prev/next bar).
// Used both as the full standalone /v/[book]/[page] route and, embedded,
// as the right-hand pane of the desktop split search view.
//
//   - onGoTo(pageNumber): called when the prev/next buttons are pressed
//   - backHref: full mode only — renders a "← לחיפוש" link to this href
//   - onClose: embedded mode only — renders a "✕ close" button
// Minimum time the loading spinner stays up, so it reads as a deliberate
// loading state instead of a flash even when the image comes from cache.
const MIN_SPINNER_MS = 300;

export default function PageViewer({ book, page, q, onGoTo, backHref, onClose, embedded }) {
  const [data, setData] = useState(null);
  const [displaySize, setDisplaySize] = useState(null);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [minTimeDone, setMinTimeDone] = useState(false);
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

  // Reset the spinner whenever we switch to a different page image, and
  // keep it up for at least MIN_SPINNER_MS even if the image loads instantly.
  useEffect(() => {
    if (!book || !page) return;
    setImgLoaded(false);
    setMinTimeDone(false);
    const t = setTimeout(() => setMinTimeDone(true), MIN_SPINNER_MS);
    return () => clearTimeout(t);
  }, [book, page]);

  function onImgLoad() {
    if (imgRef.current) {
      setDisplaySize({
        width: imgRef.current.clientWidth,
        height: imgRef.current.clientHeight,
      });
    }
    setImgLoaded(true);
  }

  const showSpinner = !(imgLoaded && minTimeDone);

  if (!book || !page) return null;

  const pageNum = Number(page);
  const pageCount = data?.pageCount;
  const scale = data && displaySize ? displaySize.width / data.width : 0;

  return (
    <div className={embedded ? "viewer viewer-embedded" : "viewer"}>
      <div className="viewer-bar">
        <div className="bar-left">
          {embedded ? (
            <button type="button" className="close-btn" onClick={onClose}>
              ✕ Close
            </button>
          ) : (
            <a href={backHref}>← Back to search</a>
          )}
        </div>
        <div className="bar-center">
          <button onClick={() => onGoTo(pageNum - 1)} disabled={pageNum <= 1}>
            ◀ Previous
          </button>
          <div className="title">
            <span className="title-text">{data?.bookTitle || book}</span>
            <span className="page-of">
              {" "}
              {pageNum}
              {pageCount ? ` / ${pageCount}` : ""}
            </span>
          </div>
          <button onClick={() => onGoTo(pageNum + 1)} disabled={pageCount ? pageNum >= pageCount : false}>
            Next ▶
          </button>
        </div>
        <div className="bar-right">
          {data?.driveUrl && (
            <a href={data.driveUrl} target="_blank" rel="noopener noreferrer" className="drive-link">
              Open in Drive
            </a>
          )}
          <a
            href={`/api/pdf?book=${book}#page=${pageNum}`}
            target="_blank"
            rel="noopener noreferrer"
            className="pdf-link"
          >
            Open PDF
          </a>
        </div>
      </div>
      <div className="viewer-page-wrap">
        {showSpinner && (
          <div className="page-spinner" aria-label="Loading page">
            <div className="spinner-ring" />
          </div>
        )}
        <div className="viewer-page">
          <img
            ref={imgRef}
            src={
              data?.r2BaseUrl
                ? `${data.r2BaseUrl}/pages/${book}/${pageNum}.jpg`
                : `/pages/${book}/${pageNum}.jpg`
            }
            alt={`page ${pageNum}`}
            onLoad={onImgLoad}
            style={{ opacity: showSpinner ? 0 : 1 }}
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

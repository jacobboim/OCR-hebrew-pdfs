import { useEffect, useMemo, useState, useRef } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import PageViewer from "../components/PageViewer";

// Session-only cache of the last search (query + filter + results), so
// coming back from the page viewer restores exactly where you left off
// instead of resetting to a blank search box.
const CACHE_KEY = "ocr-search-last";

// Above this width, clicking a result opens it inline in a right-hand
// pane instead of navigating away (see .split-view in globals.css).
// Below it (phones/narrow tablets), a click does a full-screen
// navigation to /v/[book]/[page] as before.
const DESKTOP_QUERY = "(min-width: 900px)";

// Authors whose sefarim list is long enough (many multi-volume series) to
// benefit from a second grouping level in the filter panel: sefarim sharing
// a base title (e.g. the 6 אשיחה בחוקיך volumes) collapse into one parent
// checkbox with its own expand arrow. Rav Mottel has too few sefarim to need
// this, so he's left out on purpose.
const SERIES_GROUPED_AUTHORS = new Set(["Rav Kluger", "Rav Itchie Meir Morgenstern"]);

// Derives a "series" grouping key from a book title: sefarim that reduce to
// the same key are presented as volumes of one series. This is a heuristic,
// not a lookup table, so it tolerates the archive's inconsistent OCR'd
// titles (stray leading "_", missing spaces before a dash, a trailing
// Arabic-numeral volume number) without needing per-book metadata.
function seriesKeyFor(title) {
  const clean = (title || "").replace(/^_+|_+$/g, "");
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  const meaningful = [];
  for (const raw of rawTokens) {
    let t = raw.replace(/^[-_'"().,]+|[-_'"().,]+$/g, "");
    if (!t) continue;
    if (/^\d+$/.test(t)) continue; // a bare index number, not part of the name
    t = t.replace(/\d+$/, ""); // "תניא1" -> "תניא", "desire 1" -> "desire"
    if (!t) continue;
    meaningful.push(t);
    if (meaningful.length === 2) break;
  }
  return meaningful.join(" ") || clean;
}

// Groups one author's books into series (2+ books sharing a key) and
// singles (everything else), in first-seen order, so the alphabetical-ish
// order the API already returns is preserved.
function groupBySeries(authorBooks) {
  const byKey = new Map();
  for (const b of authorBooks) {
    const key = seriesKeyFor(b.title);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(b);
  }
  const groups = [];
  const seen = new Set();
  for (const b of authorBooks) {
    const key = seriesKeyFor(b.title);
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({ key, books: byKey.get(key) });
  }
  return groups;
}

export default function Home() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [books, setBooks] = useState([]);
  const [selected, setSelected] = useState(null); // null until loaded; then Set<slug>
  const [filterOpen, setFilterOpen] = useState(false);
  const [expanded, setExpanded] = useState({}); // author -> bool
  const [expandedSeries, setExpandedSeries] = useState({}); // "author::seriesKey" -> bool
  const [results, setResults] = useState(null);
  const [loading, setLoading] = useState(false);
  const [isDesktop, setIsDesktop] = useState(false);
  const [open, setOpen] = useState(null); // { book, page } | null — inline-opened result
  const restoredFromUrl = useRef(false);

  useEffect(() => {
    const mql = window.matchMedia(DESKTOP_QUERY);
    setIsDesktop(mql.matches);
    const onChange = (e) => setIsDesktop(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    fetch("/api/books")
      .then((r) => r.json())
      .then((data) => {
        const list = data.books || [];
        setBooks(list);
        // If the URL carries a books filter (round-tripped from a prior
        // search via the viewer's back link), honor it; otherwise default
        // to everything selected.
        const booksParam = router.query.books;
        if (typeof booksParam === "string" && booksParam) {
          setSelected(new Set(booksParam.split(",").filter(Boolean)));
        } else {
          setSelected(new Set(list.map((b) => b.slug)));
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore the last search on mount: either from the URL (?q=...&books=...,
  // as reconstructed by the viewer's "back to search" link) or, failing
  // that, from the session cache (e.g. browser back button). Runs once
  // router.query is populated.
  //
  // A real page reload (Cmd+R / F5 / the browser's reload button) is the
  // one exception: that should always start from a blank search, not
  // whatever was last looked up. The Navigation Timing API tells us
  // whether this load was a "reload" as opposed to a normal navigation or
  // a back/forward — so only that case clears the cache and strips the
  // query string back to a bare "/".
  useEffect(() => {
    if (!router.isReady || restoredFromUrl.current) return;
    restoredFromUrl.current = true;

    const navEntry = performance.getEntriesByType("navigation")[0];
    const isReload = navEntry ? navEntry.type === "reload" : performance.navigation?.type === 1;
    if (isReload) {
      try {
        sessionStorage.removeItem(CACHE_KEY);
      } catch (e) {
        // ignore
      }
      if (router.query.q) {
        router.replace({ pathname: "/" }, undefined, { shallow: true });
      }
      return;
    }

    const urlQ = router.query.q;
    if (typeof urlQ === "string" && urlQ) {
      setQ(urlQ);
      try {
        const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
        if (cached && cached.q === urlQ && cached.booksParam === (router.query.books || "")) {
          setResults(cached.results);
          return;
        }
      } catch (e) {
        // ignore malformed cache
      }
      // No matching cache (e.g. fresh tab/shared link) — re-run the search.
      runSearchFor(urlQ, router.query.books || "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady]);

  const byAuthor = useMemo(() => {
    const m = new Map();
    for (const b of books) {
      if (!m.has(b.author)) m.set(b.author, []);
      m.get(b.author).push(b);
    }
    return m;
  }, [books]);

  const allSelected = selected && books.length > 0 && selected.size === books.length;
  const noneSelected = selected && selected.size === 0;

  function toggleBook(slug) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }

  function authorState(author) {
    const authorBooks = byAuthor.get(author) || [];
    const n = authorBooks.filter((b) => selected?.has(b.slug)).length;
    if (n === 0) return "none";
    if (n === authorBooks.length) return "all";
    return "some";
  }

  function toggleAuthor(author) {
    const state = authorState(author);
    const authorBooks = byAuthor.get(author) || [];
    setSelected((prev) => {
      const next = new Set(prev);
      const turnOn = state !== "all"; // "all" -> turn off; "none"/"some" -> turn on
      for (const b of authorBooks) {
        if (turnOn) next.add(b.slug);
        else next.delete(b.slug);
      }
      return next;
    });
  }

  function groupState(groupBooks) {
    const n = groupBooks.filter((b) => selected?.has(b.slug)).length;
    if (n === 0) return "none";
    if (n === groupBooks.length) return "all";
    return "some";
  }

  function toggleGroup(groupBooks) {
    const state = groupState(groupBooks);
    setSelected((prev) => {
      const next = new Set(prev);
      const turnOn = state !== "all";
      for (const b of groupBooks) {
        if (turnOn) next.add(b.slug);
        else next.delete(b.slug);
      }
      return next;
    });
  }

  function selectAll() {
    setSelected(new Set(books.map((b) => b.slug)));
  }
  function selectNone() {
    setSelected(new Set());
  }

  async function runSearchFor(qVal, booksParamStr) {
    if (!qVal || !qVal.trim()) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ q: qVal });
      if (booksParamStr) params.set("books", booksParamStr);
      const res = await fetch(`/api/search?${params.toString()}`);
      const data = await res.json();
      setResults(data.results);
      // Reflect the search in the URL (shallow — no server round-trip) and
      // cache it, so the viewer's back link and the browser back button
      // both land here with the same query + results already in hand.
      router.replace(
        { pathname: "/", query: booksParamStr ? { q: qVal, books: booksParamStr } : { q: qVal } },
        undefined,
        { shallow: true }
      );
      try {
        sessionStorage.setItem(
          CACHE_KEY,
          JSON.stringify({ q: qVal, booksParam: booksParamStr || "", results: data.results })
        );
      } catch (e) {
        // sessionStorage can fail (private mode, quota) — not critical
      }
    } finally {
      setLoading(false);
    }
  }

  function runSearch(e) {
    e.preventDefault();
    const booksParamStr = selected && !allSelected ? [...selected].join(",") : "";
    runSearchFor(q, booksParamStr);
    setOpen(null);
  }

  function onResultClick(e, r) {
    if (!isDesktop) return; // let the <Link> do its normal full-page navigation
    e.preventDefault();
    setOpen({ book: r.book_slug, page: r.page });
  }

  const booksQS = selected && !allSelected ? [...selected].join(",") : "";

  const searchColumn = (
    <div className="page">
      <Head>
        <title>אוצר הספרים · Otzar HaSefarim</title>
      </Head>
      <div className="search-sticky">
        <div className="masthead">
          <h1>אוצר הספרים</h1>
          <div className="subtitle">Full-text search across the archive</div>
          <div className="masthead-rule" />
        </div>
        <form className="search-row" onSubmit={runSearch}>
          <input
            type="text"
            placeholder="חפש בעברית"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            dir="rtl"
          />
          <button
            type="button"
            className="filter-toggle"
            onClick={() => setFilterOpen((v) => !v)}
          >
            Filter{!allSelected && selected ? ` (${selected.size}/${books.length})` : ""}
          </button>
          <button type="submit">{loading ? "…" : "Search"}</button>
        </form>
      </div>

      {filterOpen && (
        <div className="filter-panel">
          <div className="filter-panel-head">
            <button type="button" onClick={selectAll}>
              Select all · הכל
            </button>
            <button type="button" onClick={selectNone}>
              Select none · כלום
            </button>
            <span className="filter-count">
              {selected ? `${selected.size} / ${books.length} selected` : "loading…"}
            </span>
          </div>
          {[...byAuthor.keys()].map((author) => {
            const authorBooks = byAuthor.get(author) || [];
            const state = authorState(author);
            const isOpen = !!expanded[author];
            return (
              <div className="author-group" key={author}>
                <div className="author-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={state === "all"}
                      ref={(el) => {
                        if (el) el.indeterminate = state === "some";
                      }}
                      onChange={() => toggleAuthor(author)}
                    />
                    <strong>
                      {author} ({authorBooks.length})
                    </strong>
                  </label>
                  <button
                    type="button"
                    className="expand-btn"
                    onClick={() => setExpanded((e) => ({ ...e, [author]: !e[author] }))}
                  >
                    {isOpen ? "▼" : "▶"}
                  </button>
                </div>
                {isOpen && (
                  <div className="book-list">
                    {SERIES_GROUPED_AUTHORS.has(author)
                      ? groupBySeries(authorBooks).map((g) =>
                          g.books.length === 1 ? (
                            <label className="book-row" key={g.books[0].slug}>
                              <input
                                type="checkbox"
                                checked={selected?.has(g.books[0].slug) || false}
                                onChange={() => toggleBook(g.books[0].slug)}
                              />
                              {g.books[0].title}
                            </label>
                          ) : (
                            <div className="series-group" key={g.key}>
                              <div className="series-row">
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={groupState(g.books) === "all"}
                                    ref={(el) => {
                                      if (el) el.indeterminate = groupState(g.books) === "some";
                                    }}
                                    onChange={() => toggleGroup(g.books)}
                                  />
                                  {g.key} ({g.books.length})
                                </label>
                                <button
                                  type="button"
                                  className="expand-btn"
                                  onClick={() =>
                                    setExpandedSeries((e) => {
                                      const seriesId = `${author}::${g.key}`;
                                      return { ...e, [seriesId]: !e[seriesId] };
                                    })
                                  }
                                >
                                  {expandedSeries[`${author}::${g.key}`] ? "▼" : "▶"}
                                </button>
                              </div>
                              {expandedSeries[`${author}::${g.key}`] && (
                                <div className="book-list series-sublist">
                                  {g.books.map((b) => (
                                    <label className="book-row" key={b.slug}>
                                      <input
                                        type="checkbox"
                                        checked={selected?.has(b.slug) || false}
                                        onChange={() => toggleBook(b.slug)}
                                      />
                                      {b.title}
                                    </label>
                                  ))}
                                </div>
                              )}
                            </div>
                          )
                        )
                      : authorBooks.map((b) => (
                          <label className="book-row" key={b.slug}>
                            <input
                              type="checkbox"
                              checked={selected?.has(b.slug) || false}
                              onChange={() => toggleBook(b.slug)}
                            />
                            {b.title}
                          </label>
                        ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {noneSelected && filterOpen && (
        <div className="hint" style={{ color: "#a33" }}>
          No sefarim selected — search will return nothing until you select at least one.
        </div>
      )}

      {results !== null && (
        <div style={{ marginTop: 28 }}>
          <div className="results-count">{results.length} results</div>
          {results.map((r, i) => (
            <div
              className={
                "result" + (open && open.book === r.book_slug && open.page === r.page ? " result-active" : "")
              }
              key={i}
            >
              <Link
                href={`/v/${r.book_slug}/${r.page}?q=${encodeURIComponent(q)}${
                  booksQS ? `&books=${encodeURIComponent(booksQS)}` : ""
                }`}
                onClick={(e) => onResultClick(e, r)}
              >
                {r.book_title}
              </Link>
              <span className="meta">
                <span>{r.author}</span>
                <span className="page-badge">p.{r.page}</span>
              </span>
              <div className="snippet">
                {r.snippetParts.map((part, j) =>
                  part.mark ? <mark key={j}>{part.text}</mark> : <span key={j}>{part.text}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  if (isDesktop && open) {
    return (
      <div className="split-view">
        <div className="search-col">{searchColumn}</div>
        <div className="viewer-col">
          <PageViewer
            embedded
            book={open.book}
            page={open.page}
            q={q}
            onGoTo={(n) => {
              if (n < 1) return;
              setOpen((o) => ({ ...o, page: n }));
            }}
            onClose={() => setOpen(null)}
          />
        </div>
      </div>
    );
  }

  return searchColumn;
}


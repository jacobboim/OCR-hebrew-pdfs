import { useState } from "react";
import Link from "next/link";

export default function Home() {
  const [q, setQ] = useState("");
  const [results, setResults] = useState(null);
  const [loading, setLoading] = useState(false);

  async function runSearch(e) {
    e.preventDefault();
    if (!q.trim()) return;
    setLoading(true);
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      setResults(data.results);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="page">
      <h1>Search · חפש בספרים</h1>
      <form className="search-row" onSubmit={runSearch}>
        <input
          type="text"
          placeholder="Search in Hebrew · חפש בעברית"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          dir="rtl"
        />
        <button type="submit">{loading ? "…" : "Search · חפש"}</button>
      </form>
      <div className="hint">
        Ignores nikud. Several words = all on the same page. Click a result to open the page with your words highlighted.
      </div>

      {results !== null && (
        <div style={{ marginTop: 20 }}>
          <div style={{ color: "#666", marginBottom: 8 }}>{results.length} results</div>
          {results.map((r, i) => (
            <div className="result" key={i}>
              <Link href={`/v/${r.book_slug}/${r.page}?q=${encodeURIComponent(q)}`}>
                {r.book_title}
              </Link>
              <span className="meta">· p.{r.page}</span>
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
}

import { useRouter } from "next/router";
import PageViewer from "../../../components/PageViewer";

// Standalone full-screen viewer route. Used directly on mobile (tapping
// a result navigates here), and as the deep-link / shareable URL on
// desktop too, even though desktop normally opens results inline in the
// split view on the search page itself (see pages/index.js).
export default function ViewerPage() {
  const router = useRouter();
  const { book, page, q, books } = router.query;
  const booksQS = books ? `&books=${encodeURIComponent(books)}` : "";

  if (!book || !page) return null;

  function goTo(n) {
    if (n < 1) return;
    router.push(`/v/${book}/${n}${q ? `?q=${encodeURIComponent(q)}${booksQS}` : ""}`);
  }

  return (
    <PageViewer
      book={book}
      page={Number(page)}
      q={q}
      onGoTo={goTo}
      backHref={`/?q=${encodeURIComponent(q || "")}${booksQS}`}
    />
  );
}

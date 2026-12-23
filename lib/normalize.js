// Strip Hebrew nikud/cantillation (U+0591–U+05C7) so search is vowel-insensitive,
// and normalize geresh/gershayim to plain quote marks — mirrors scripts/ocr_index.py's
// normalize() so query-time and index-time normalization always agree.
const NIKUD_RE = /[\u0591-\u05C7]/g;

// Common single-letter prefixes (ה/ב/ל/ו/מ/כ/ש) are not stripped from the index
// (we keep the text as OCR'd); instead, a query that includes one of these prefixes
// is also tried without it, and vice versa, at search time (see pages/api/search.js).
const PREFIXES = ["ה", "ב", "ל", "ו", "מ", "כ", "ש"];

function normalize(text) {
  if (!text) return "";
  return text.replace(NIKUD_RE, "").replace(/\u05f3/g, "'").replace(/\u05f4/g, '"');
}

function prefixVariants(word) {
  const variants = new Set([word]);
  for (const p of PREFIXES) {
    if (word.startsWith(p) && word.length > 2) variants.add(word.slice(1));
    else variants.add(p + word);
  }
  return Array.from(variants);
}

module.exports = { normalize, prefixVariants, PREFIXES };

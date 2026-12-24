// Public Development URLs for each R2 bucket this site's page images are
// split across. A book's manifest entry carries a "r2" field that is
// either:
//   - falsy            -> not migrated, served from local /public/pages
//   - true (legacy)     -> migrated to the original bucket ("bucket1")
//   - "bucket1"/"bucket2" -> migrated to that specific bucket
//
// Add a new "bucketN": "https://pub-xxxx.r2.dev" entry here whenever a
// new R2 bucket/account is brought online (see scripts/upload_to_r2.py's
// R2_ENV_FILE override for uploading to a non-default bucket).
const R2_BUCKET_URLS = {
  bucket1: "https://pub-46fb8dac16df4cedb3e6ae29de0d0468.r2.dev",
  bucket2: "https://pub-51314b2b7aca4e96801ee3bba090b250.r2.dev",
};

// Resolves a manifest book's "r2" field (true | string | falsy) to the
// public base URL to serve its page images from, or null if not migrated.
function resolveR2BaseUrl(r2Field) {
  if (!r2Field) return null;
  if (r2Field === true) return R2_BUCKET_URLS.bucket1;
  return R2_BUCKET_URLS[r2Field] || null;
}

module.exports = { R2_BUCKET_URLS, resolveR2BaseUrl };

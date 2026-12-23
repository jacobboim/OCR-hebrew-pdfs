// Fetches the search DB and per-book page-image bundles from Vercel Blob
// Storage on demand, caching them in /tmp so a warm serverless instance
// reuses what it already downloaded. The DB and images are no longer
// committed to git (see data/blob-manifest.json, which IS committed and
// just maps book slug -> blob URL + the db's own blob URL).
const fs = require("fs");
const path = require("path");
const https = require("https");
const tar = require("tar");

const REPO_ROOT = path.join(__dirname, "..");
const MANIFEST_PATH = path.join(REPO_ROOT, "data", "blob-manifest.json");
const TMP_DB_PATH = "/tmp/index.db";
const TMP_PAGES_DIR = "/tmp/pages";

let _manifest = null;
function loadManifest() {
  if (_manifest) return _manifest;
  if (fs.existsSync(MANIFEST_PATH)) {
    _manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  } else {
    _manifest = { db: null, books: {} };
  }
  return _manifest;
}

function download(url, destPath) {
  return new Promise((resolve, reject) => {
    const tmpDest = `${destPath}.download-${process.pid}`;
    const file = fs.createWriteStream(tmpDest);
    https
      .get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          file.close();
          fs.unlinkSync(tmpDest);
          return download(res.headers.location, destPath).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          file.close();
          fs.unlink(tmpDest, () => {});
          return reject(new Error(`download failed: ${res.statusCode} ${url}`));
        }
        res.pipe(file);
        file.on("finish", () => {
          file.close(() => {
            fs.renameSync(tmpDest, destPath);
            resolve();
          });
        });
      })
      .on("error", (err) => {
        fs.unlink(tmpDest, () => {});
        reject(err);
      });
  });
}

// Local fallback for dev environments that still have data/index.db checked
// out on disk (e.g. before the first blob upload, or a local-only clone).
const LOCAL_DB_PATH = path.join(REPO_ROOT, "data", "index.db");

async function ensureDb() {
  if (fs.existsSync(TMP_DB_PATH)) return TMP_DB_PATH;
  const manifest = loadManifest();
  if (!manifest.db || !manifest.db.url) {
    if (fs.existsSync(LOCAL_DB_PATH)) return LOCAL_DB_PATH;
    throw new Error("No blob-manifest.json db entry and no local data/index.db found");
  }
  await download(manifest.db.url, TMP_DB_PATH);
  return TMP_DB_PATH;
}

const LOCAL_PAGES_DIR = path.join(REPO_ROOT, "public", "pages");

async function ensureBookPages(slug) {
  const destDir = path.join(TMP_PAGES_DIR, slug);
  if (fs.existsSync(destDir)) return destDir;

  // Local fallback: already-rasterized public/pages (dev, or before first upload).
  const localDir = path.join(LOCAL_PAGES_DIR, slug);
  if (fs.existsSync(localDir)) return localDir;

  const manifest = loadManifest();
  const entry = manifest.books[slug];
  if (!entry || !entry.url) {
    throw new Error(`No blob-manifest.json entry for book "${slug}"`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const tmpTar = `/tmp/${slug}-${process.pid}.tar.gz`;
  await download(entry.url, tmpTar);
  await tar.x({ file: tmpTar, cwd: destDir });
  fs.unlinkSync(tmpTar);
  return destDir;
}

module.exports = { ensureDb, ensureBookPages };

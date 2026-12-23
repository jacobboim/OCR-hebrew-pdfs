#!/usr/bin/env node
/**
 * Push the search database and page images to Vercel Blob Storage, since
 * they're now far too large (750MB+ db, multi-GB of images, still growing)
 * to commit into the git repo the way the original small pilot did.
 *
 * - data/index.db -> one blob at "data/index.db"
 * - public/pages/<slug>/*.jpg -> one tar.gz blob per book at "pages/<slug>.tar.gz"
 *   (bundling per book instead of one blob per page keeps the number of
 *   Blob "Advanced Operations" small — a few hundred uploads instead of
 *   tens of thousands, which matters on Vercel's Hobby free tier)
 *
 * Writes data/blob-manifest.json (slug -> tar.gz blob URL, plus the db URL)
 * which IS committed to git (tiny) so the deployed app knows what to fetch.
 *
 * Usage: BLOB_READ_WRITE_TOKEN=... node scripts/upload_assets.js
 * Safe to re-run: re-uploads anything whose local content changed (by size+mtime
 * vs. what's already in the manifest) and skips the rest.
 */
const fs = require("fs");
const path = require("path");
const { put } = require("@vercel/blob");
const tar = require("tar");
const os = require("os");

const REPO_ROOT = path.resolve(__dirname, "..");
const DB_PATH = path.join(REPO_ROOT, "data", "index.db");
const PAGES_DIR = path.join(REPO_ROOT, "public", "pages");
const MANIFEST_PATH = path.join(REPO_ROOT, "data", "blob-manifest.json");

function loadManifest() {
  if (fs.existsSync(MANIFEST_PATH)) {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  }
  return { db: null, books: {} };
}

function saveManifest(manifest) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
}

async function uploadDb(manifest) {
  const stat = fs.statSync(DB_PATH);
  const sig = `${stat.size}-${stat.mtimeMs}`;
  if (manifest.db && manifest.db.sig === sig) {
    console.log(`db: unchanged (${stat.size} bytes), skipping upload`);
    return;
  }
  console.log(`db: uploading ${DB_PATH} (${(stat.size / 1e6).toFixed(1)} MB)...`);
  const stream = fs.createReadStream(DB_PATH);
  const blob = await put("data/index.db", stream, {
    access: "public",
    addRandomSuffix: false,
    contentType: "application/octet-stream",
    allowOverwrite: true,
  });
  manifest.db = { url: blob.url, sig };
  saveManifest(manifest);
  console.log(`db: done -> ${blob.url}`);
}

async function uploadBook(slug, manifest) {
  const bookDir = path.join(PAGES_DIR, slug);
  const files = fs.readdirSync(bookDir).filter((f) => f.endsWith(".jpg"));
  if (files.length === 0) return;

  // Signature: file count + total size, cheap proxy for "did this change".
  let totalSize = 0;
  for (const f of files) totalSize += fs.statSync(path.join(bookDir, f)).size;
  const sig = `${files.length}-${totalSize}`;
  if (manifest.books[slug] && manifest.books[slug].sig === sig) {
    return false; // unchanged
  }

  const tmpTar = path.join(os.tmpdir(), `${slug}.tar.gz`);
  await tar.c({ gzip: true, file: tmpTar, cwd: bookDir }, files);
  const tarStat = fs.statSync(tmpTar);
  console.log(`  ${slug}: ${files.length} pages, tar ${(tarStat.size / 1e6).toFixed(1)} MB, uploading...`);
  const stream = fs.createReadStream(tmpTar);
  const blob = await put(`pages/${slug}.tar.gz`, stream, {
    access: "public",
    addRandomSuffix: false,
    contentType: "application/gzip",
    allowOverwrite: true,
  });
  fs.unlinkSync(tmpTar);
  manifest.books[slug] = { url: blob.url, sig, pageCount: files.length };
  saveManifest(manifest);
  return true;
}

async function main() {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    console.error("BLOB_READ_WRITE_TOKEN env var is required");
    process.exit(1);
  }
  const manifest = loadManifest();

  await uploadDb(manifest);

  const slugs = fs.existsSync(PAGES_DIR)
    ? fs.readdirSync(PAGES_DIR).filter((f) => fs.statSync(path.join(PAGES_DIR, f)).isDirectory())
    : [];
  console.log(`Found ${slugs.length} book image folders`);
  let uploaded = 0;
  let skipped = 0;
  for (const slug of slugs) {
    const did = await uploadBook(slug, manifest);
    if (did) uploaded++;
    else skipped++;
  }
  console.log(`Done. Uploaded ${uploaded} book(s), skipped ${skipped} unchanged.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

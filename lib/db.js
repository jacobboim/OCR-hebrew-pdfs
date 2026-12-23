// Node's own built-in SQLite (no native module to compile/ship — avoids
// better-sqlite3's Node-ABI/prebuilt-binary headaches entirely). Marked
// experimental as of Node 22+, but stable enough for read-only FTS5 queries.
const { DatabaseSync } = require("node:sqlite");
const { ensureDb } = require("./blob-assets");

let _db = null;
let _dbPromise = null;

// The db file is no longer bundled with the deployment (it's 750MB+ and
// growing) — it's fetched from Vercel Blob Storage into /tmp on first use
// per warm serverless instance, then reused for that instance's lifetime.
async function getDb() {
  if (_db) return _db;
  if (!_dbPromise) {
    _dbPromise = ensureDb().then((dbPath) => {
      _db = new DatabaseSync(dbPath, { readOnly: true });
      return _db;
    });
  }
  return _dbPromise;
}

module.exports = { getDb };

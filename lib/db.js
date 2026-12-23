const path = require("path");
// Node's own built-in SQLite (no native module to compile/ship — avoids
// better-sqlite3's Node-ABI/prebuilt-binary headaches entirely). Marked
// experimental as of Node 22+, but stable enough for read-only FTS5 queries.
const { DatabaseSync } = require("node:sqlite");

let _db = null;

function getDb() {
  if (_db) return _db;
  const dbPath = path.join(process.cwd(), "data", "index.db");
  _db = new DatabaseSync(dbPath, { readOnly: true });
  return _db;
}

module.exports = { getDb };

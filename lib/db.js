const path = require("path");
const Database = require("better-sqlite3");

let _db = null;

function getDb() {
  if (_db) return _db;
  const dbPath = path.join(process.cwd(), "data", "index.db");
  _db = new Database(dbPath, { readonly: true, fileMustExist: true });
  return _db;
}

module.exports = { getDb };

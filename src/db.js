// SQLite database (built into Node 22.13+). Data lives in data/app.db.
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "data");
fs.mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(process.env.DB_FILE || path.join(dir, "app.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
-- Key/value settings: profile, availability, google tokens, busy cache
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('call','dm')),
  title TEXT NOT NULL,
  len INTEGER NOT NULL,            -- minutes for calls, reply days for DMs
  price_pence INTEGER NOT NULL,
  popular INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
-- Wallet ledger: balance = SUM(amount_pence). Never edited, only appended.
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_pence INTEGER NOT NULL,
  kind TEXT NOT NULL,              -- topup | payment | refund
  label TEXT NOT NULL,
  ref TEXT UNIQUE,                 -- e.g. Stripe session id, so a payment is never credited twice
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  service_id TEXT NOT NULL,
  service_title TEXT NOT NULL,
  price_pence INTEGER NOT NULL,
  start_ms INTEGER,                -- null for Priority DMs
  end_ms INTEGER,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'confirmed',
  gcal_event_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_start ON bookings(start_ms);
`);

function getSetting(key, fallback) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? JSON.parse(row.value) : fallback;
}
function setSetting(key, value) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}

// Run fn inside a transaction; roll back if it throws.
function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

// First run: seed profile, availability and services.
if (!getSetting("profile")) {
  setSetting("profile", {
    name: "Riddhi Gujarathi",
    tagline: "Lets embrace AI together",
    about: "I help people and teams put AI to work: from first experiments to automations that save real hours. Book a session and bring your questions.",
    linkedin: "https://www.linkedin.com/",
  });
  setSetting("availability", { days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00", ahead: 14 });
  const ins = db.prepare("INSERT INTO services (id, kind, title, len, price_pence, popular, sort) VALUES (?, ?, ?, ?, ?, ?, ?)");
  [
    ["quick-chat", "call", "Quick chat", 30, 3000, 0],
    ["interview-prep", "call", "Interview prep & tips", 30, 3000, 0],
    ["resume-review", "call", "Resume review", 30, 3000, 0],
    ["career-guidance", "call", "Career guidance", 30, 3000, 0],
    ["mentorship", "call", "1:1 Mentorship", 30, 3000, 1],
    ["discovery", "call", "Discovery Call", 15, 3500, 0],
    ["ama", "dm", "Ask me anything", 2, 4500, 1],
    ["mock-interview", "call", "Mock interview", 60, 5000, 0],
  ].forEach((s, i) => ins.run(...s, i + 1));
}

module.exports = { db, getSetting, setSetting, tx };

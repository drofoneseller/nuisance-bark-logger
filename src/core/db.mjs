// SQLite via the built-in node:sqlite (Node >= 22.13). WAL mode, foreign keys on, SQL migrations.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations')

export function openDb(file, { migrate = true } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  if (migrate) runMigrations(db)
  return db
}

export function runMigrations(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL)')
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name))
  for (const f of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql')).sort()) {
    if (done.has(f)) continue
    db.exec('BEGIN')
    try {
      db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'))
      db.prepare('INSERT INTO schema_migrations (name, applied_ms) VALUES (?, ?)').run(f, Date.now())
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')").run()
}

export function tx(db, fn) {
  db.exec('BEGIN')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}

// Find or create a device row. `source` is 'rtsp' for cameras. One legacy column of the table is left at its default.
export function upsertDevice(db, { source = 'rtsp', sourceDeviceId, name, model = null }) {
  db.prepare(`INSERT INTO devices (source, source_device_id, name, model) VALUES (?, ?, ?, ?)
              ON CONFLICT (source, source_device_id) DO UPDATE SET name = excluded.name, model = COALESCE(excluded.model, model)`)
    .run(source, String(sourceDeviceId), name, model)
  return db.prepare('SELECT * FROM devices WHERE source = ? AND source_device_id = ?').get(source, String(sourceDeviceId))
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { layout as mkLayout, ensureLayout } from '../../src/core/home.mjs'
import { openDb } from '../../src/core/db.mjs'
import { parseConfig } from '../../src/core/config.mjs'

export function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rbl-test-'))
  const layout = ensureLayout(mkLayout(home))
  const db = openDb(layout.db)
  return { home, layout, db, cfg: parseConfig({}), cleanup() { try { db.close() } catch {} fs.rmSync(home, { recursive: true, force: true }) } }
}

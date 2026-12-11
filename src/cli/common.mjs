import fs from 'node:fs'
import path from 'node:path'
import { resolveHome, layout as mkLayout, ensureLayout } from '../core/home.mjs'
import { loadConfig } from '../core/config.mjs'
import { makeLogger } from '../core/log.mjs'
import { openDb } from '../core/db.mjs'

export function parseArgs(argv) {
  const pos = [], flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[k] = argv[++i]
      else flags[k] = true
    } else pos.push(a)
  }
  return { pos, flags }
}

export function setup() {
  const home = resolveHome()
  const cfg = loadConfig(path.join(home, 'config.json'))
  const layout = ensureLayout(mkLayout(home, cfg.storage.media_root))
  const log = makeLogger({ file: path.join(layout.logs, 'cli.jsonl'), echo: false })
  return { layout, cfg, log }
}

export function openDatabase(layout) { return openDb(layout.db) }
export const fmtMs = (ms, tz) => new Date(ms).toLocaleString('sv-SE', { timeZone: tz }).replace(' ', 'T')
export { fs }

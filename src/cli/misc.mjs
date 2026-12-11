import fs from 'node:fs'
import path from 'node:path'
import { openDatabase } from './common.mjs'
import { hasSecret } from '../core/secrets.mjs'
import { lockHolder } from '../core/lock.mjs'
import { summarize } from '../capture/coverage.mjs'
import { runDaemon } from '../daemon/main.mjs'
import { makeLogger } from '../core/log.mjs'

export async function status(ctx) {
  const holder = lockHolder(ctx.layout.lock)
  for (const e of ctx.cfg.sources) console.log(`Source ${e.id}${e.enabled === false ? ' (disabled)' : ''}: ${hasSecret(ctx.layout, e.id) ? 'password set' : 'PASSWORD MISSING (rbl source set-password ' + e.id + ')'}`)
  if (!ctx.cfg.sources.length) console.log('Sources: none configured (see config.example.json)')
  console.log(holder ? `Lock: held by pid ${holder.pid} (${holder.label ?? '?'}) since ${new Date(holder.started_ms).toISOString()}` : 'Lock: free (no daemon running)')
  if (!fs.existsSync(ctx.layout.db)) { console.log('Database: none yet'); return }
  const db = openDatabase(ctx.layout)
  const run = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get()
  if (run) console.log(`Last run #${run.id}: started ${new Date(run.started_ms).toISOString()}, last heartbeat ${Math.round((Date.now() - run.last_alive_ms) / 1000)} s ago${run.ended_ms ? `, ended (${run.end_reason})` : ''}`)
  for (const d of db.prepare('SELECT * FROM devices').all()) {
    const s = summarize(db, d.id, Date.now() - 3_600_000, Date.now())
    console.log(`Device ${d.id}: last-hour coverage ${s.coverage_pct?.toFixed(1) ?? 'n/a'}% (listening ${(s.listening / 1000).toFixed(0)} s, silent ${((s.silent + s.silent_unverified) / 1000).toFixed(0)} s, not listening ${(s.not_listening / 1000).toFixed(0)} s)`)
  }
  for (const r of db.prepare('SELECT kind, COUNT(*) n, SUM(bytes) b FROM files GROUP BY kind').all()) console.log(`Files ${r.kind}: ${r.n} (${(r.b / 1048576).toFixed(1)} MB)`)
}

export async function daemon(ctx, { flags }) {
  const log = makeLogger({ file: path.join(ctx.layout.logs, 'daemon.jsonl'), echo: true })
  try {
    const d = await runDaemon({ layout: ctx.layout, cfg: ctx.cfg, log, port: flags.port ? Number(flags.port) : ctx.cfg.review.port })
    await d.done
  } catch (e) {
    if (/lock held/.test(String(e?.message))) { console.error(`Refusing to start: ${e.message}`); process.exit(3) }
    throw e
  }
}

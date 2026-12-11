#!/usr/bin/env node
import { parseArgs, setup } from '../src/cli/common.mjs'

const USAGE = `rbl <command>
  source list                          configured cameras and whether a password is set
  source set-password <id>             type the camera password (not shown); saved to secrets/rtsp-<id>
  source test <id> [--seconds N]       record 30 s (nothing stored) and print codec, rate, level, continuity
  status                               sources, lock, last run, coverage, file counts
  daemon                               capture from every source (holds the lock; serves the review page on 127.0.0.1:8765)
  review [--port N]                    serve only the review page (no capture; the daemon serves it too)
  review --hash-password               make a scrypt hash for review.password_hash (needed to bind off loopback)
  prune [--dry-run]                    pin/unpin audio and delete expired buffer chunks (rows are kept)
  autoreview [--dry-run]               apply the rule reviewer to pending episodes now (needs auto_review.enabled)
  manifest --from D --to D [--out dir] list every confirmed episode of the period with file hashes (evidence manifest)
  verify <manifest.json> [--root dir]  re-hash the files in a manifest; report any mismatch or missing file
  report --from D --to D [--out dir]   printable HTML (and PDF if Chrome is found), episodes CSV and manifest for the period
         (--days N instead of --from: the last N days; --publish: also upload the listening page, see README)
  share --from D --to D [--out dir]    a small password-gated web page with one audio clip per counted episode (see README)
  voices list|run|name|merge|split     the assisted grouping of barks by dog (see README)`

const { pos, flags } = parseArgs(process.argv.slice(2))
const cmd = pos[0]
if (!cmd || flags.help) { console.log(USAGE); process.exit(cmd ? 0 : 1) }
const ctx = setup()
const arg = { pos: pos.slice(1), flags }
ctx.flags = flags
const table = {
  source: async () => (await import('../src/cli/source.mjs')).source(ctx, arg),
  status: async () => (await import('../src/cli/misc.mjs')).status(ctx, arg),
  daemon: async () => (await import('../src/cli/misc.mjs')).daemon(ctx, arg),
  review: async () => (await import('../src/cli/review.mjs')).review(ctx, arg),
  prune: async () => (await import('../src/cli/review.mjs')).prune(ctx, arg),
  autoreview: async () => (await import('../src/cli/review.mjs')).autoreview(ctx, arg),
  manifest: async () => (await import('../src/cli/evidence.mjs')).manifest(ctx, arg),
  verify: async () => (await import('../src/cli/evidence.mjs')).verify(ctx, arg),
  report: async () => (await import('../src/cli/report.mjs')).report(ctx, arg),
  share: async () => (await import('../src/cli/report.mjs')).share(ctx, arg),
  voices: async () => (await import('../src/cli/voices.mjs')).voices(ctx, arg),
}
if (!table[cmd]) { console.error(`unknown command: ${cmd}\n${USAGE}`); process.exit(1) }
try { await table[cmd](); process.exit(process.exitCode ?? 0) } catch (e) { console.error(`error: ${String(e?.message ?? e).slice(0, 500)}`); process.exit(1) }

// rbl manifest / rbl verify: the evidence package. (rbl report builds the same manifest for its period.)
import path from 'node:path'
import fs from 'node:fs'
import { openDatabase } from './common.mjs'
import { buildManifest, writeManifest, verifyManifest } from '../evidence/manifest.mjs'
import { periodFromArgs, defaultOutDir } from '../report/period.mjs'

export async function manifest(ctx, { flags }) {
  const period = periodFromArgs(flags, ctx.cfg.timezone)
  const db = openDatabase(ctx.layout)
  const m = await buildManifest({ db, layout: ctx.layout, cfg: ctx.cfg, period })
  const dir = flags.out ? path.resolve(String(flags.out)) : defaultOutDir(ctx.layout, period, 'manifest')
  const file = writeManifest(m, dir)
  console.log(`Manifest: ${file}`)
  console.log(`${m.counts.episodes} confirmed episode(s), ${m.counts.files} file(s), ${(m.counts.bytes / 1048576).toFixed(1)} MB. Manifest SHA-256: ${m.manifest_sha256}`)
  if (m.counts.problems_at_build) console.log(`WARNING: ${m.counts.problems_at_build} file(s) were missing or did not match their recorded hash when the manifest was written (see integrity_at_build).`)
}

export async function verify(ctx, { pos, flags }) {
  const file = pos[0]
  if (!file) throw new Error('usage: rbl verify <manifest.json> [--root <media folder>]')
  const root = flags.root ? path.resolve(String(flags.root)) : ctx.layout.mediaRoot
  if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`)
  const r = await verifyManifest(file, { root })
  console.log(`Manifest ${r.manifestOk ? 'hash matches' : 'HASH DOES NOT MATCH'} (${r.expected})`)
  console.log(`Checked ${r.checked} of ${r.files} file(s) for ${r.episodes} episode(s) under ${root}`)
  for (const p of r.problems) console.log(`PROBLEM ${p.problem}: ${p.path}${p.episode ? ` (episode ${p.episode})` : ''}`)
  if (r.ok) console.log('OK: every file matches the manifest.')
  else { console.log(`FAILED: ${r.problems.length} problem(s).`); process.exitCode = 1 }
}

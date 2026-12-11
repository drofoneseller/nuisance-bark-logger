// rbl review: serve only the review page (no capture). rbl prune: pin/unpin/delete per DESIGN 10.
import readline from 'node:readline'
import { openDatabase, fmtMs } from './common.mjs'
import { startUi, hashPassword } from '../ui/server.mjs'
import { applyPrune } from '../daemon/pruner.mjs'
import { applyAutoReview, ruleFor, ruleTrackRecord } from '../daemon/autoreview.mjs'

export async function review(ctx, { flags }) {
  if (flags['hash-password']) {
    if (!process.stdin.isTTY) { console.error('Run this in a terminal.'); process.exit(1) }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const pw = await new Promise((r) => rl.question('New review password: ', (a) => { rl.close(); r(a) }))
    if (pw.length < 12) { console.error('Use at least 12 characters.'); process.exit(1) }
    console.log('\nPut this in config.json as "review": { "password_hash": "<value>" }:\n' + hashPassword(pw))
    return
  }
  const db = openDatabase(ctx.layout)
  const ui = await startUi({ db, layout: ctx.layout, cfg: ctx.cfg, port: flags.port ? Number(flags.port) : ctx.cfg.review.port, getStatus: () => ({}) })
  console.log(`Review page: http://${ui.bind === '::1' ? '[::1]' : ui.bind}:${ui.port}/   (Ctrl-C to stop)`)
  await new Promise(() => {})
}

export async function autoreview(ctx, { flags }) {
  const db = openDatabase(ctx.layout)
  const rule = ruleFor(ctx.cfg)
  const dry = Boolean(flags['dry-run']) || !rule.enabled
  const r = applyAutoReview(db, ctx.cfg, { dryRun: dry, force: true })
  const t = ruleTrackRecord(db, rule)
  console.log(`Rule: reject at or under ${rule.rejectMaxS} s of detected barking, accept over ${rule.confirmMinS} s${rule.minBarks ? ` with at least ${rule.minBarks} separate barks` : ''}.`)
  console.log(`Against your own decisions: over the limit you confirmed ${t.above.confirm} and rejected ${t.above.reject}; at or under the lower limit you rejected ${t.below.reject} and confirmed ${t.below.confirm}; in between ${t.between.confirm} confirmed, ${t.between.reject} rejected.`)
  console.log(`${dry ? 'Would accept' : 'Accepted'} ${r.confirmed.length}, ${dry ? 'would reject' : 'rejected'} ${r.rejected.length}, ${r.left} left for you${r.skipped.length ? `, ${r.skipped.length} skipped (no audio excerpt yet)` : ''}.`)
  if (!rule.enabled) console.log('Nothing was changed: the rule reviewer is off. Turn it on with "auto_review": { "enabled": true } in config.json.')
}

export async function prune(ctx, { flags }) {
  const db = openDatabase(ctx.layout)
  const r = applyPrune(db, ctx.layout, ctx.cfg, { dryRun: Boolean(flags['dry-run']) })
  const verb = r.applied ? 'Changed' : 'Would change'
  for (const c of r.retentionChanges) console.log(`${verb} retention ${c.from} -> ${c.to}: ${c.path}`)
  for (const id of r.expire ?? []) console.log(`${r.applied ? 'Expired' : 'Would expire'} unreviewed episode ${id}`)
  for (const d of r.deletes) console.log(`${r.applied ? 'Deleted' : 'Would delete'} (${d.reason}): ${d.path}`)
  console.log(`${r.retentionChanges.length} retention change(s), ${r.deletes.length} file(s) ${r.applied ? 'deleted' : 'to delete'}${r.applied ? '' : ' (dry run; nothing changed)'}.`)
}

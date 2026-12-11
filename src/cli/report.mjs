// rbl report --from YYYY-MM-DD --to YYYY-MM-DD | --days N [--out dir] [--no-pdf] [--thumbs N] [--publish]
import fs from 'node:fs'
import path from 'node:path'
import { openDatabase } from './common.mjs'
import { periodFromArgs, defaultOutDir } from '../report/period.mjs'
import { buildManifest, writeManifest } from '../evidence/manifest.mjs'
import { gatherReport } from '../report/data.mjs'
import { renderHtml } from '../report/html.mjs'
import { episodesCsv } from '../report/csv.mjs'
import { findChrome, htmlToPdf } from '../report/pdf.mjs'

// Builds the report files. Returns { dir, html, pdf|null, pdfReason, csv, manifestFile, model }.
export async function buildReport({ db, layout, cfg, flags = {}, now = Date.now(), log = () => {} }) {
  const period = periodFromArgs(flags, cfg.timezone, now)
  const dir = flags.out ? path.resolve(String(flags.out)) : defaultOutDir(layout, period, 'report', now)
  fs.mkdirSync(dir, { recursive: true })
  const manifest = await buildManifest({ db, layout, cfg, period, now })
  const manifestFile = writeManifest(manifest, dir)
  const thumbs = flags.thumbs != null ? Math.max(0, Math.min(40, Number(flags.thumbs) || 0)) : 8
  const model = gatherReport({ db, cfg, layout, period, now, thumbs, manifest })
  const html = path.join(dir, 'report.html')
  fs.writeFileSync(html, renderHtml(model))
  const csv = path.join(dir, 'episodes.csv')
  fs.writeFileSync(csv, episodesCsv(model))
  let pdf = null, pdfReason = null
  if (flags.pdf === false || flags['no-pdf']) pdfReason = 'skipped (--no-pdf)'
  else {
    const chrome = findChrome()
    if (!chrome) pdfReason = 'no Chrome, Chromium or Edge found (set RBL_CHROME to its path to use one)'
    else { const r = await htmlToPdf(chrome, html, path.join(dir, 'report.pdf')); if (r.ok) pdf = r.pdf; else pdfReason = r.reason }
  }
  try {
    db.prepare('INSERT INTO reports (generated_ms, from_day, to_day, params_json, folder, sha256sums_file_id) VALUES (?, ?, ?, ?, ?, NULL)')
      .run(now, period.fromDay, period.toDay, JSON.stringify({ thumbs, manifest_sha256: manifest.manifest_sha256, episodes: model.summary.episodes }), dir)
  } catch {}
  return { dir, html, pdf, pdfReason, csv, manifestFile, model, manifest }
}

export async function report(ctx, { flags }) {
  const db = openDatabase(ctx.layout)
  const r = await buildReport({ db, layout: ctx.layout, cfg: ctx.cfg, flags })
  const s = r.model.summary
  console.log(`Report for ${r.model.period.fromDay} to ${r.model.period.toDay}: ${s.episodes} confirmed episode(s)${r.model.counts.pending ? `, ${r.model.counts.pending} still awaiting review (not counted)` : ''}.`)
  console.log(`HTML: ${r.html}`)
  if (r.pdf) console.log(`PDF:  ${r.pdf}`)
  else console.log(`No PDF (${r.pdfReason}). To print: open the HTML file in a browser and choose Print (paper size Letter; "Save as PDF" works too).`)
  console.log(`CSV:  ${r.csv}`)
  console.log(`Manifest: ${r.manifestFile}  (SHA-256 ${r.manifest.manifest_sha256})`)
  if (r.manifest.counts.problems_at_build) console.log(`WARNING: ${r.manifest.counts.problems_at_build} evidence file(s) are missing or changed. Run: rbl verify ${r.manifestFile}`)
  if (r.model.counts.pending) console.log(`Note: ${r.model.counts.pending} episode(s) in this period are not reviewed yet; review them on the review page first if you want them counted.`)
  if (flags.publish) await publishNow(ctx, db, r.model.period.toDay)
}

// Build the listening page for the days up to toDay and upload it; say plainly whether the password gate held.
async function publishNow(ctx, db, toDay) {
  const { buildAndPublish } = await import('../share/page.mjs')
  const { built, pub } = await buildAndPublish({ db, layout: ctx.layout, cfg: ctx.cfg, toDay })
  console.log(`Listening page for ${built.period.fromDay} to ${built.period.toDay}: ${built.clips} clip(s), ${(built.bytes / 1048576).toFixed(1)} MB, uploaded.`)
  if (pub.output) console.log(pub.output)
  if (pub.gate === 'closed') console.log(`Checked: ${pub.url} refuses a visitor without the password.`)
  else if (pub.gate === 'not_checked') console.log('NOT CHECKED: set share.url in config.json so the password gate is tested after each upload. Test it yourself before giving anyone the address.')
  else { console.log(`WARNING: THE PAGE IS OPEN WITHOUT A PASSWORD (${pub.checked.map((c) => c.status).join(', ')}). Remove the deployment now and do not share the address.`); process.exitCode = 2 }
}

// rbl share --from YYYY-MM-DD --to YYYY-MM-DD | --days N [--out dir] [--pad-s 5] [--kbps 24]
// rbl share --publish [--to YYYY-MM-DD]: build the share.days days up to --to (or today) and upload them
export async function share(ctx, { flags }) {
  const { buildSharePage } = await import('../share/page.mjs')
  const db = openDatabase(ctx.layout)
  if (flags.publish) return publishNow(ctx, db, typeof flags.to === 'string' ? flags.to : null)
  const r = await buildSharePage({ db, layout: ctx.layout, cfg: ctx.cfg, flags })
  console.log(`Page for ${r.period.fromDay} to ${r.period.toDay}: ${r.clips} clip(s) for ${r.episodes} counted episode(s), ${(r.bytes / 1048576).toFixed(1)} MB of audio.`)
  if (r.missing.length) console.log(`No recording on file for episode(s) ${r.missing.join(', ')}; the page says so.`)
  console.log(`Folder: ${r.dir}`)
  console.log('Nothing was uploaded. To publish it behind a password, see "Sharing recordings" in the README.')
}

// The printable report: one self-contained HTML file (inline CSS and SVG, images as data URIs, no scripts, no external assets).
import { esc, heatmapSvg, heatLegendHtml, hourChartSvg } from './charts.mjs'
import { longDate, shortWeekday, hhmm, fmtDur, fmtMin, fmtHours, tzAbbrev, localDay } from './time.mjs'
import { reasonText } from './data.mjs'

const n0 = (n) => Number(n).toLocaleString('en-US')
const cssStr = (s) => String(s).replace(/[\\"]/g, '\\$&').replace(/[\r\n]+/g, ' ')

const CSS = `
:root { --ink: #111; --muted: #4d4d4d; --rule: #b9b9b9; --faint: #e4e4e4; --accent: #1d4e89; --accent-ink: #123a6b; }
* { box-sizing: border-box; }
html { background: #e7e7e7; }
body { margin: 0; color: var(--ink); background: #fff; font: 10.5pt/1.45 -apple-system, "Segoe UI", "Helvetica Neue", Helvetica, Arial, sans-serif; font-variant-numeric: tabular-nums; }
.sheet { max-width: 8.5in; margin: 22px auto; padding: 0.7in 0.75in; background: #fff; box-shadow: 0 1px 6px rgba(0,0,0,.25); }
section.page { padding-bottom: 0.3in; }
section.page + section.page { border-top: 1px dashed var(--rule); padding-top: 0.35in; margin-top: 0.1in; }
h1 { font-size: 24pt; line-height: 1.15; margin: 0 0 2pt; letter-spacing: -0.01em; }
h2 { font-size: 14pt; margin: 0 0 8pt; padding-bottom: 3pt; border-bottom: 2px solid var(--accent); color: var(--accent-ink); }
h3 { font-size: 11pt; margin: 14pt 0 4pt; }
p { margin: 0 0 7pt; }
.sub { font-size: 12pt; color: var(--muted); margin: 0 0 10pt; }
.meta { font-size: 9pt; color: var(--muted); margin: 0 0 12pt; }
.meta span + span::before { content: "  \\00B7  "; }
.lead { font-size: 11.5pt; border-left: 4px solid var(--accent); padding: 4pt 0 4pt 10pt; margin: 8pt 0 12pt; }
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8pt; margin: 8pt 0 12pt; }
.stat { border: 1px solid var(--rule); padding: 7pt 9pt; break-inside: avoid; }
.stat .k { font-size: 8.5pt; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
.stat .v { font-size: 20pt; font-weight: 650; line-height: 1.15; color: var(--accent-ink); }
.stat .d { font-size: 8.5pt; color: var(--muted); }
.box { border: 1px solid var(--rule); padding: 7pt 10pt; margin: 0 0 9pt; break-inside: avoid; }
.box h3 { margin-top: 0; }
.note { font-size: 9pt; color: var(--muted); }
table { width: 100%; border-collapse: collapse; font-size: 9pt; }
th, td { padding: 3pt 5pt; border-bottom: 1px solid var(--faint); text-align: left; vertical-align: top; }
th { font-weight: 650; border-bottom: 1.5px solid var(--ink); background: #f3f3f3; font-size: 8.5pt; }
td.n, th.n { text-align: right; white-space: nowrap; }
td.d { white-space: nowrap; }
td.dg { width: 2.4in; }
tfoot td { border-top: 1.5px solid var(--ink); border-bottom: none; font-weight: 650; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
tr.zero td { color: #666; }
tr.thumb td { padding: 0 5pt 6pt; border-bottom: 1px solid var(--rule); }
tr.thumb img { display: block; width: 100%; height: 0.5in; border: 1px solid var(--rule); }
tr.thumb .cap { font-size: 7.5pt; color: var(--muted); }
.chart { width: 100%; height: auto; display: block; }
.chart text { font-family: inherit; }
.chart .ax { font-size: 9px; fill: #333; } .chart .axb { font-weight: 700; fill: #000; }
.chart .grid { stroke: #cfcfcf; stroke-width: .6; }
.chart .night { fill: #ececec; }
.chart .bar { fill: var(--accent); }
.chart .vl { font-size: 8px; fill: #222; }
.chart .dn { font-size: 8px; fill: #333; } .chart .dv { font-size: 11px; font-weight: 700; fill: #111; }
.chart .on-dark { fill: #fff; }
.chart .cell { stroke: #9a9a9a; stroke-width: .6; }
.cell.b0 { fill: #fff; } .cell.b1 { fill: #dce6f2; } .cell.b2 { fill: #b3c9e3; } .cell.b3 { fill: #7ea3cf; } .cell.b4 { fill: #3f6ea6; } .cell.b5 { fill: #123a6b; }
.cell.future { fill: #fff; stroke-dasharray: 2 2; }
.cell.nodata { fill: url(#nodata); }
.nd-bg { fill: #f6f6f6; } .nd-line { stroke: #b0b0b0; stroke-width: 1.2; }
.part { fill: #000; }
.legend { list-style: none; display: flex; flex-wrap: wrap; gap: 4pt 14pt; margin: 6pt 0 0; padding: 0; font-size: 8.5pt; color: #222; }
.legend li { display: flex; align-items: center; gap: 5pt; }
.legend svg { overflow: visible; }
.legend .cell { stroke: #9a9a9a; stroke-width: .6; }
.dogs { display: grid; grid-template-columns: 1fr 1fr; gap: 10pt; margin-top: 8pt; }
.dog { border: 1px solid var(--rule); padding: 6pt 8pt; break-inside: avoid; }
.dog h4 { margin: 0 0 2pt; font-size: 10pt; }
.dog .d { font-size: 8.5pt; color: var(--muted); }
.hash { font: 10pt/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace; word-break: break-all; border: 1.5px solid var(--ink); padding: 8pt 10pt; margin: 6pt 0 10pt; }
code, .mono { font: 9pt ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
ol.method { padding-left: 1.15em; margin: 0; } ol.method li { margin: 0 0 7pt; }
.sig { margin-top: 22pt; font-size: 9pt; color: var(--muted); }
@media print {
  html { background: #fff; }
  .sheet { max-width: none; margin: 0; padding: 0; box-shadow: none; }
  section.page { break-after: page; padding-bottom: 0; border-top: none !important; margin-top: 0 !important; padding-top: 0 !important; }
  section.page:last-child { break-after: auto; }
  h2, h3 { break-after: avoid; }
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
}
`

function pageCss(model) {
  const left = `Barking report, ${model.period.fromDay} to ${model.period.toDay}`
  return `@page { size: Letter; margin: 0.7in 0.75in 0.85in;
  @bottom-left { content: "${cssStr(left)}"; font: 8pt -apple-system, "Helvetica Neue", Arial, sans-serif; color: #555; }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8pt -apple-system, "Helvetica Neue", Arial, sans-serif; color: #555; } }`
}

function statCard(k, v, d = '') { return `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${v}</div>${d ? `<div class="d">${d}</div>` : ''}</div>` }


const impactCount = (v) => v.barks_incomplete ? (v.barks ? 'at least ~' + n0(v.barks) : 'count unavailable') : '~' + n0(v.barks)
function impactTable(m) {
  if (!m.impact) return ''
  const labels={barking:'Barking',bark_free:'Bark-free',needs_review:'Needs review',incomplete:'Incomplete recording',in_progress:'In progress / not started'}
  const cell=p=>`${esc(labels[p.state])}${!p.complete && ['barking','needs_review'].includes(p.state) ? ' (incomplete)' : ''}<br>${esc(impactCount(p))}; ${p.clock_hours} affected hour${p.clock_hours===1?'':'s'}`
  return `<h3>Barks per day and bark-free periods</h3><p class="note">${esc(m.impact.note)} Audio does not establish whether the dogs were unattended. Bark counts refer to recorded estimates; gaps can make them too low.</p>
<table><thead><tr><th>Day</th><th>Recorded barks (est.)</th><th>Hours with barking interruptions</th><th>Morning<br>6am–noon</th><th>Afternoon<br>noon–6pm</th><th>Evening/night<br>6pm–6am</th></tr></thead><tbody>${m.impact.days.map(d=>`<tr><td>${esc(d.day)}</td><td>${esc(impactCount(d))}</td><td>${d.clock_hours}</td><td>${cell(d.periods.morning)}</td><td>${cell(d.periods.afternoon)}</td><td>${cell(d.periods.evening_night)}</td></tr>`).join('')}</tbody></table>`
}

function summaryPage(m) {
  const s = m.summary, c = m.coverage, tz = m.tz
  const period = m.period
  const range = period.fromDay === period.toDay ? longDate(period.fromDay, { weekday: true }) : `${longDate(period.fromDay)} to ${longDate(period.toDay)}`
  const gaps5 = c.gaps.filter((g) => g.ms >= 300_000)
  const gapTotal = gaps5.reduce((t, g) => t + g.ms, 0)
  const longestGap = gaps5.reduce((a, g) => (!a || g.ms > a.ms ? g : a), null)
  const covLine = c.pct == null ? 'No listening time is recorded for this period.' :
    `The microphone was listening for <b>${fmtHours(c.listeningMs)} of ${fmtHours(c.windowMs)} hours (${c.pct.toFixed(1)}%)</b> of the period.` +
    (gaps5.length ? ` It was not listening for ${fmtHours(gapTotal)} hours in ${gaps5.length} gap${gaps5.length === 1 ? '' : 's'} of 5 minutes or more; the longest was ${fmtDur(longestGap.ms)} starting ${esc(longDate(localDay(longestGap.start_ms, tz)))} at ${esc(hhmm(longestGap.start_ms, tz))} (${esc(reasonText(longestGap.reason))}).` : ' There were no gaps of 5 minutes or more.') +
    ' Barking that happened while the microphone was not listening could not be recorded, so the totals below can be too low but are not inflated by gaps.'
  const lead = s.episodes === 0
    ? `No barking episodes were confirmed in this period.`
    : `On <b>${s.daysWithBarking} of ${s.days} day${s.days === 1 ? '' : 's'}</b> the owner confirmed, by listening, <b>${s.episodes} episode${s.episodes === 1 ? '' : 's'}</b> of dog barking, adding up to about <b>${fmtDur(s.activeMs)}</b> of barking and an estimated <b>${n0(s.barks)} barks</b>. ` +
      (s.nightsWithBarking ? `Barking happened on <b>${s.nightsWithBarking} night${s.nightsWithBarking === 1 ? '' : 's'}</b> between ${esc(m.night.start)} and ${esc(m.night.end)}${s.nightsListened ? ` (of ${s.nightsListened} night${s.nightsListened === 1 ? '' : 's'} listened to)` : ''}.` : `No confirmed barking was recorded between ${esc(m.night.start)} and ${esc(m.night.end)}.`)
  const affectedDays=m.impact ? m.impact.days.filter(d=>d.clock_hours>0).length : s.daysWithBarking
  const impactLead=m.impact ? (m.impact.episodes ? `Barking was recorded in <b>${m.impact.episodes} episodes</b> across <b>${m.impact.clock_hours} distinct clock-hours on ${affectedDays} days</b>, with ${esc(impactCount(m.impact))} recorded barks.` : 'No barking episodes were confirmed in this period.') : lead
  const longest = s.longest, worst = s.worst
  const notCounted = [m.counts.pending ? `${m.counts.pending} awaiting review` : null, m.counts.unsure ? `${m.counts.unsure} marked unsure` : null, m.counts.rejected ? `${m.counts.rejected} rejected as not dog barking` : null].filter(Boolean)
  const meta = [m.meta.location && esc(m.meta.location), m.sources.length ? `Source: ${m.sources.map(esc).join(', ')}` : null, `Times: local time, ${esc(tz)} (${esc(tzAbbrev(period.fromMs, tz))}${tzAbbrev(period.toMs - 1, tz) !== tzAbbrev(period.fromMs, tz) ? '/' + esc(tzAbbrev(period.toMs - 1, tz)) : ''})`, `Prepared ${esc(longDate(localDay(m.generatedMs, tz)))}`, m.meta.prepared_by && `By ${esc(m.meta.prepared_by)}`].filter(Boolean)
  return `<section class="page" id="summary">
<h1>${esc(m.meta.title || 'Barking report')}</h1>
<p class="sub">${esc(range)} (${s.days} day${s.days === 1 ? '' : 's'})</p>
<p class="meta">${meta.map((x) => `<span>${x}</span>`).join('')}</p>
<p class="lead">${impactLead}</p>

<div class="stats">
${m.impact ? statCard('Hours with barking interruptions', String(m.impact.clock_hours), 'one per affected clock-hour; not continuous hours of barking') + ['morning','afternoon','evening_night'].map(key=>{const p=m.impact.periods[key];return statCard('Bark-free ' + ({morning:'mornings',afternoon:'afternoons',evening_night:'evenings/nights'})[key],String(p.bark_free),`${esc(p.hours)}; ${p.complete} fully recorded, completed periods`)}).join('') : ''}
${statCard('Estimated barks', m.impact ? impactCount(m.impact) : (s.episodes ? '~' + n0(s.barks) : '0'), 'an estimate, counted by program')}
</div>
<div class="box"><h3>How much of the time was the microphone listening?</h3><p>${covLine}${m.partial ? ` The period was still running when this report was made, so coverage is counted up to ${esc(longDate(localDay(m.effToMs, tz)))} ${esc(hhmm(m.effToMs, tz))}.` : ''}</p>
${c.firstRecordMs != null && c.firstRecordMs > period.fromMs ? `<p class="note">Listening records begin ${esc(longDate(localDay(c.firstRecordMs, tz)))}; time before that is counted as not listening.</p>` : ''}</div>
<div class="box"><h3>What is counted</h3><p>Only episodes the owner confirmed by listening to the recording are counted in every total in this report. ${notCounted.length ? `Not counted: ${notCounted.join(', ')}.` : 'No other episodes were found in the period.'} Bark counts and barking times are estimates made by a computer program; the method page explains how.${s.barksMissing ? ' Some episodes have no bark count and add nothing to the bark total.' : ''}</p></div>
</section>`
}

function chartsPage(m) {
  return `<section class="page" id="charts"><h2>Hours with barking interruptions by time of day</h2><p>An hour counts once when it contains confirmed barking, even if several episodes occur in that hour. It does not mean continuous barking throughout the hour. The chart groups those affected hours by time of day across the selected dates.</p>${hourChartSvg(m.impact?.hours_of_day ?? new Array(24).fill(0), {night:m.night, unit:'hours with barking interruptions'})}<p>Morning is 6am–noon, afternoon noon–6pm, and evening/night 6pm–6am the next day. A bark-free period must be complete, fully recorded and have no unresolved barking detections. Counts refer to recorded barks and are estimates.</p></section>`
}

function dayTable(m) {
  return `<section class="page" id="days"><h2>Day by day</h2>${impactTable(m)}</section>`
}

function dogsPage(m) {
  const d = m.dogs
  if (!d) return ''
  const un = d.unassigned
  const row = (r) => `<tr><td>${esc(r.name)}</td><td class="n">${r.episodes}</td><td class="n">${fmtMin(r.barkingMs)}</td><td class="n">~${n0(r.barks)}</td></tr>`
  const cards = [...d.rows, { name: 'Unassigned', hours: un.hours, barks: un.barks, un: true }].map((r) => `<div class="dog"><h4>${esc(r.name)}</h4><div class="d">${r.un ? 'barks not matched to a named dog' : 'estimated barks'} by hour of day (total ~${n0(r.barks)})</div>${hourChartSvg(r.hours, { night: m.night, unit: 'barks', width: 320, height: 90, small: true, labelValues: false })}</div>`).join('')
  return `<section class="page" id="dogs">
<h2>Barking by dog</h2>
<p>This section breaks the barking down by dog. The program sorted barks into groups by how they <em>sound</em> (pitch, tone, length), and the owner listened to examples of each group and gave it a name. This is an estimate based on sound similarity, not an identification of an individual animal. Barks that were too faint, too short, overlapping, or not clearly like any group are shown as <b>unassigned</b>.</p>
<table><thead><tr><th>Dog (named by the owner)</th><th class="n">Episodes heard in</th><th class="n">Barking time (min)</th><th class="n">Est. barks</th></tr></thead>
<tbody>${d.rows.map(row).join('')}<tr class="zero"><td>Unassigned (not matched to a named dog)</td><td class="n"></td><td class="n"></td><td class="n">~${n0(un.barks)}</td></tr></tbody></table>
<p class="note">“Episodes heard in” counts confirmed episodes with at least 2 barks of that dog; an episode can include more than one dog, so these rows do not add up to the episode total (${m.summary.episodes})${un.episodes ? `; ${un.episodes} episode${un.episodes === 1 ? ' has' : 's have'} no named dog` : ''}. A dog’s barking time adds up the stretches in which its barks followed each other less than 2 seconds apart. ${d.groupedPct != null ? `${d.groupedPct.toFixed(0)}% of all estimated barks were matched to a named dog.` : ''}</p>
<div class="dogs">${cards}</div>
</section>`
}

function logPage(m) {
  const tz = m.tz
  const showDogs = Boolean(m.dogs)
  const rows = m.episodes.map((e) => {
    const dog = showDogs ? `<td class="dg">${e.dogs.length ? e.dogs.map((x) => `${esc(x.name)} (${x.barks})`).join(', ') : e.has_bark_rows ? 'unassigned' : 'not analysed'}</td>` : ''
    const word = e.reviewer === 'rule' ? 'Accepted by rule' : 'Confirmed'
    const decided = e.decided_ms ? `${word} ${esc(localDay(e.decided_ms, tz))}` : word
    let r = `<tr><td class="d">${esc(localDay(e.start_ms, tz))}</td><td class="n">${esc(hhmm(e.start_ms, tz))}</td><td class="n">${esc(hhmm(e.end_ms, tz))}</td><td class="n">${fmtDur(e.duration_ms)}</td><td class="n">${e.barks_est == null ? '' : '~' + e.barks_est}</td><td class="n">${e.peak_score.toFixed(2)}</td>${dog}<td class="d">${decided}</td></tr>`
    if (e.thumb) r += `<tr class="thumb"><td colspan="${showDogs ? 8 : 7}"><img src="${e.thumb.dataUri}" alt="Spectrogram of the episode of ${esc(localDay(e.start_ms, tz))}"><div class="cap">Episode ${e.id}, spectrogram (see the note above).</div></td></tr>`
    return r
  }).join('')
  return `<section class="page" id="log">
<h2>Episode log</h2>
<p class="note">Every confirmed episode in time order, in local time. An episode is a run of barking with pauses of no more than ${m.merge_gap_s} s. “Est. barks” is an estimate. “Peak score” is the highest dog-bark score the program gave inside the episode (0 to 1). Spectrograms (pictures of the sound: time runs left to right from 1 minute before to 1 minute after the episode, pitch from 0 to 4 kHz bottom to top; the red marks above a picture show where barking was detected and the blue bar shows the episode) are shown for the ${m.episodes.filter((e) => e.thumb).length} longest episodes.</p>
${m.episodes.length ? `<table><thead><tr><th>Date</th><th class="n">Start</th><th class="n">End</th><th class="n">Duration</th><th class="n">Est. barks</th><th class="n">Peak score</th>${showDogs ? '<th>Dog (by sound)</th>' : ''}<th>Reviewer decision</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>No confirmed episodes in this period.</p>'}
</section>`
}

function methodPage(m) {
  const dogsNote = m.dogs ? `<li><b>Which dog.</b> Where the report names dogs, the program grouped barks by how they sound and the owner listened to examples of each group and named it. Grouping by sound is an estimate: overlapping barks, a dog far from the microphone, wind or the 8 kHz limit can put a bark in the wrong group or leave it unassigned. It does not identify an individual animal.</li>` : ''
  return `<section class="page" id="method">
<h2>How this report was made</h2>
<ol class="method">
<li><b>The microphone.</b> The recordings come from the microphone of a camera installed by the owner, read over the local network by a program running on the owner’s computer. The camera sends telephone-quality audio (8,000 samples per second), which keeps sounds below 4 kHz; dog barks are well inside that range. The audio is saved as numbered one-minute files and is not edited.</li>
<li><b>How barking is found.</b> A computer program (Google’s open-source YAMNet sound classifier) listens to the recording about twice a second and gives each moment a dog-bark score from 0 to 1. Moments scoring ${m.threshold} or more are flagged. Flags separated by no more than ${m.merge_gap_s} seconds are joined into one <i>episode</i>. The number of barks is counted separately by looking for loud peaks in the sound, at least a quarter of a second apart; it is an estimate and can be off by a few barks per episode.</li>
${reviewMethodNote(m)} Only confirmed episodes are counted here. Each decision is saved with its date and is never overwritten; a later change of mind is added as a new entry.</li>
<li><b>Listening coverage.</b> The program records, second by second, whether the camera’s audio was arriving. “Listening” means the camera’s audio was arriving, however quiet it was. A camera that was off, a lost connection or a computer that was asleep is not listening. Gaps are listed on the first page; barking during a gap was not recorded.</li>
<li><b>How times are kept.</b> Every time comes from the clock of the computer that ran the logger (not from the camera’s own clock) and is shown here in local time (${esc(m.tz)}). The clock was not independently checked for this report, so times are as accurate as that computer’s clock.</li>
<li><b>Barking time.</b> “Barking time” adds up the stretches the program marked as barking, so quiet pauses inside an episode are not counted. “Episode length” runs from the first to the last flagged moment and includes pauses.</li>
${dogsNote}
<li><b>What the fingerprints (hashes) are for.</b> When each recording file is saved, the program computes its SHA-256 fingerprint, a 64-character code that changes completely if even one bit of the file changes. The evidence manifest lists every confirmed episode with the fingerprint, size and time of each of its recordings (the one-minute audio files, a short excerpt and a spectrogram picture), and the manifest has a fingerprint of its own, printed on the last page. Anyone with the files can recompute the fingerprints and see that nothing has been altered since the manifest was written. The fingerprints show the files are unchanged; they do not by themselves prove when or where a sound was recorded.</li>
<li><b>What this report cannot show.</b> The microphone hears every dog within its range, so the recordings show barking that was audible at the microphone, not which property a dog belongs to. Totals are minimums: barking outside the listening coverage, and barking the program did not flag, is not included.</li>
</ol>
</section>`
}

function manifestPage(m) {
  const mf = m.manifest
  if (!mf) return `<section class="page" id="manifest"><h2>Evidence manifest</h2><p>No manifest was written for this report.</p></section>`
  return `<section class="page" id="manifest">
<h2>Evidence manifest</h2>
<p>Fingerprint (SHA-256) of the evidence manifest for this report:</p>
<div class="hash">${esc(mf.manifest_sha256)}</div>
<table><tbody>
<tr><td>Confirmed episodes listed</td><td class="n">${mf.counts.episodes}</td></tr>
<tr><td>Files listed (audio, excerpts, spectrograms)</td><td class="n">${mf.counts.files}</td></tr>
<tr><td>Total size</td><td class="n">${(mf.counts.bytes / 1048576).toFixed(1)} MB</td></tr>
<tr><td>Files missing or changed when the manifest was written</td><td class="n">${mf.counts.problems_at_build}</td></tr>
<tr><td>Manifest written (UTC)</td><td class="n">${esc(mf.generated_utc)}</td></tr>
<tr><td>Period</td><td class="n">${esc(mf.period.from_day)} to ${esc(mf.period.to_day)}</td></tr>
<tr><td>Source</td><td class="n">${mf.sources.map(esc).join(', ') || 'none'}</td></tr>
<tr><td>Software</td><td class="n">${esc(mf.software.name)} ${esc(mf.software.version ?? '')}${mf.software.git_commit ? ' (' + esc(mf.software.git_commit) + ')' : ''}</td></tr>
</tbody></table>
<p>The manifest is the file <code>manifest.json</code> delivered with this report, with a plain list of file fingerprints in <code>SHA256SUMS</code>. To check the recordings against it, run <code>rbl verify manifest.json</code> on the computer that holds them, or compare the list with any SHA-256 tool. The manifest’s own fingerprint is the SHA-256 of the manifest with its <code>manifest_sha256</code> line removed, written with sorted keys and no spaces.</p>
<p class="sig">Report generated ${esc(new Date(m.generatedMs).toISOString())} by nuisance-bark-logger. Counts and times in this report are estimates made by software and confirmed by the owner; they are not a legal finding.</p>
</section>`
}

export function renderHtml(m) {
  const title = `${m.meta.title || 'Barking report'}: ${m.period.fromDay} to ${m.period.toDay}`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${pageCss(m)}
${CSS}</style></head>
<body><main class="sheet">
${summaryPage(m)}
${chartsPage(m)}
${dayTable(m)}
${dogsPage(m)}
${logPage(m)}
${methodPage(m)}
${manifestPage(m)}
</main></body></html>
`
}

// The method note about review. It must say exactly who decided: the owner by ear, or the rule reviewer.
function reviewMethodNote(m) {
  const byEar = "For each proposed episode the owner played the recording and decided: <i>confirm</i> (it is dog barking), <i>reject</i> or <i>unsure</i>. How much of each recording to hear was the owner's judgement; the number of seconds played before each decision is recorded in the evidence manifest."
  if (!m.rule) return `<li><b>The owner checked every episode by ear.</b> The program only proposes. ${byEar}`
  const r = m.rule, t = r.track, heard = m.summary.episodes - r.confirmed
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`
  const all = r.rejectMaxS != null && r.confirmMinS != null && r.confirmMinS <= r.rejectMaxS
  const head = all ? 'A fixed rule decides which episodes count, and the owner checked a sample by ear.' : 'The owner checked episodes by ear, and a fixed rule decided the clear cases.'
  const nb = r.minBarks ? ` and at least ${r.minBarks} separate barks` : ''
  const ruleLine = all ? `The rule: an episode with more than ${r.confirmMinS} seconds of detected barking${nb} is counted, and any other is not.`
    : `The rule: an episode with more than ${r.confirmMinS} seconds of detected barking${nb} is accepted, one with ${r.rejectMaxS} seconds or less is rejected, and anything in between waits for the owner.`
  const shortNote = all && t.below.confirm ? ' Short episodes that were real barking are therefore left out unless the owner confirmed them, which makes the totals here lower, not higher.' : ''
  return `<li><b>${head}</b> The program only proposes. Of the ${pl(m.summary.episodes, 'episode')} counted here, the owner listened to and confirmed ${heard}; the other ${r.confirmed} ${r.confirmed === 1 ? 'was' : 'were'} accepted by a rule the owner set, without a listen. ${ruleLine} The rule was chosen from the owner's own decisions and is checked against them: of the ${pl(t.above.confirm + t.above.reject, 'episode')} over the upper limit that the owner judged by ear, the owner confirmed ${t.above.confirm} and rejected ${t.above.reject}; of the ${t.below.confirm + t.below.reject} at or under the lower limit, the owner rejected ${t.below.reject} and confirmed ${t.below.confirm}.${shortNote} The table of episodes says for each one whether it was confirmed by the owner or accepted by the rule, and the recording of every one is kept and listed in the manifest. For the episodes the owner reviewed, the owner played the recording and decided: <i>confirm</i> (it is dog barking), <i>reject</i> or <i>unsure</i>; the number of seconds played before each decision is recorded in the evidence manifest (zero for a rule decision).`
}

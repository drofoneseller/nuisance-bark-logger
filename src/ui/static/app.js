'use strict'
const $ = (s) => document.querySelector(s)
const state = { tab: 'history', episodes: [], current: null, detail: null, tz: 'UTC', csrf: null, played: [], last: null, ui: '1' }
const TABS = [['history', 'History'], ['pending', 'Pending'], ['low', 'Low confidence'], ['open', 'Open'], ['unsure', 'Unsure'], ['confirmed', 'Confirmed'], ['rejected', 'Rejected'], ['dogs', 'Dogs'], ['stats', 'Statistics'], ['coverage', 'Coverage']]

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v) }
  for (const k of kids) e.append(k)
  return e
}
async function api(path, opts = {}) {
  const headers = {}
  if (opts.body !== undefined) { headers['content-type'] = 'application/json'; if (state.csrf) headers['x-csrf-token'] = state.csrf }
  const r = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const j = await r.json().catch(() => ({}))
  if (r.status === 401) { showLogin(); throw new Error('login required') }
  if (!r.ok) throw new Error(j.error || r.statusText)
  return j
}
const fmtTime = (ms, approx) => (approx ? '~' : '') + new Date(ms).toLocaleTimeString('en-GB', { timeZone: state.tz, hour12: false })
const fmtDate = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: state.tz })
const fmtDur = (ms) => { const s = Math.round(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s` }

function showLogin() {
  const pw = el('input', { type: 'password', autocomplete: 'current-password' })
  const msg = el('p', { class: 'msg err' })
  const go = async () => {
    try { const j = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw.value }) }).then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); return r.json() }); state.csrf = j.csrf; init() } catch (e) { msg.textContent = e.message }
  }
  document.body.replaceChildren(el('div', { class: 'login' }, el('h1', {}, 'Bark log review'), el('p', {}, 'Password'), pw, el('p', {}, el('button', { class: 'act', onclick: go }, 'Sign in')), msg))
  pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') go() })
}

async function refreshStatus() {
  const s = await api('/api/status')
  state.tz = s.timezone || 'UTC'
  const parts = []
  parts.push(s.state ? `capture ${s.state}` : 'review only (daemon not running)')
  const d = s.devices?.[0]
  if (d?.coverage_last_hour?.coverage_pct != null) parts.push(`last hour ${d.coverage_last_hour.coverage_pct.toFixed(1)}% listening`)
  if (s.worker) parts.push(`classifier ${s.worker.state}${s.worker.lag_s ? `, ${Math.round(s.worker.lag_s / 60)} min behind` : ''}`)
  state.auto = s.auto ?? null
  if (!state.auto?.decides_all) parts.push(`${s.counts.pending + s.counts.low} to review`)
  $('#status').textContent = parts.join(' | ')
  return s.counts
}

function renderTabs(counts) {
  const nav = $('#tabs'); nav.replaceChildren()
  const all = Boolean(state.auto?.decides_all)   // the rule decides every episode: no review queue to show
  for (const [k, name] of TABS) {
    if (all && (k === 'pending' || k === 'low')) continue
    if (all && (k === 'unsure' || k === 'open') && !(counts && counts[k]) && state.tab !== k) continue
    const label = all && k === 'confirmed' ? 'Counted' : all && k === 'rejected' ? 'Not counted' : name
    const n = counts && counts[k] != null ? ` (${counts[k]})` : ''
    nav.append(el('button', { 'aria-pressed': String(state.tab === k), onclick: () => { state.tab = k; load() } }, label + n))
  }
}

async function load() {
  const counts = await refreshStatus()
  renderTabs(counts)
  const showCov = state.tab === 'coverage', showDogs = state.tab === 'dogs', showStats = state.tab === 'stats', showHist = state.tab === 'history'
  $('#list').hidden = $('#detail').hidden = showCov || showDogs || showStats || showHist
  $('#history').hidden = !showHist
  $('#stats').hidden = !showStats
  $('#coverage').hidden = !showCov
  $('#dogs').hidden = !showDogs
  if (showCov) return loadCoverage()
  if (showDogs) return loadDogs()
  if (showHist) return loadHistory()
  if (showStats) return loadStats()
  const j = await api('/api/episodes?status=' + state.tab)
  state.episodes = j.episodes
  const ul = $('#eplist'); ul.replaceChildren()
  if (!j.episodes.length) ul.append(el('li', { class: 'muted' }, 'Nothing here.'))
  for (const e of j.episodes) {
    const approx = Boolean(e.flags && e.flags.timing_approximate)
    const li = el('li', { tabindex: '0', onclick: () => open(e.id) },
      el('div', { class: 't' }, `${fmtDate(e.start_ms)} ${fmtTime(e.start_ms, approx)}`, el('span', { class: 'badge' }, fmtDur(e.duration_ms))),
      el('div', { class: 'muted' }, `peak ${e.peak_score.toFixed(2)}${e.barks_est != null ? `, ~${e.barks_est} barks` : ''}`))
    if (state.current === e.id) li.setAttribute('aria-current', 'true')
    ul.append(li)
  }
  if (j.episodes.length && !j.episodes.some((e) => e.id === state.current)) open(j.episodes[0].id)
  else if (!j.episodes.length) { state.current = null; $('#detail').replaceChildren(el('p', { class: 'muted' }, 'Select an episode.')) }
}

function addPlayed(a, b) { if (b > a) state.played.push([Math.round(a * 1000) / 1000, Math.round(b * 1000) / 1000]) }
function playedInEpisode() {
  const d = state.detail; if (!d?.excerpt) return 0
  const lo = (d.episode.start_ms - d.excerpt.window_start_ms) / 1000, hi = lo + d.episode.duration_ms / 1000
  const iv = state.played.map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0, cs = null, ce = null
  for (const [a, b] of iv) { if (ce === null || a > ce) { if (ce !== null) total += ce - cs; cs = a; ce = b } else ce = Math.max(ce, b) }
  return ce !== null ? total + ce - cs : total
}

async function open(id) {
  state.current = id; state.played = []; state.last = null
  document.querySelectorAll('#eplist li').forEach((li) => li.removeAttribute('aria-current'))
  const d = state.detail = await api('/api/episodes/' + id)
  const e = d.episode, approx = Boolean(e.flags && e.flags.timing_approximate)
  const box = $('#detail'); box.replaceChildren()
  box.append(el('h2', {}, `${fmtDate(e.start_ms)}  ${fmtTime(e.start_ms, approx)} to ${fmtTime(e.end_ms, approx)}`, el('span', { class: 'badge' }, e.status.replace('_', ' ')), e.flags.low_confidence ? el('span', { class: 'badge warn' }, 'low confidence') : ''))
  const rows = [
    ['Duration', `${fmtDur(e.duration_ms)} (active barking ${fmtDur(e.active_ms)})`],
    ['Estimated barks', e.barks_est != null ? `about ${e.barks_est} (an estimate)` : 'n/a'],
    ['Score', `peak ${e.peak_score.toFixed(2)}, mean ${e.mean_score.toFixed(2)}`],
    ['Listening coverage', `${e.coverage_pct.toFixed(1)}%${e.bridged_gap_ms ? `, ${fmtDur(e.bridged_gap_ms)} bridged gap` : ''}`],
    ['Night time', fmtDur(e.night_ms)],
    ['Times from', "camera audio, timed by this computer's clock"],
    ...(d.voices && d.voices.length ? [['Dogs heard', 'by sound similarity, an estimate: ' + d.voices.map((v) => `${v.voice_id == null ? 'unassigned' : (v.name || 'voice ' + v.voice_id)} (${v.barks})`).join(', ')]] : []),
  ]
  const flags = Object.entries(e.flags).filter(([k, v]) => v && !['low_confidence', 'timing_approximate'].includes(k)).map(([k, v]) => k === 'adjacent_to' ? `adjacent to episode ${v}` : k.replaceAll('_', ' '))
  if (flags.length) rows.push(['Notes', flags.join(', ')])
  if (e.timing_status) rows.push(['Timing check', `${e.timing_status} (lag ${e.timing_lag_ms} ms)`])
  box.append(el('dl', {}, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])))

  if (d.excerpt) {
    const audio = el('audio', { controls: '', preload: 'auto', src: `/api/episodes/${id}/audio` })
    const head = el('div', { class: 'head' })
    const img = el('img', { src: `/api/episodes/${id}/spectrogram.png`, alt: 'Spectrogram of the episode with detections marked' })
    const spec = el('div', { class: 'spec' }, img, head)
    const win = (d.excerpt.window_end_ms - d.excerpt.window_start_ms) / 1000
    spec.addEventListener('click', (ev) => { const r = spec.getBoundingClientRect(); audio.currentTime = ((ev.clientX - r.left) / r.width) * win; state.last = null })
    const dets = d.detections.map((x) => (x.start_ms - d.excerpt.window_start_ms) / 1000)
    const progress = el('span', { class: 'muted' })
    const upd = () => { progress.textContent = `Played ${playedInEpisode().toFixed(0)} s of this episode`; updateConfirm() }
    audio.addEventListener('timeupdate', () => {
      head.style.left = `${(audio.currentTime / win) * 100}%`
      if (!audio.paused && state.last != null && audio.currentTime - state.last >= 0 && audio.currentTime - state.last < 1.5) addPlayed(state.last, audio.currentTime)
      state.last = audio.currentTime; upd()
    })
    audio.addEventListener('seeking', () => { state.last = null })
    audio.addEventListener('pause', () => { state.last = null })
    audio.addEventListener('ended', () => { if (state.last != null) addPlayed(state.last, audio.duration); state.last = null; upd() })
    state.audio = audio; state.dets = dets
    box.append(audio, spec, el('div', { class: 'row' }, el('button', { class: 'act', onclick: nextDetection }, 'Next detection (N)'), progress))
    upd()
  } else box.append(el('p', { class: 'muted' }, e.status === 'open' ? 'The episode is still open; audio is prepared when it ends.' : 'No audio excerpt available for this episode.'))
  if (d.video && d.video.length) {
    // Video is an aid for seeing which dog it was; the audio above is what gets confirmed. One file per minute.
    const player = el('video', { controls: '', preload: 'none', playsinline: '', class: 'vid' })
    const pick = (v) => { player.src = `/api/video/${v.file_id}`; player.load() }
    const btns = d.video.map((v) => el('button', { class: 'act', onclick: () => { pick(v); player.play().catch(() => {}) } }, fmtTime(v.start_ms)))
    const first = d.video.find((v) => v.end_ms > e.start_ms) ?? d.video[0]
    pick(first)
    box.append(el('p', { class: 'muted' }, 'Video, one file per minute (kept up to 30 days):'), el('div', { class: 'row' }, ...btns), player)
  }

  if (e.status !== 'open') {
    const note = el('textarea', { placeholder: 'Note (optional)' })
    const msg = el('p', { class: 'msg' })
    const send = async (decision) => {
      try { const r = await api(`/api/episodes/${id}/review`, { method: 'POST', body: { decision, note: note.value || null, played: state.played } }); msg.className = 'msg'; msg.textContent = `Saved: ${r.status}`; await load() } catch (er) { msg.className = 'msg err'; msg.textContent = er.message }
    }
    state.send = send
    const confirmBtn = el('button', { class: 'act confirm', id: 'btn-confirm', onclick: () => send('confirm') }, 'Confirm (C)')
    box.append(note, el('div', { class: 'row' }, confirmBtn, el('button', { class: 'act reject', onclick: () => send('reject') }, 'Reject (R)'), el('button', { class: 'act', onclick: () => send('unsure') }, 'Unsure (U)')), msg)
    updateConfirm()
  } else state.send = null
  if (d.reviews.length) box.append(el('p', { class: 'muted' }, 'History: ' + d.reviews.map((r) => `${r.decision}${r.reviewer === 'rule' ? ' (by rule)' : ''} ${fmtDate(r.decided_ms)} ${fmtTime(r.decided_ms)}${r.note ? ` ("${r.note}")` : ''}`).join('; ')))
  document.querySelectorAll('#eplist li').forEach((li, i) => { if (state.episodes[i]?.id === id) li.setAttribute('aria-current', 'true') })
}

function updateConfirm() {
  const b = $('#btn-confirm'); if (!b || !state.detail) return
  b.disabled = !state.detail.excerpt
}
function nextDetection() {
  const a = state.audio; if (!a) return
  const t = state.dets.find((x) => x > a.currentTime + 0.5)
  a.currentTime = Math.max(0, (t ?? state.dets[0] ?? 0) - 1); state.last = null; a.play()
}
function step(delta) {
  const i = state.episodes.findIndex((e) => e.id === state.current)
  const n = state.episodes[i + delta]; if (n) open(n.id)
}

// ---- Dogs: the assisted grouping of barks by sound. The grouping is an estimate; the owner names, merges and splits. ----
async function loadDogs() {
  const j = await api('/api/voices')
  const box = $('#dogslist'); box.replaceChildren()
  box.append(el('p', { class: 'muted' }, `Barks are grouped by how they sound (pitch, tone, length). This is a help for you, not an identification: listen to the examples, give each group a name, merge groups that are one dog, and split off barks that do not belong. ${j.total_barks} barks counted, ${j.unassigned} not placed in any group.`))
  const run = el('button', { class: 'act', onclick: async () => { run.disabled = true; msg.textContent = 'Grouping...'; try { const r = await api('/api/voices/run', { method: 'POST', body: {} }); msg.textContent = `Done: ${r.new_voices} new group(s), ${r.matched} bark(s) added to existing groups.`; loadDogs() } catch (er) { msg.className = 'msg err'; msg.textContent = er.message; run.disabled = false } } }, 'Update grouping now')
  const msg = el('span', { class: 'msg' })
  box.append(el('div', { class: 'row' }, run, msg))
  if (!j.voices.length) box.append(el('p', { class: 'muted' }, 'No groups yet. Groups appear once enough barks have been heard (at least 8 similar ones).'))
  for (const v of j.voices) {
    const name = el('input', { type: 'text', maxlength: '80', value: v.name || '', placeholder: 'Name, for example big dog, deep bark' })
    const note = el('span', { class: 'msg' })
    const save = el('button', { class: 'act', onclick: async () => { try { await api(`/api/voices/${v.id}/name`, { method: 'POST', body: { name: name.value } }); note.className = 'msg'; note.textContent = 'Saved' } catch (er) { note.className = 'msg err'; note.textContent = er.message } } }, 'Save name')
    const s = v.summary || {}
    const facts = [`${v.n_barks} barks in ${v.n_episodes} episode${v.n_episodes === 1 ? '' : 's'}`, s.f0_hz ? `pitch about ${Math.round(s.f0_hz)} Hz` : null, s.dur_ms ? `bark about ${Math.round(s.dur_ms)} ms` : null, s.ibi_ms ? `about ${(s.ibi_ms / 1000).toFixed(2)} s between barks` : null].filter(Boolean).join(', ')
    const checks = []
    const exs = el('div', { class: 'examples' }, ...v.examples.map((x) => { const cb = el('input', { type: 'checkbox', 'aria-label': 'select for split' }); checks.push([cb, x.bark_id]); return el('label', { class: 'ex' }, cb, el('div', { class: 'muted' }, `${fmtDate(x.onset_ms)} ${fmtTime(x.onset_ms)}`), el('audio', { controls: '', preload: 'none', src: `/api/barks/${x.bark_id}/audio` })) }))
    const others = j.voices.filter((o) => o.id !== v.id)
    const sel = el('select', {}, ...others.map((o) => el('option', { value: String(o.id) }, `${o.name || 'voice ' + o.id}`)))
    const act = async (fn, okText) => { try { await fn(); note.className = 'msg'; note.textContent = okText; await loadDogs() } catch (er) { note.className = 'msg err'; note.textContent = er.message } }
    const merge = el('button', { class: 'act', ...(others.length ? {} : { disabled: '' }), onclick: () => confirm(`Merge ${v.name || 'voice ' + v.id} into the selected group? Its barks all move.`) && act(() => api(`/api/voices/${v.id}/merge`, { method: 'POST', body: { into: Number(sel.value) } }), 'Merged') }, 'Merge into')
    const split = el('button', { class: 'act', onclick: () => { const ids = checks.filter(([c]) => c.checked).map(([, id]) => id); if (!ids.length) { note.className = 'msg err'; note.textContent = 'Tick the example barks that do not belong first.'; return } act(() => api(`/api/voices/${v.id}/split`, { method: 'POST', body: { bark_ids: ids } }), 'Split off') } }, 'Split off ticked barks')
    const auto = el('button', { class: 'act', onclick: () => act(() => api(`/api/voices/${v.id}/split`, { method: 'POST', body: { auto: true } }), 'Split in two') }, 'Split in two automatically')
    box.append(el('div', { class: 'voice' }, el('h3', {}, v.name || `Voice ${v.id}`, el('span', { class: 'badge' }, `#${v.id}`)), el('div', { class: 'muted' }, facts), el('div', { class: 'row' }, name, save), exs,
      el('div', { class: 'row' }, split, auto, merge, sel), note))
  }
}

// ---- Statistics: the report's figures and charts, live. "Everything detected" counts episodes that are not reviewed yet. ----
const stat = { days: '30', mode: 'detected' }
const svgNode = (s) => document.importNode(new DOMParser().parseFromString(s, 'image/svg+xml').documentElement, true)
const fmtMin = (ms) => { const m = ms / 60000; return m >= 10 ? String(Math.round(m)) : m.toFixed(1) }
async function loadStats() {
  const box = $('#statsbox')
  const j = await api(`/api/stats?days=${stat.days}&mode=${stat.mode}`)
  const s = j.summary, impact = j.impact
  box.replaceChildren()
  const sel = el('select', { 'aria-label': 'Period', onchange: () => { stat.days = sel.value; loadStats() } }, ...[['1', 'Today'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months']].map(([v, t]) => el('option', { value: v, ...(v === stat.days ? { selected: '' } : {}) }, t)))
  const modeBtn = (k, t) => el('button', { class: 'act', 'aria-pressed': String(stat.mode === k), onclick: () => { stat.mode = k; loadStats() } }, t)
  box.append(el('div', { class: 'row' }, sel, modeBtn('detected', 'Everything detected'), modeBtn('confirmed', state.auto?.decides_all ? 'Counted only' : 'Confirmed only'), el('span', { class: 'muted' }, `${j.period.from_day} to ${j.period.to_day}`)))
  const waiting = j.counts.pending + j.counts.unsure
  box.append(el('p', { class: 'muted' }, j.mode === 'detected'
    ? `Counts every episode the logger detected, except the ${j.counts.rejected} you rejected. ${waiting} of them ${waiting === 1 ? 'is' : 'are'} not confirmed yet, so these figures are provisional; only confirmed episodes go in the report.`
    : state.auto?.decides_all ? `Counts the ${j.counts.confirmed} episodes accepted as barking, by you or by the rule (more than ${state.auto.count_over_s} s of detected barking${state.auto.min_barks ? `, at least ${state.auto.min_barks} separate barks` : ''}), as the report does.${j.counts.unsure ? ` ${j.counts.unsure} you marked unsure ${j.counts.unsure === 1 ? 'is' : 'are'} left out.` : ''}`
    : `Counts only the ${j.counts.confirmed} episode${j.counts.confirmed === 1 ? '' : 's'} you confirmed, as the report does. ${waiting} more ${waiting === 1 ? 'is' : 'are'} waiting for review.`))
  const card = (v, label, sub) => el('div', { class: 'card' }, el('b', {}, v), label, sub ? el('span', {}, el('br'), sub) : '')
  const barkCount = (v) => v.barks_incomplete ? (v.barks ? 'at least ~' + v.barks.toLocaleString('en-US') : 'count unavailable') : '~' + v.barks.toLocaleString('en-US')
  if (impact) {
    const quietCard = (key) => {
      const p = impact.periods[key]
      return card(String(p.bark_free), 'bark-free ' + ({morning:'mornings',afternoon:'afternoons',evening_night:'evenings/nights'})[key], `${p.hours}; ${p.complete} fully recorded, completed periods`)
    }
    box.append(el('div', {class:'cards'}, card(barkCount(impact), 'recorded barks (estimated)', 'see the daily and time-period breakdown below'),
      card(String(impact.clock_hours), 'Hours with barking interruptions', 'each affected hour counts once; not continuous barking for the full hour'),
      quietCard('morning'),quietCard('afternoon'),quietCard('evening_night')))
    box.append(el('p',{class:'muted'}, impact.note + ' Recording gaps can make bark counts too low.'))
  }
  box.append(el('p',{class:'muted'},`Recording coverage: ${s.listening_pct != null ? s.listening_pct.toFixed(1) + '%' : 'unavailable'}. Gaps are on the Coverage tab.`))
  const tbl = (head, rows) => el('table', { class: 'st' }, el('thead', {}, el('tr', {}, ...head.map((h) => el('th', {}, h)))), el('tbody', {}, ...rows))
  const tr = (cells, cls) => el('tr', cls ? { class: cls } : {}, ...cells.map((c) => el('td', {}, c)))
  if (impact) {
    const labels={barking:'Barking',bark_free:'Bark-free',needs_review:'Needs review',incomplete:'Incomplete recording',in_progress:'In progress / not started'}
    const periodCell=(p) => `${labels[p.state]}${!p.complete && ['barking','needs_review'].includes(p.state) ? ' (incomplete)' : ''} · ${barkCount(p)} · ${p.clock_hours} affected hour${p.clock_hours === 1 ? '' : 's'}`
    box.append(el('h3',{},'Barks per day and bark-free periods'),tbl(['Day','Recorded barks (est.)','Hours with barking interruptions','Morning · 6am–noon','Afternoon · noon–6pm','Evening/night · 6pm–6am'],
      [...impact.days].reverse().map(d=>tr([d.day,barkCount(d),String(d.clock_hours),periodCell(d.periods.morning),periodCell(d.periods.afternoon),periodCell(d.periods.evening_night)]))))
    box.append(el('p',{class:'muted'},'Evening/night is listed under the date it begins. An incomplete night at the edge of the selected date range is not bark-free. Counts that cannot be split reliably across a boundary are marked unavailable or at least.'))
  }

}

// ---- History: the landing view. One block per day: a 24-hour strip (dark before sunrise and after sunset, a mark for
// each barking episode), the day's totals, and a log of sunrise, every episode and sunset in time order. ----
const hist = { days: '14' }
const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: state.tz, hour12: false, hour: '2-digit', minute: '2-digit' })
const wxUnits = (u) => u === 'us'
  ? { t: (c) => `${Math.round(c * 9 / 5 + 32)}°F`, w: (k) => `${Math.round(k * 0.621371)} mph`, p: (mm) => `${(mm / 25.4).toFixed(2)} in` }
  : { t: (c) => `${Math.round(c)}°C`, w: (k) => `${Math.round(k)} km/h`, p: (mm) => `${mm.toFixed(1)} mm` }
const wxLine = (w, U) => [w.sky, w.high_c != null ? `high ${U.t(w.high_c)}, low ${U.t(w.low_c)}` : null, w.wind_max_kmh != null ? `wind to ${U.w(w.wind_max_kmh)}` : null, w.precip_mm >= 0.1 ? `${U.p(w.precip_mm)} of ${w.snow ? 'snow (as water)' : 'rain'}` : 'no rain or snow'].filter(Boolean).join(' · ')
const dayName = (day) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
async function showEpisode(e) {
  if (e.status === 'pending_review' && state.auto?.decides_all) return   // the rule decides it within a minute
  state.tab = e.status === 'confirmed' ? 'confirmed' : e.status === 'open' ? 'open' : e.status === 'unsure' ? 'unsure' : 'pending'
  state.current = e.id
  await load(); await open(e.id)
}
async function loadHistory() {
  const box = $('#historybox')
  const j = await api('/api/history?days=' + hist.days)
  box.replaceChildren()
  const sel = el('select', { 'aria-label': 'Period', onchange: () => { hist.days = sel.value; loadHistory() } }, ...[['7', 'Last 7 days'], ['14', 'Last 14 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']].map(([v, t]) => el('option', { value: v, ...(v === hist.days ? { selected: '' } : {}) }, t)))
  const tot = j.days.reduce((a, d) => ({ ms: a.ms + d.totals.active_ms, n: a.n + d.totals.episodes, wait: a.wait + d.totals.not_counted }), { ms: 0, n: 0, wait: 0 })
  box.append(el('div', { class: 'row' }, sel, el('span', { class: 'muted' }, `${j.from_day} to ${j.to_day}: ${fmtDur(tot.ms)} of barking in ${tot.n} episode${tot.n === 1 ? '' : 's'}${tot.wait ? `, plus ${tot.wait} ${state.auto?.decides_all ? 'not counted (unsure or just ended)' : 'not yet decided'}` : ''}`)))
  box.append(el('p', { class: 'muted' }, 'Counts barking you confirmed or the rule accepted. Each strip is one day from midnight to midnight; red marks are barking' + (j.has_location ? ', and the shaded ends are before sunrise and after sunset.' : '. Sunrise and sunset appear once a location is set in config.json ("location": { "lat": ..., "lon": ... }).')))
  const U = wxUnits(j.units)
  if (j.by_weather?.length) box.append(el('div', { class: 'day' }, el('h3', {}, 'Barking by kind of day'),
    el('table', { class: 'st log' }, el('thead', {}, el('tr', {}, ...['Daytime sky', 'Days', 'Barking per day', 'Episodes per day', 'Average high'].map((h) => el('th', {}, h)))),
      el('tbody', {}, ...j.by_weather.map((g) => el('tr', {}, el('td', {}, g.sky), el('td', {}, String(g.days)), el('td', {}, fmtDur(g.avg_active_ms)), el('td', {}, g.avg_episodes.toFixed(1)), el('td', {}, U.t(g.avg_high_c)))))),
    el('div', { class: 'muted' }, 'Whole days in the period shown with the logger listening at least 90% of the day. Weather is a model value for the area from open-meteo.com, not measured here.')))
  else if (!j.weather_on) box.append(el('p', { class: 'muted' }, 'Weather appears once a location is set and "weather": { "enabled": true } is in config.json.'))
  for (const d of j.days) {
    const span = d.end_ms - d.start_ms, pos = (ms) => `${Math.min(100, Math.max(0, (ms - d.start_ms) / span * 100))}%`, wid = (a, b) => `${Math.max((Math.min(b, d.end_ms) - Math.max(a, d.start_ms)) / span * 100, 0.15)}%`
    const strip = el('div', { class: 'daystrip', role: 'img', 'aria-label': `Barking on ${d.day}` })
    if (d.sunrise_ms != null && d.sunset_ms != null) {
      const a = el('i', { class: 'dark', title: `before sunrise (${hhmm(d.sunrise_ms)})` }); a.style.left = '0'; a.style.width = pos(d.sunrise_ms)
      const b = el('i', { class: 'dark', title: `after sunset (${hhmm(d.sunset_ms)})` }); b.style.left = pos(d.sunset_ms); b.style.right = '0'
      strip.append(a, b)
    }
    for (const e of d.episodes) { const m = el('b', { class: e.status === 'confirmed' ? 'bark' : 'bark wait', title: `${hhmm(e.start_ms)} to ${hhmm(e.end_ms)}, ${fmtDur(e.active_ms)} of barking`, onclick: () => showEpisode(e) }); m.style.left = pos(e.start_ms); m.style.width = wid(e.start_ms, e.end_ms); strip.append(m) }
    const ticks = el('div', { class: 'ticks' }, ...['00', '03', '06', '09', '12', '15', '18', '21', '24'].map((h, i) => { const s = el('span', {}, h); s.style.left = `${i * 12.5}%`; return s }))
    const t = d.totals
    const parts = [t.episodes ? `${fmtDur(t.active_ms)} of barking in ${t.episodes} episode${t.episodes === 1 ? '' : 's'}` : 'No barking recorded']
    if (t.episodes) { parts.push(`about ${t.barks.toLocaleString('en-US')} barks`); if (t.daylight_ms != null) parts.push(`${fmtDur(t.daylight_ms)} in daylight, ${fmtDur(t.dark_ms)} in the dark`); parts.push(`longest episode ${fmtDur(t.longest_ms)}`) }
    if (t.not_counted) parts.push(`${t.not_counted} ${state.auto?.decides_all ? 'not counted (unsure or just ended)' : 'not yet decided'}`)
    if (d.listening_pct != null && d.listening_pct < 99.5) parts.push(`listening ${d.listening_pct.toFixed(0)}% of the ${d.partial ? 'day so far' : 'day'}`)
    const lines = d.episodes.map((e) => ({ at: e.start_ms, row: el('tr', { class: e.status === 'confirmed' ? 'ep' : 'ep wait', tabindex: '0', onclick: () => showEpisode(e) },
      el('td', {}, `${e.continues ? 'from the day before, ' : ''}${hhmm(e.start_ms)} to ${hhmm(e.end_ms)}`), el('td', {}, 'Barking'), el('td', {}, `${fmtDur(e.active_ms)}${e.end_ms - e.start_ms > e.active_ms + 1500 ? ` over ${fmtDur(e.end_ms - e.start_ms)}` : ''}`), el('td', {}, e.barks_est != null ? `~${e.barks_est} barks` : ''),
      el('td', { class: 'muted' }, e.temp_c != null ? U.t(e.temp_c) : ''),
      el('td', { class: 'muted' }, e.status === 'confirmed' ? (e.by_rule ? 'accepted by rule' : 'confirmed') : e.status === 'open' ? 'still going' : e.status === 'unsure' ? 'unsure' : state.auto?.decides_all ? 'just ended' : 'not yet decided')) }))
    if (d.sunrise_ms != null) lines.push({ at: d.sunrise_ms, row: el('tr', { class: 'sun' }, el('td', {}, hhmm(d.sunrise_ms)), el('td', {}, 'Sunrise'), el('td', {}), el('td', {}), el('td', {}), el('td', {})) })
    if (d.sunset_ms != null) lines.push({ at: d.sunset_ms, row: el('tr', { class: 'sun' }, el('td', {}, hhmm(d.sunset_ms)), el('td', {}, 'Sunset'), el('td', {}), el('td', {}), el('td', {}), el('td', {})) })
    lines.sort((x, y) => x.at - y.at)
    const log = el('details', d === j.days[0] ? { open: '' } : {}, el('summary', {}, `Log (${d.episodes.length} episode${d.episodes.length === 1 ? '' : 's'})`), el('table', { class: 'st log' }, el('tbody', {}, ...lines.map((l) => l.row))))
    box.append(el('div', { class: 'day' }, el('h3', {}, dayName(d.day), d.partial ? el('span', { class: 'badge' }, 'today') : ''), el('div', { class: 'muted' }, parts.join(' · ')), d.weather ? el('div', { class: 'wx' }, wxLine(d.weather, U)) : '', strip, ticks, log))
  }
}

async function loadCoverage() {
  const inp = $('#covday')
  if (!inp.value) inp.value = fmtDate(Date.now())
  inp.onchange = loadCoverage
  const j = await api('/api/coverage?day=' + inp.value)
  const box = $('#covstrips'); box.replaceChildren()
  const total = j.to_ms - j.from_ms
  const byDev = {}
  for (const s of j.spans) (byDev[s.device_id] ||= []).push(s)
  if (!Object.keys(byDev).length) box.append(el('p', { class: 'muted' }, 'No coverage recorded for this day.'))
  for (const [dev, spans] of Object.entries(byDev)) {
    const strip = el('div', { class: 'strip', title: 'green: listening, light green: silent, red: not listening, blue: episodes' })
    for (const s of spans) { const i = el('i', { class: s.state, title: `${s.state}${s.reason ? ' (' + s.reason + ')' : ''} ${fmtTime(s.start_ms)}-${fmtTime(s.end_ms)}` }); i.style.left = `${(s.start_ms - j.from_ms) / total * 100}%`; i.style.width = `${Math.max((s.end_ms - s.start_ms) / total * 100, 0.1)}%`; strip.append(i) }
    for (const e of j.episodes) { const b = el('b', { title: `episode ${e.id}` }); b.style.left = `${Math.max(e.start_ms - j.from_ms, 0) / total * 100}%`; b.style.width = `${Math.max((e.end_ms - e.start_ms) / total * 100, 0.2)}%`; strip.append(b) }
    box.append(el('div', {}, `Camera ${dev}`), strip)
  }
  box.append(el('div', { class: 'muted' }, `${fmtTime(j.from_ms)} to ${fmtTime(j.to_ms)}`))
}

document.addEventListener('keydown', (ev) => {
  if (/^(TEXTAREA|INPUT)$/.test(ev.target.tagName) || ev.metaKey || ev.ctrlKey || ev.altKey) return
  const k = ev.key.toLowerCase()
  if (k === ' ' && state.audio) { ev.preventDefault(); state.audio.paused ? state.audio.play() : state.audio.pause() }
  else if (k === 'n') nextDetection()
  else if (k === 'j') step(1)
  else if (k === 'k') step(-1)
  else if (state.send && k === 'c') { if (!$('#btn-confirm').disabled) state.send('confirm') }
  else if (state.send && k === 'r') state.send('reject')
  else if (state.send && k === 'u') state.send('unsure')
})

async function init() {
  if (!document.querySelector('#tabs')) location.reload()
  try { const s = await fetch('/api/session').then((r) => r.ok ? r.json() : null); if (s?.csrf) state.csrf = s.csrf; await load(); setInterval(() => { if (!document.hidden) refreshStatus().then(renderTabs).catch(() => {}) }, 30000) } catch (e) { $('#status').textContent = e.message }
}
init()

// Charts as inline SVG, made by code. Fills come from CSS classes in html.mjs so print colours stay in one place.
import { dowOfDay, shortWeekday, monthShort } from './time.mjs'
import { addDays } from './period.mjs'

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// minutes of barking per day -> bucket 0..5
export const BUCKETS = [[0, 'none'], [1, '1 to 4 min'], [5, '5 to 14 min'], [15, '15 to 29 min'], [30, '30 to 59 min'], [60, '60 min or more']]
export function bucketOf(min) { if (min <= 0) return 0; if (min < 5) return 1; if (min < 15) return 2; if (min < 30) return 3; if (min < 60) return 4; return 5 }

const mondayOf = (day) => addDays(day, -dowOfDay(day))

export function heatmapSvg(days) {
  if (!days.length) return ''
  const first = mondayOf(days[0].day)
  const byDay = new Map(days.map((d) => [d.day, d]))
  const last = days.at(-1).day
  const weeks = []
  for (let w = first; w <= last; w = addDays(w, 7)) weeks.push(w)
  const CW = 58, CH = 34, G = 4, LW = 84, TOP = 26
  const W = LW + 7 * (CW + G), H = TOP + weeks.length * (CH + G) + 6
  const o = [`<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Calendar of barking minutes per day" xmlns="http://www.w3.org/2000/svg">`]
  o.push('<defs><pattern id="nodata" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" class="nd-bg"/><line x1="0" y1="0" x2="0" y2="6" class="nd-line"/></pattern></defs>')
  for (let i = 0; i < 7; i++) o.push(`<text x="${LW + i * (CW + G) + CW / 2}" y="16" class="ax" text-anchor="middle">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i]}</text>`)
  weeks.forEach((w, r) => {
    const y = TOP + r * (CH + G)
    // a month label goes on the row of the first day of each month (and on the first row)
    const firstOfMonth = [...Array(7)].map((_, i) => addDays(w, i)).find((d) => d.endsWith('-01') && byDay.has(d))
    const labelDay = r === 0 ? (days.find((d) => d.day >= w && d.day < addDays(w, 7))?.day ?? w) : firstOfMonth
    o.push(`<text x="${LW - 8}" y="${y + CH / 2 + 4}" class="ax" text-anchor="end">${labelDay ? `<tspan class="axb">${monthShort(labelDay)} ${labelDay.slice(0, 4)}</tspan>` : ''}</text>`)
    for (let i = 0; i < 7; i++) {
      const day = addDays(w, i), d = byDay.get(day)
      if (!d) continue
      const x = LW + i * (CW + G)
      const min = d.activeMs / 60_000
      const noData = !d.future && (d.listeningPct ?? 0) < 50
      const b = noData ? -1 : bucketOf(min)
      const cls = d.future ? 'cell future' : noData ? 'cell nodata' : `cell b${b}`
      o.push(`<g><title>${esc(day)}: ${d.future ? 'not yet' : noData ? 'listening less than half of the day, no reliable figure' : `${min < 10 ? min.toFixed(1) : Math.round(min)} min of barking, ${d.episodes} episode${d.episodes === 1 ? '' : 's'}`}</title>`)
      o.push(`<rect x="${x}" y="${y}" width="${CW}" height="${CH}" rx="2" class="${cls}"/>`)
      o.push(`<text x="${x + 4}" y="${y + 10}" class="dn${b >= 4 ? ' on-dark' : ''}">${+day.slice(8)}</text>`)
      if (!noData && !d.future && min > 0) o.push(`<text x="${x + CW / 2}" y="${y + CH - 8}" class="dv${b >= 3 ? ' on-dark' : ''}" text-anchor="middle">${min < 10 ? min.toFixed(1) : Math.round(min)}</text>`)
      if (noData) o.push(`<text x="${x + CW / 2}" y="${y + CH - 8}" class="dv" text-anchor="middle">no data</text>`)
      if (!noData && !d.future && (d.listeningPct ?? 100) < 90) o.push(`<path d="M${x + CW - 9} ${y + 2} h7 v7 z" class="part"/>`)
      o.push('</g>')
    }
  })
  o.push('</svg>')
  return o.join('')
}

export function heatLegendHtml() {
  return `<ul class="legend">${BUCKETS.map(([, label], i) => `<li><svg width="18" height="12" aria-hidden="true"><rect width="18" height="12" rx="2" class="cell b${i}"/></svg>${label}</li>`).join('')}
<li><svg width="18" height="12" aria-hidden="true"><rect width="18" height="12" rx="2" class="cell nodata"/></svg>listened less than half the day</li>
<li><svg width="12" height="12" aria-hidden="true"><path d="M0 0 h12 v12 z" class="part"/></svg>listened less than 90% of the day</li></ul>`
}

const fmtTick = (t) => String(+t.toFixed(2))
function niceMax(v) {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v)); const m = v / p
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p
}

// Hour-of-day bars. values: 24 numbers; night = { start: 'HH:MM', end: 'HH:MM' } shaded. unit: label for the axis.
export function hourChartSvg(values, { night, unit, width = 680, height = 230, labelValues = true, small = false } = {}) {
  const L = small ? 26 : 44, R = 8, T = small ? 6 : 16, B = small ? 18 : 30
  const w = width - L - R, h = height - T - B
  const max = niceMax(Math.max(...values, 0))
  const bw = w / 24
  const o = [`<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(unit)} by hour of day" xmlns="http://www.w3.org/2000/svg">`]
  const sh = +night.start.split(':')[0], eh = +night.end.split(':')[0]
  const nightHours = new Set()
  for (let hh = sh; hh !== eh; hh = (hh + 1) % 24) nightHours.add(hh)
  for (const hh of nightHours) o.push(`<rect x="${L + hh * bw}" y="${T}" width="${bw}" height="${h}" class="night"/>`)
  const ticks = small ? [0, max] : [0, max / 4, max / 2, (3 * max) / 4, max]
  for (const t of ticks) {
    const y = T + h - (t / max) * h
    o.push(`<line x1="${L}" x2="${L + w}" y1="${y}" y2="${y}" class="grid"/><text x="${L - 5}" y="${y + 3.5}" class="ax" text-anchor="end">${fmtTick(t)}</text>`)
  }
  values.forEach((v, i) => {
    const bh = (v / max) * h
    if (v > 0) o.push(`<rect x="${L + i * bw + bw * 0.14}" y="${T + h - bh}" width="${bw * 0.72}" height="${Math.max(bh, 0.8)}" class="bar"><title>${String(i).padStart(2, '0')}:00 to ${String((i + 1) % 24).padStart(2, '0')}:00: ${Number.isInteger(v) ? v : v.toFixed(1)} ${esc(unit)}</title></rect>`)
    if (labelValues && !small && v > 0) o.push(`<text x="${L + i * bw + bw / 2}" y="${T + h - bh - 3}" class="vl" text-anchor="middle">${v >= 10 ? Math.round(v) : v.toFixed(1)}</text>`)
  })
  for (let i = 0; i < 24; i += small ? 6 : 3) o.push(`<text x="${L + i * bw}" y="${T + h + (small ? 12 : 14)}" class="ax" text-anchor="middle">${String(i).padStart(2, '0')}</text>`)
  o.push(`<text x="${L + w}" y="${T + h + (small ? 12 : 14)}" class="ax" text-anchor="end">24</text>`)
  if (!small) o.push(`<text x="${L + w / 2}" y="${height - 4}" class="ax" text-anchor="middle">hour of day, local time (shaded: ${esc(night.start)} to ${esc(night.end)})</text>`)
  o.push('</svg>')
  return o.join('')
}

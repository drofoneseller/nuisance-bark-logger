// Local-time helpers for the report (everything is shown in the configured timezone).
import { addDays, dayStartMs } from './period.mjs'

const fmtCache = new Map()
function fmt(tz) {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }))
  return fmtCache.get(tz)
}
const DOW = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }

export function localParts(ms, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, dow: DOW[p.weekday], day: `${p.year}-${p.month}-${p.day}` }
}
export const localDay = (ms, tz) => localParts(ms, tz).day
export const hhmm = (ms, tz) => { const p = localParts(ms, tz); return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}` }
export const hhmmss = (ms, tz) => { const p = localParts(ms, tz); return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}:${String(p.s).padStart(2, '0')}` }
export const tzAbbrev = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(ms)).find((x) => x.type === 'timeZoneName')?.value ?? tz

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
export const dowOfDay = (day) => { const [y, m, d] = day.split('-').map(Number); return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7 }
export const longDate = (day, { weekday = false } = {}) => { const [y, m, d] = day.split('-').map(Number); return `${weekday ? WEEKDAYS[dowOfDay(day)] + ', ' : ''}${MONTHS[m - 1]} ${d}, ${y}` }
export const shortWeekday = (day) => WEEKDAYS[dowOfDay(day)].slice(0, 3)
export const monthShort = (day) => MONTHS[+day.slice(5, 7) - 1].slice(0, 3)

export function fmtDur(ms) {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`
}
export const fmtMin = (ms) => { const m = ms / 60_000; return m >= 10 ? String(Math.round(m)) : m.toFixed(1) }
export function fmtHours(ms) { const h = ms / 3_600_000; return h >= 100 ? String(Math.round(h)) : h.toFixed(1) }

// All local days of a period: [{ day, startMs, endMs }]
export function daysOf(period, tz) {
  const out = []
  for (let day = period.fromDay; day <= period.toDay; day = addDays(day, 1)) out.push({ day, startMs: dayStartMs(day, tz), endMs: dayStartMs(addDays(day, 1), tz) })
  return out
}

export function mergeIntervals(iv) {
  const s = iv.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]); const out = []
  for (const [a, b] of s) { if (out.length && a <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], b); else out.push([a, b]) }
  return out
}
export const overlapMs = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
export const sumLen = (iv) => iv.reduce((t, [a, b]) => t + (b - a), 0)

// Add the length of [a, b) to the local hour-of-day bins (24 numbers).
export function addToHours(bins, a, b, tz) {
  let cur = a
  while (cur < b) {
    const p = localParts(cur, tz)
    const next = Math.min(b, cur - ((p.mi * 60 + p.s) * 1000 + ((cur % 1000) + 1000) % 1000) + 3_600_000)
    bins[p.h] += next - cur
    cur = next
  }
}

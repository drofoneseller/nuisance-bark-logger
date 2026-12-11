// The period of a report or manifest: --from and --to are local dates (YYYY-MM-DD, both days included) in the configured timezone.
import path from 'node:path'
import { localToMs } from '../core/when.mjs'

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`
}
export const dayStartMs = (day, tz) => { const [y, m, d] = day.split('-').map(Number); return localToMs(y, m, d, 0, 0, 0, tz) }

// --days N (with or without --to) means the N local days ending on --to, or today when --to is not given.
export function periodFromArgs(flags, tz, now = Date.now()) {
  let fromDay = flags.from, toDay = flags.to
  if (flags.days != null && fromDay == null) {
    const n = Math.floor(Number(flags.days))
    if (!(n >= 1 && n <= 400)) throw new Error('--days must be a whole number from 1 to 400')
    if (toDay == null) toDay = new Date(now).toLocaleDateString('sv-SE', { timeZone: tz })
    if (typeof toDay === 'string' && DAY_RE.test(toDay)) fromDay = addDays(toDay, -(n - 1))
  }
  for (const [k, v] of [['--from', fromDay], ['--to', toDay]]) {
    if (typeof v !== 'string' || !DAY_RE.test(v)) throw new Error(`${k} <YYYY-MM-DD> is required (local date in ${tz})`)
    const [y, m, d] = v.split('-').map(Number)
    const chk = new Date(Date.UTC(y, m - 1, d))
    if (chk.getUTCMonth() !== m - 1 || chk.getUTCDate() !== d) throw new Error(`${k} ${v} is not a real date`)
  }
  if (toDay < fromDay) throw new Error('--to is before --from')
  const days = (Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000 + 1
  if (days > 400) throw new Error('a report covers at most 400 days')
  return { fromDay, toDay, fromMs: dayStartMs(fromDay, tz), toMs: dayStartMs(addDays(toDay, 1), tz), days }
}

export function defaultOutDir(layout, period, kind = 'report', now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const base = kind === 'manifest' ? layout.manifests : layout.reports
  return path.join(base, `${period.fromDay}_${period.toDay}_${stamp}`)
}

// Parse CLI time arguments: ISO with offset, "YYYY-MM-DD" (local midnight in the configured zone),
// "YYYY-MM-DDTHH:MM" (local), or relative ("24h", "2d", "90m", "now").
function zoneOffsetMs(tz, utcMs) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]))
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(utcMs / 1000) * 1000
}

export function localToMs(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s)
  let ms = guess - zoneOffsetMs(tz, guess)
  ms = guess - zoneOffsetMs(tz, ms)
  return ms
}

export function parseWhen(input, { tz = 'UTC', now = Date.now() } = {}) {
  const s = String(input).trim()
  if (s === 'now') return now
  let m = s.match(/^(\d+(?:\.\d+)?)([mhd])$/)
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]]
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/)
  if (m) return localToMs(+m[1], +m[2], +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0), tz)
  const t = Date.parse(s)
  if (!Number.isFinite(t)) throw new Error(`cannot parse time "${input}"`)
  return t
}

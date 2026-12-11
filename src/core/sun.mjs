// Sunrise and sunset for a calendar day at a place (the "sunrise equation", good to a minute or two away
// from the poles). lat north positive, lon east positive, in degrees. Returns epoch milliseconds, or nulls
// where the sun does not rise or set that day.
const RAD = Math.PI / 180

export function sunTimes(day, lat, lon) {
  const [y, m, d] = day.split('-').map(Number)
  const jdn = Math.floor(Date.UTC(y, m - 1, d, 12) / 86_400_000 + 2440587.5)
  const n = jdn - 2451545.0 + 0.0008
  const js = n - lon / 360
  const M = (((357.5291 + 0.98560028 * js) % 360) + 360) % 360
  const C = 1.9148 * Math.sin(M * RAD) + 0.02 * Math.sin(2 * M * RAD) + 0.0003 * Math.sin(3 * M * RAD)
  const L = (((M + C + 180 + 102.9372) % 360) + 360) % 360
  const transit = 2451545.0 + js + 0.0053 * Math.sin(M * RAD) - 0.0069 * Math.sin(2 * L * RAD)
  const sinDec = Math.sin(L * RAD) * Math.sin(23.4397 * RAD)
  const cosDec = Math.cos(Math.asin(sinDec))
  const cosW = (Math.sin(-0.833 * RAD) - Math.sin(lat * RAD) * sinDec) / (Math.cos(lat * RAD) * cosDec)
  const toMs = (j) => Math.round((j - 2440587.5) * 86_400_000)
  if (cosW < -1 || cosW > 1) return { sunrise_ms: null, sunset_ms: null, noon_ms: toMs(transit) }
  const w = Math.acos(cosW) / RAD
  return { sunrise_ms: toMs(transit - w / 360), sunset_ms: toMs(transit + w / 360), noon_ms: toMs(transit) }
}

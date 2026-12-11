// Wall-clock helpers. Times throughout the project are integer epoch milliseconds, UTC.
export const nowMs = () => Date.now()
export const wallUs = () => Math.round((performance.timeOrigin + performance.now()) * 1000)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const isoMs = (ms) => new Date(ms).toISOString()

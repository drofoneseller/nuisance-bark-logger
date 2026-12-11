// rbl source list | set-password <id> | test <id>
import { hasSecret, readSecret, writeSecret, secretPath } from '../core/secrets.mjs'
import { testSource } from '../sources/rtsp.mjs'
import { registerSecret } from '../core/log.mjs'

// Reads one line from the terminal without echo. Never from a pipe: the owner types it.
export function readHidden(prompt, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY) return reject(new Error('this needs an interactive terminal (the password is typed, not piped)'))
    output.write(prompt)
    let buf = ''
    input.setRawMode(true); input.resume(); input.setEncoding('utf8')
    const done = (fn, v) => { input.setRawMode(false); input.pause(); input.removeListener('data', onData); output.write('\n'); fn(v) }
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(resolve, buf)
        if (ch === '\u0003') return done(reject, new Error('cancelled'))
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1)
        else if (ch >= ' ') buf += ch
      }
    }
    input.on('data', onData)
  })
}

function entryFor(ctx, id) {
  const e = ctx.cfg.sources.find((s) => s.id === id)
  if (!e) { console.error(`No source "${id}" in config.json. Configured: ${ctx.cfg.sources.map((s) => s.id).join(', ') || 'none'}.`); process.exit(2) }
  return e
}

export async function source(ctx, { pos }) {
  const [sub, id] = pos
  if (sub === 'list') {
    if (!ctx.cfg.sources.length) { console.log('No sources configured.'); return }
    for (const e of ctx.cfg.sources) {
      const u = new URL(e.url)
      console.log(`${e.id}\t${e.kind}\t${e.enabled === false ? 'disabled' : 'enabled'}\t${e.label}\t${u.protocol}//${u.host}${u.pathname}\tuser ${e.username}\tpassword ${hasSecret(ctx.layout, e.id) ? 'set' : 'MISSING'}`)
    }
    return
  }
  if (sub === 'set-password') {
    if (!id) { console.error('usage: rbl source set-password <id>'); process.exit(2) }
    entryFor(ctx, id)
    const a = await readHidden(`Password for source "${id}" (not shown): `)
    if (!a) { console.error('Empty password; nothing written.'); process.exit(1) }
    const b = await readHidden('Again: ')
    if (a !== b) { console.error('The two entries differ; nothing written.'); process.exit(1) }
    writeSecret(ctx.layout, id, a)
    console.log(`Saved to ${secretPath(ctx.layout, id)} (mode 600). The value was not displayed.`)
    return
  }
  if (sub === 'test') {
    if (!id) { console.error('usage: rbl source test <id> [--seconds N]'); process.exit(2) }
    const entry = entryFor(ctx, id)
    let password
    try { password = readSecret(ctx.layout, id) } catch (e) { console.error(e.message); process.exit(1) }
    registerSecret(password, { minLen: 1 })
    const seconds = Number(ctx.flags?.seconds ?? 30)
    console.log(`Recording ${seconds} s from source "${id}" (audio only, nothing is stored)...`)
    const r = await testSource({ entry, password, seconds })
    if (!r.ok) {
      console.log(`No audio received (${r.error ?? r.reason}).`)
      for (const l of r.stderr_tail) console.log('  ffmpeg: ' + l)
      process.exit(1)
    }
    const f = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-inf')
    console.log(`Codec: ${r.codec}, ${r.layout}`)
    console.log(`Sample rate: ${r.sample_rate} Hz`)
    console.log(`Received: ${r.audio_s.toFixed(1)} s of audio in ${r.wall_s.toFixed(1)} s`)
    console.log(`Level: RMS ${f(r.rms_dbfs)} dBFS, peak ${f(r.peak_dbfs)} dBFS`)
    console.log(`Continuous: ${r.continuous ? 'yes' : 'NO'} (longest gap between audio packets ${r.max_gap_s.toFixed(2)} s)`)
    return
  }
  console.error('usage: rbl source list | set-password <id> | test <id> [--seconds N]'); process.exit(2)
}

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tmpHome } from './helpers/tmp.mjs'
import { acquireLock, lockHolder, LockHeldError } from '../src/core/lock.mjs'
import { writeSecret, readSecret, hasSecret, secretPath } from '../src/core/secrets.mjs'
import { makeLogger, scrub, registerSecret } from '../src/core/log.mjs'
import { parseConfig, DEFAULTS } from '../src/core/config.mjs'
import { resolveHome } from '../src/core/home.mjs'
import { parseWhen } from '../src/core/when.mjs'

test('RBL_HOME resolution', () => {
  assert.equal(resolveHome({ RBL_HOME: '/x/y' }), '/x/y')
  assert.match(resolveHome({}, () => false), /nuisance-bark-logger$/)
  assert.match(resolveHome({}, (p) => p.endsWith('nuisance-bark-logger')), /nuisance-bark-logger$/)
  assert.match(resolveHome({}, (p) => p.endsWith('ring-bark-logger')), /[/\\]ring-bark-logger$/)  // an installation from before the rename
})

test('config defaults and validation', () => {
  const c = parseConfig({ capture: { chunk_seconds: 30 } })
  assert.equal(c.capture.chunk_seconds, 30)
  assert.equal(c.capture.stall_s, DEFAULTS.capture.stall_s)
  assert.deepEqual(c.sources, [])
  assert.equal(c.classifier.threshold, 0.3)
  assert.throws(() => parseConfig({ classifier: { threshold: 2 } }))
})

test('parseWhen: local dates across DST, relative, ISO', () => {
  const tz = 'America/Denver'
  assert.equal(new Date(parseWhen('2026-01-15', { tz })).toISOString(), '2026-01-15T07:00:00.000Z')
  assert.equal(new Date(parseWhen('2026-07-15', { tz })).toISOString(), '2026-07-15T06:00:00.000Z')
  assert.equal(parseWhen('2h', { tz, now: 10_000_000 }), 10_000_000 - 7_200_000)
  assert.equal(parseWhen('2026-11-10T12:00:00Z'), Date.parse('2026-11-10T12:00:00Z'))
})

test('lock: a second holder is refused; a stale lock is taken over', () => {
  const t = tmpHome()
  try {
    const l1 = acquireLock(t.layout.lock, { label: 'a' })
    assert.throws(() => acquireLock(t.layout.lock, { label: 'b' }), LockHeldError)
    assert.equal(lockHolder(t.layout.lock).pid, process.pid)
    l1.release()
    assert.equal(lockHolder(t.layout.lock), null)
    fs.writeFileSync(t.layout.lock, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), started_ms: 1 }))
    assert.equal(lockHolder(t.layout.lock), null, 'dead pid on this host is stale')
    const l2 = acquireLock(t.layout.lock, { label: 'c' })
    assert.equal(l2.info.pid, process.pid)
    l2.release()
    fs.writeFileSync(t.layout.lock, JSON.stringify({ pid: 1, host: 'some-other-host', started_ms: 1 }))
    assert.throws(() => acquireLock(t.layout.lock), LockHeldError, 'another host is never taken over')
  } finally { t.cleanup() }
})

const FAKE_PW = 'p@ss/w:rd#1 &x'   // not a real password; every character that needs encoding in a URL

test('secret: temp file, fsync, rename, in that order; mode 0600; read back; no temp file left', () => {
  const t = tmpHome()
  try {
    const ops = []
    const spy = new Proxy(fs, { get(target, prop) {
      const v = target[prop]
      if (typeof v !== 'function') return v
      return (...a) => { if (['openSync', 'writeSync', 'fsyncSync', 'closeSync', 'renameSync'].includes(prop)) ops.push([prop, typeof a[0] === 'string' ? path.basename(a[0]) : 'fd']); return v.apply(target, a) }
    } })
    writeSecret(t.layout, 'front', FAKE_PW, spy)
    const names = ops.map((o) => o[0])
    assert.ok(names.indexOf('fsyncSync') < names.indexOf('renameSync'), 'file fsync before rename')
    assert.match(ops.find((o) => o[0] === 'openSync')[1], /rtsp-front\.tmp-/)
    const file = secretPath(t.layout, 'front')
    assert.equal(path.basename(file), 'rtsp-front')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(readSecret(t.layout, 'front'), FAKE_PW)
    assert.equal(hasSecret(t.layout, 'front'), true)
    assert.equal(fs.readdirSync(t.layout.secretsDir).length, 1)
  } finally { t.cleanup() }
})

test('secret: missing, empty, too-open and badly named files give clear errors that never contain the value', () => {
  const t = tmpHome()
  try {
    assert.throws(() => readSecret(t.layout, 'front'), /set-password front/)
    writeSecret(t.layout, 'front', FAKE_PW)
    fs.chmodSync(secretPath(t.layout, 'front'), 0o644)
    assert.throws(() => readSecret(t.layout, 'front'), (e) => /chmod 600/.test(e.message) && !e.message.includes(FAKE_PW))
    fs.writeFileSync(secretPath(t.layout, 'front'), '\n'); fs.chmodSync(secretPath(t.layout, 'front'), 0o600)
    assert.throws(() => readSecret(t.layout, 'front'), /empty/)
    assert.throws(() => secretPath(t.layout, '../x'), /invalid source id/)
  } finally { t.cleanup() }
})

test('config: sources are validated (kind, id, url without credentials, username)', () => {
  const ok = { id: 'front', kind: 'rtsp', label: 'Front', url: 'rtsp://192.0.2.10:554/live/0/MAIN', username: 'admin' }
  const c = parseConfig({ sources: [ok] })
  assert.equal(c.sources[0].enabled, true)
  assert.throws(() => parseConfig({ sources: [{ ...ok, url: 'rtsp://admin:pw@192.0.2.10/x' }] }), /must not contain a user name or password/)
  assert.throws(() => parseConfig({ sources: [{ ...ok, url: 'http://192.0.2.10/x' }] }), /rtsp:\/\//)
  assert.throws(() => parseConfig({ sources: [{ ...ok, kind: 'ring' }] }), /kind/)
  assert.throws(() => parseConfig({ sources: [{ ...ok, id: '../etc' }] }), /id must be/)
  assert.throws(() => parseConfig({ sources: [{ ...ok, username: '' }] }), /username/)
  assert.throws(() => parseConfig({ sources: [ok, ok] }), /duplicate/)
})

test('a registered password (and its URL-encoded form, and user:password@) never appears in any log file', () => {
  const t = tmpHome()
  try {
    registerSecret(FAKE_PW, { minLen: 1 })
    registerSecret('abc', { minLen: 1 })      // a short one is scrubbed too
    const file = path.join(t.layout.logs, 't.jsonl')
    const log = makeLogger({ file })
    log.info('x', { msg: `pw ${FAKE_PW} here`, password: FAKE_PW, nested: { authorization: 'Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==', ok: 'fine' }, url: 'rtsp://admin:hunter22xyz@192.0.2.10:554/live/0/MAIN', short: 'the abc is hidden' })
    log.error('y', { err: new Error('boom').message, header: 'Authorization: Bearer abcdefghijklmnopqrstuv' })
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(!text.includes(FAKE_PW))
    assert.ok(!text.includes('hunter22xyz'))
    assert.ok(!text.includes('QWxhZGRpbjpvcGVuIHNlc2FtZQ'))
    assert.ok(!text.includes('abcdefghijklmnopqrstuv'))
    assert.ok(!text.includes('the abc'))
    assert.ok(text.includes('fine'))
    assert.ok(text.includes('rtsp://[redacted]@192.0.2.10'))
    assert.deepEqual(scrub({ password: 'x' }), { password: '[redacted]' })
  } finally { t.cleanup() }
})

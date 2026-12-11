import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { tmpHome } from './helpers/tmp.mjs'
import { writeRegistered, beginWrite, registerExisting } from '../src/core/files.mjs'

test('write-once registry: hash, read-only, row, no overwrite, no temp left', async () => {
  const t = tmpHome()
  try {
    const data = crypto.randomBytes(5000)
    const r = await writeRegistered({ db: t.db, root: t.home, rel: 'clips/a/b.bin', data, meta: { kind: 'ring_clip', source: 'manual' } })
    assert.equal(r.sha256, crypto.createHash('sha256').update(data).digest('hex'))
    const abs = path.join(t.home, 'clips/a/b.bin')
    assert.equal(fs.statSync(abs).mode & 0o777, 0o444)
    const row = t.db.prepare('SELECT * FROM files WHERE id = ?').get(r.id)
    assert.equal(row.sha256, r.sha256); assert.equal(row.bytes, 5000); assert.equal(row.path, 'clips/a/b.bin')
    assert.deepEqual(fs.readdirSync(path.dirname(abs)), ['b.bin'])
    assert.throws(() => beginWrite({ db: t.db, root: t.home, rel: 'clips/a/b.bin' }), /overwrite/)
  } finally { t.cleanup() }
})

test('abort leaves nothing; registerExisting hashes and locks an external file', async () => {
  const t = tmpHome()
  try {
    const w = beginWrite({ db: t.db, root: t.home, rel: 'x/y.bin' })
    w.write(Buffer.from('abc')); w.abort()
    assert.deepEqual(fs.readdirSync(path.join(t.home, 'x')), [])
    const f = path.join(t.home, 'ext.flac'); fs.writeFileSync(f, 'hello')
    const r = await registerExisting({ db: t.db, file: f, storedPath: 'ext.flac', meta: { kind: 'chunk_flac' } })
    assert.equal(r.sha256, crypto.createHash('sha256').update('hello').digest('hex'))
    assert.equal(fs.statSync(f).mode & 0o777, 0o444)
  } finally { t.cleanup() }
})

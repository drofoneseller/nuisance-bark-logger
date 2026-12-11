import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpHome } from './helpers/tmp.mjs'
import { upsertDevice } from '../src/core/db.mjs'

const TABLES = ['meta', 'devices', 'runs', 'sessions', 'files', 'coverage_spans', 'chunk_progress', 'episodes', 'detections', 'ring_events', 'clip_jobs', 'reviews', 'clock_checks', 'alerts', 'manifests', 'reports', 'ring_footage_spans', 'clip_scans']

test('migration creates every table, the view and WAL mode', () => {
  const t = tmpHome()
  try {
    const names = new Set(t.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name))
    for (const n of TABLES) assert.ok(names.has(n), `missing table ${n}`)
    assert.ok(names.has('episode_ring_markers'))
    assert.equal(t.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    assert.equal(t.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
    assert.equal(t.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '1')
  } finally { t.cleanup() }
})

test('review rows are append-only; file identity is immutable; rows cannot be deleted', () => {
  const t = tmpHome()
  try {
    const d = upsertDevice(t.db, { sourceDeviceId: '1', name: 'cam' })
    t.db.prepare("INSERT INTO episodes (start_ms,end_ms,active_ms,detections,peak_score,mean_score,night_ms,coverage_pct,sources,merge_gap_s,status,created_ms,updated_ms) VALUES (1,2,1,1,.9,.8,0,100,'live',60,'pending_review',1,1)").run()
    t.db.prepare("INSERT INTO reviews (episode_id,decision,reviewer,decided_ms,played_json,played_s,ui_version,snapshot_json) VALUES (1,'confirm','r',1,'[]',30,'1','{}')").run()
    assert.throws(() => t.db.prepare("UPDATE reviews SET note='x'").run(), /append-only/)
    assert.throws(() => t.db.prepare('DELETE FROM reviews').run(), /append-only/)
    assert.throws(() => t.db.prepare("INSERT INTO reviews (episode_id,decision,reviewer,decided_ms,played_json,played_s,ui_version,snapshot_json) VALUES (1,'maybe','r',1,'[]',0,'1','{}')").run())
    t.db.prepare("INSERT INTO files (kind,path,sha256,bytes,created_ms,device_id) VALUES ('chunk_flac','a','abc',1,1,?)").run(d.id)
    assert.throws(() => t.db.prepare("UPDATE files SET sha256='def'").run(), /immutable/)
    assert.throws(() => t.db.prepare("UPDATE files SET path='b'").run(), /immutable/)
    assert.throws(() => t.db.prepare('DELETE FROM files').run(), /deleted_ms/)
    t.db.prepare("UPDATE files SET deleted_ms=5, delete_reason='buffer'").run() // allowed
    t.db.prepare("INSERT INTO ring_events (device_id,ring_event_id,label,kind_raw,start_ms,raw_json,fetched_ms) VALUES (?, 'e','dog_barking','motion',1,'{}',1)").run(d.id)
    assert.throws(() => t.db.prepare("UPDATE ring_events SET label='other'").run(), /append-only/)
    assert.throws(() => t.db.prepare('DELETE FROM ring_events').run(), /append-only/)
    t.db.prepare("INSERT INTO clock_checks (at_ms,server,ok) VALUES (1,'s',1)").run()
    assert.throws(() => t.db.prepare('UPDATE clock_checks SET ok=0').run(), /append-only/)
  } finally { t.cleanup() }
})

test('coverage span end cannot precede start', () => {
  const t = tmpHome()
  try {
    const d = upsertDevice(t.db, { sourceDeviceId: '1', name: 'cam' })
    assert.throws(() => t.db.prepare("INSERT INTO coverage_spans (device_id,start_ms,end_ms,state) VALUES (?,10,5,'listening')").run(d.id))
  } finally { t.cleanup() }
})

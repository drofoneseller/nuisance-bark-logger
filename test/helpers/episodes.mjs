// Fixture builders for episodes, files and reviews.
import fs from 'node:fs'
import path from 'node:path'
import { upsertDevice } from '../../src/core/db.mjs'

export function addDevice(db) { return upsertDevice(db, { sourceDeviceId: 'dev-1', name: 'Test camera' }) }

export function addFile(db, layout, { kind = 'chunk_flac', rel, bytes = 'x', deviceId, start, end, retention = 'buffer', derivation = null, derivedFrom = null, write = true, sha = null }) {
  const abs = path.join(layout.mediaRoot, rel)
  if (write) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, bytes) }
  const r = db.prepare(`INSERT INTO files (kind, path, sha256, bytes, created_ms, device_id, span_start_ms, span_end_ms, retention, derivation, derived_from, source)
                        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'live')`).run(kind, rel, sha ?? `sha-${rel}`, bytes.length, deviceId, start, end, retention, derivation && JSON.stringify(derivation), derivedFrom && JSON.stringify(derivedFrom))
  return Number(r.lastInsertRowid)
}

export function addEpisode(db, { deviceId, start, end, status = 'pending_review', peak = 0.8, flags = {}, excerptId = null, timing = 'live' }) {
  const r = db.prepare(`INSERT INTO episodes (start_ms, end_ms, duration_ms, active_ms, detections, peak_score, mean_score, night_ms, coverage_pct, sources, timing_source, flags, merge_gap_s, status, device_id, excerpt_file_id, created_ms, updated_ms)
                        VALUES (?, ?, ?, ?, 2, ?, 0.5, 0, 100, 'live', ?, ?, 60, ?, ?, ?, 1, 1)`).run(start, end, end - start, end - start, peak, timing, JSON.stringify(flags), status, deviceId, excerptId)
  return Number(r.lastInsertRowid)
}

// One capture session (one ffmpeg run): opens it through the source, watches liveness, writes the sessions row,
// registers chunks and drives coverage spans. Returns how it ended; never throws for source errors.
import { datedDir } from '../core/home.mjs'
import { ChunkWatcher, VIDEO } from './chunks.mjs'

export function classifyOpenError(e) {
  if (e?.code === 'NO_SECRET') return 'no_password'
  return 'open_failed'
}

// closeInfo is what the source reports ({ reason, ... }); a source that says nothing ended on its own.
export function classifyClose(closeInfo, stoppedByUs) {
  if (stoppedByUs) return 'shutdown'
  return closeInfo?.reason ?? 'ended'
}

export async function runSession({ source, device, deviceRow, db, layout, cfg, runId, coverage, now = Date.now, log, stopSignal, tickMs = 500 }) {
  const cap = cfg.capture
  const openedMs = now()
  const sid = Number(db.prepare('INSERT INTO sessions (run_id, device_id, opened_ms) VALUES (?, ?, ?)').run(runId, deviceRow.id, openedMs).lastInsertRowid)
  const dir = datedDir(layout.media, openedMs, String(deviceRow.id), String(sid))
  // Time before the first packet is not listening; the reason is "no_first_audio" until audio arrives.
  coverage.transition(openedMs, 'not_listening', { reason: 'no_first_audio', sessionId: sid })

  const video = cfg.video?.enabled ? { dir, seconds: cfg.video.chunk_seconds, tag: cfg.video.codec_tag ?? null } : null
  const st = { firstAudioMs: null, lastAudioMs: null, pkts: 0 }
  let session
  try {
    session = await source.openSession(device, {
      dir, chunkSeconds: cap.chunk_seconds, video,
      onAudio: (ms = now()) => { if (!st.firstAudioMs) st.firstAudioMs = ms; st.lastAudioMs = ms; st.pkts++ },
    })
  } catch (e) {
    const reason = classifyOpenError(e)
    const at = now()
    db.prepare('UPDATE sessions SET closed_ms = ?, close_reason = ? WHERE id = ?').run(at, reason, sid)
    coverage.transition(at, 'not_listening', { reason, sessionId: null })
    log?.warn('session_open_error', { reason, message: String(e?.message ?? e).slice(0, 200) })
    return { gotAudio: false, reason, sessionId: sid }
  }

  const watcher = new ChunkWatcher({ dir, db, mediaRoot: layout.mediaRoot, deviceId: deviceRow.id, sessionId: sid, now, log, source: 'local' })
  const vwatcher = video ? new ChunkWatcher({ dir, db, mediaRoot: layout.mediaRoot, deviceId: deviceRow.id, sessionId: sid, now, log, source: 'local', pattern: VIDEO, kind: 'chunk_video' }) : null
  let closeReason = null, stoppedByUs = false
  const stop = (reason) => { if (!closeReason) { closeReason = reason; stoppedByUs = reason === 'shutdown'; try { session.stop() } catch {} } }
  let ended = false
  const endedP = Promise.resolve(session.ended).then(() => { ended = true })
  stopSignal?.addEventListener?.('abort', () => stop('shutdown'))

  while (!ended) {
    await Promise.race([endedP, new Promise((r) => setTimeout(r, tickMs))])
    if (ended) break
    const t = now()
    if (!st.firstAudioMs) {
      if (t - openedMs > cap.first_audio_timeout_s * 1000) stop('no_first_audio')
    } else if (t - st.lastAudioMs <= cap.liveness_s * 1000) coverage.transition(st.lastAudioMs, 'listening', { sessionId: sid })
    else coverage.transition(st.lastAudioMs + cap.liveness_s * 1000, 'not_listening', { reason: 'no_audio', sessionId: sid })  // the source's stall watchdog restarts it
    coverage.touch(t)
    db.prepare('UPDATE sessions SET first_audio_ms = COALESCE(first_audio_ms, ?), last_alive_ms = ? WHERE id = ?').run(st.firstAudioMs, st.lastAudioMs, sid)
    await watcher.flush()
    await vwatcher?.flush()
  }

  const closeBody = session.closeInfo?.() ?? null
  const endMs = now()
  const reason = closeReason ?? classifyClose(closeBody, stoppedByUs)
  // Let ffmpeg flush its last chunk, then register everything.
  // Registering the last chunk waits for ffmpeg to finish writing it (up to 30 s). Do it in the
  // background so the reconnect is not delayed; the runner awaits it at shutdown.
  const flushed = new Promise((r) => setTimeout(r, cap.flush_ms ?? 1500)).then(() => watcher.flush({ final: true, endMs: st.lastAudioMs ?? endMs })).then(() => vwatcher?.flush({ final: true, endMs })).catch((e) => log?.error('final_flush_failed', { message: String(e?.message).slice(0, 200) }))
  const stats = session.stats?.() ?? {}
  db.prepare(`UPDATE sessions SET first_audio_ms = ?, last_alive_ms = ?, closed_ms = ?, close_reason = ?, close_body_json = ?, codec = ?, pkts = ?, audio_bytes = ?, video_bytes = ? WHERE id = ?`)
    .run(st.firstAudioMs, st.lastAudioMs, endMs, reason, closeBody ? JSON.stringify(closeBody) : null, stats.codec ?? null, st.pkts, stats.audioBytes ?? null, stats.videoBytes ?? null, sid)
  // Not listening starts at the last sign of life for a mid-session loss, otherwise at the close.
  const gapStart = st.lastAudioMs && reason !== 'no_first_audio' ? Math.min(endMs, st.lastAudioMs + cfg.capture.liveness_s * 1000) : endMs
  coverage.transition(Math.max(gapStart, coverage.cur?.startMs ?? 0), 'not_listening', { reason: reason === 'shutdown' ? 'process_down' : reason, sessionId: null })
  log?.info('session_end', { session: sid, device: deviceRow.id, reason, gotAudio: st.pkts > 0, pkts: st.pkts, secs: Math.round((endMs - openedMs) / 1000), first_audio_s: st.firstAudioMs ? Number(((st.firstAudioMs - openedMs) / 1000).toFixed(1)) : null, diag: session.diag?.() ?? null })
  return { gotAudio: st.pkts > 0, reason, sessionId: sid, closeBody, flushed }
}

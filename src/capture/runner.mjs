// Per-source watchdog loop. A session that delivered audio reconnects after reconnect_after_audio_s;
// one that did not (camera off, wrong address, wrong password, network down) backs off through
// capture.backoff_s and then retries at the last interval for as long as it takes. There is no session cap.
import { runSession } from './session.mjs'

export class Runner {
  constructor({ source, device, deviceRow, db, layout, cfg, runId, coverage, now = Date.now, sleep, log, tickMs }) {
    Object.assign(this, { source, device, deviceRow, db, layout, cfg, runId, coverage, now, log, tickMs })
    this.sleep = sleep ?? ((ms, sig) => new Promise((r) => { const t = setTimeout(r, ms); sig?.addEventListener?.('abort', () => { clearTimeout(t); r() }) }))
    this.ac = new AbortController()
    this.fails = 0; this.pending = []; this.state = {}
  }

  stop() { this.ac.abort() }

  async run() {
    const cap = this.cfg.capture
    while (!this.ac.signal.aborted) {
      const r = await runSession({ source: this.source, device: this.device, deviceRow: this.deviceRow, db: this.db, layout: this.layout, cfg: this.cfg, runId: this.runId, coverage: this.coverage, now: this.now, log: this.log, stopSignal: this.ac.signal, tickMs: this.tickMs })
      if (r.flushed) this.pending.push(r.flushed)
      this.state.last = { reason: r.reason, at: this.now() }
      if (this.ac.signal.aborted) break
      let wait
      if (r.gotAudio) { this.fails = 0; wait = cap.reconnect_after_audio_s * 1000 }
      else { this.fails++; wait = cap.backoff_s[Math.min(this.fails - 1, cap.backoff_s.length - 1)] * 1000 }
      await this.sleep(wait, this.ac.signal)
    }
    await Promise.allSettled(this.pending)
  }
}

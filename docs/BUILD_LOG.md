# Build log

## 2026-11-11: phase 1 (1A core and probes, 1B simple capture, 1C marker log)

Built by a Sonnet 5.5 session on branch `claude/phase-1-core-852094` (cut from `design/v1`),
following `BUILD_PLAN.md` Revision 2.

### What was built

- **1A core.** `RBL_HOME` layout and config defaults (`src/core/home.mjs`, `config.mjs`); JSON
  logging that scrubs the token (`log.mjs`); the single-holder lock with stale takeover
  (`lock.mjs`); token read, durable write and the MOVING import (`token.mjs`); SQLite through
  built-in `node:sqlite` (Node 22.20, no fallback needed) with migration `001_init.sql` (DESIGN 16
  plus three Revision 2 additions: `clip_jobs.ring_event_row` and purpose `marker`,
  `ring_footage_spans`, `clip_scans`); the write-once file registry (`files.mjs`); the Ring request
  allowlist (`src/ring/http.mjs`) with exactly the Revision 2 requests and no Partner API entries;
  `rbl auth [--import]`, `status`, `cameras`, `probe`, `daemon`, `markers`, `fetch`.
- **Spike moved** to `spike/` (`src/`, `classify/`, `scripts/`); its token now lives in
  `RBL_HOME/secrets/ring-token` and it refuses to run while the daemon lock is held. npm scripts
  `spike:capture` and friends still work.
- **1B simple capture.** ffmpeg (through `startTranscoding`) writes 60 s FLAC chunks with the
  segment muxer; `ChunkWatcher` records each chunk's wall-clock start (file creation time) and end
  (the next chunk's start, or the session's last audio), registers closed chunks, and counts decoded
  samples because streamed FLAC headers carry no duration. Sessions rows, coverage spans that tile
  with no overlap, the watchdog with backoff 5/15/30/60 s, client rebuild after 3 failures, slow
  retry, throttle pauses, `auth_required` handling (stop Ring calls, stay running, resume when the
  token file changes), `process_down` on start-up, orphan-chunk adoption after a crash, heartbeat
  and `GET /api/status` on 127.0.0.1. Not built (Revision 2): Ogg writer, jitter buffer, time map.
  Liveness uses the unverified-silence branch of DESIGN 6.2 because P1 was dropped.
- **1C marker log.** `src/ring/markers.mjs` (event import with a whitelist that drops GPS, owner
  and device ids), `timeline.mjs` (listing with `Gap` items), `export.mjs` (PUT, poll every 2 s up
  to 3 min, fetch without the auth header, hash while writing, `ffprobe` of the local file,
  provenance sidecar), `src/evidence/clips.mjs` (marker jobs, fetch, classify, rows),
  `classify/scan_clip.py` and `classify/yamnet.py`, `rbl markers --since [--until] [--fetch]`,
  `rbl fetch --from --to | --markers | --listing`.

### Deviations and findings

- Real `getEvents` items differ from the design text: the event id is `ding_id_str`, and the marker
  time is in `cv_properties.detection_types[].verified_timestamps`, not at the top level. Fixed in
  code and recorded in `docs/PROBES.md`.
- A 1-minute export was 51 MB (daylight), far above the 4.7 to 14 MB a minute of the design pass.
  `ring_clips.planning_mb_per_min` defaults to 50 here instead of Revision 2's 15; the 10 GB daily
  budget logic is not built yet (phase 3). The CLI cap uses real bytes after each download.
- Tap-only sessions still receive some video packets although `stream_options` asks for audio only.
- Importing the spike token moved it: `.ring-token` no longer exists in the main checkout.
- `rbl` takes the token lock itself for `markers`, `fetch`, `probe`, `cameras` and `auth`; the
  daemon's control API has only `/api/status`, so these refuse while the daemon runs.

### Tests

`npm test`: 41 tests, all pass. `classify/tests` (pytest): 4 pass. Live runs are recorded below.

### Live runs

All on the development MacBook, front camera, with nothing else holding the token (checked with
`pgrep` and the lock file before each run). Token moved from the spike's location with
`rbl auth --import`.

- **Probes**: P7, P3, P6 and P0 (twice): see `docs/PROBES.md`.
- **Marker log (1C acceptance).** `rbl markers --since 2026-11-10 --fetch --max-total-mb 1800`:
  28 events in range, 2 Ring dog-bark markers (the front camera had 10 in 72 hours), 2 clips of 180 s
  fetched (119 and 123 MB), each hashed, registered, read-only, with a provenance sidecar, a
  `clip_scans` row and detections (20 and 11 bark segments, peak 0.85 and 0.92). Both clips contained
  barking by the classifier. SHA-256 prefixes in the database match `shasum -a 256` on the files.
- **Daemon runs (1B).** Run 2 (about 5 min) and run 3 (about 30 min, after a `kill -9` of run 2 and
  a restart): coverage 1715 s listening, 94 s silent-unverified, 250 s `ring_drop`, 46 s
  `no_first_audio`, 46 s `process_down` over 2152 s (about 84% listening or silent, the rest not
  listening). Spans tile with no overlap and no hole. The `kill -9` run left an unregistered chunk,
  which the next start adopted and registered; the restart recorded a `process_down` span from the
  last heartbeat; a second `rbl daemon` refused to start with the holder's pid. Sessions ended on
  their own after 97 to 541 s with no close message (`ring_drop`), so the 30-minute cap was not
  reached. Runs 4 (9 min, one 546 s session, 98.5% of the run listening or silent) and 5 (3.5 min) used
  the fixed chunk registration: all 14 chunks match `shasum -a 256`.
- **Defect found live and fixed.** Run 2 and 3's final chunks were registered before ffmpeg had
  finished writing them (one at 262144 bytes, one at 0 bytes, both later grown), so two rows in the
  development database carry a stale hash. File rows are immutable by design, so those two rows
  stay as they are; they are the only mismatches among 45 chunk rows. Fix: a chunk is registered only
  when it has been quiet for 2.5 s and no process has it open (`lsof`), with unit tests.
- Not done from the old 1B live list (they depend on the dropped time map): per-session
  media time against RTP span, drift, jitter percentiles, and the 50 ms chunk decode check. The
  60-minute run was replaced by about 50 minutes in four runs.

### Open

- The 30-minute cap path (`session_cap`) is covered by a scripted test only; it did not occur live.
- Two chunk rows from the first live runs have stale hashes (see above); a fresh database does not.
- Nothing was installed system-wide; no launchd service; nothing on another machine.

## 2026-11-11: phase 2 (classifier worker, episodes, review page)

Built by a Sonnet 5.5 session on branch `claude/phase-2-episodes-d38305` (cut from the phase 1 branch),
following `BUILD_PLAN.md` Revision 2.

### What was built

- **Worker** (`classify/worker.py`, Python, no network, started and restarted by the daemon). Classifies
  closed `chunk_flac` files in session order on one YAMNet frame grid per session: a frame belongs to the
  chunk in which it completes and the previous chunk's last 15599 samples are carried over, so no frame is
  lost or scored twice at a boundary (tested against a single pass). `chunk_progress.session_end_smp` holds
  the grid position, so a restart continues exactly. Detections carry the chunk they came from; a re-run of
  a chunk replaces its rows. Bark counts come from `classify/onsets.py` (0.5 to 4 kHz envelope, 10 ms steps,
  6 dB over the local median, 0.25 s apart); the worker also fills them in for the phase 1 clip detections.
  Phase 1's `scan_clip.py`/`clip_scans` are reused unchanged.
- **Episodes** (`classify/episodes.py`): DESIGN 7.2, 7.3, 7.5 per device. Revision 2 rule: inside the window
  of a scanned Ring clip the clip's detections replace the live ones (a bark seen by two overlapping clips is
  counted once), so such an episode has `timing_source = ring247`; otherwise `live`, flagged
  `timing_approximate`; `mixed` when both contribute. Status is `open` until `merge_gap_s` of listening time
  has passed (or a long gap ended it), judged up to the last heartbeat and never past an unclassified chunk.
  Reviewed episodes are frozen; later detections next to one start a new episode with `adjacent_to`.
- **Excerpts** (`classify/render.py`): FLAC over [start - 60 s, end + 60 s] placed on the wall clock (or the
  Ring clip's audio when no live chunk exists) and a spectrogram PNG with detections and the episode marked;
  both registered write-once with `derived_from` and `derivation`.
- **Node**: `src/daemon/supervisor.mjs` (worker child, backoff, `worker_crash_loop` and `worker_behind`
  rows in `alerts`), `pruner.mjs` (pin, evidence, grace period, delete only classified expired buffer
  chunks, rows kept), `src/ui/{server,api}.mjs` and `static/` (review page and the DESIGN 17 API), CLI
  `rbl review`, `rbl prune [--dry-run]`. Migration `002_phase2.sql` adds `detections.chunk_file_id`,
  `chunk_progress.session_end_smp`, `episodes.device_id`, `timing_source`, `duration_ms`.
- The page is served by the daemon on `127.0.0.1:8765`. Off loopback the server refuses to start without
  `review.password_hash` (scrypt; `rbl review --hash-password`), then needs a login cookie and a CSRF token.
  On loopback it also checks the Host header and requires JSON for POSTs.

### Deviations

- Chunks are 16 kHz FLAC (phase 1), so excerpts are 16 kHz, not 48 kHz; nothing is upsampled.
- No session time fit exists, so "recompute wall times when the fit moves" does not apply; live wall times
  are chunk start (file creation time) plus offset, and are approximate by design.
- A hot run that crosses a chunk boundary is stored as two adjacent detections (episodes merge them; the
  bark estimate may count a bark at the seam twice).
- Pruner handles chunks, excerpts and spectrograms; Ring clips of rejected episodes wait for phase 3.
- `ctl/pause` and `ctl/resume` return 501; `token-updated` only re-checks the token file.
- The episode's `ring_clip_status` is `fetched` when a clip supplies timing, else `not_applicable` (no clip
  jobs exist until phase 3).

### Tests

`npm test`: 51 pass (10 new: UI and review rules, bind refusal, login and CSRF, pruner, supervisor).
`classify/tests` (pytest): 36 pass, 2 skipped (a spike capture is not present). Episode table tests cover
59.9/60.1 s merging, 45 s bridge versus 75 s split with gap flags, two sources, clip replacement, frozen
episodes with `adjacent_to`, `night_ms` across 22:00, midnight, 07:00 and both 2026 DST changes in
America/Denver, and coverage inside a gap. Onset pulse trains (0.25 to 1.2 s apart, in noise) are counted
exactly; chunk joining is checked frame for frame.

### Live run

2026-11-11, front camera, 19:05 to 19:37 UTC (32 minutes), lock checked free first, `rbl daemon` with the
worker as its child.
- **Coverage**: one session of 1922 s with no drop: 1914 s listening, 3 s waiting for first audio, so
  about 99.8% (a lucky run; earlier runs saw drops every 2 to 20 minutes, see P8).
- **Classifier lag**: 31 chunks classified, chunk close to classified 4 s minimum, 7 s mean, 11 s maximum.
  The 77 old chunks of earlier runs were worked off in two cycles (about 0.8 s per chunk).
- **Episodes**: 8 new live episodes from real barking (1 to 60 s long, peak 0.5 to 0.89, 3 to 15 estimated
  barks), all `pending_review`; the 3 phase 1 marker clips appear as `ring247` episodes. The page lists them,
  plays the excerpt with its spectrogram, counts played time inside the episode (checked in the browser).
- **Not done live**: no review decision was stored from the live data, since decisions are append-only
  rows in the owner's database and the review is the owner's to make; the confirm rule, snapshots with
  file hashes and the status change are covered by tests. The daemon shut down cleanly on SIGTERM.
- `worker_behind` alert rows from the first backlog cycle were resolved; no crash loop.

### Open

- Real excerpts and spectrograms were not compared with the owner's ears; the owner should review a few.
- Chunks of the dev database older than 24 h that are not near an episode will be deleted by the pruner
  (by design); run `rbl prune --dry-run` first if that matters.

## 2026-11-16: phase 3A (local RTSP camera is the only source; Ring removed)

Built by a Sonnet 5.5 session on branch `claude/phase-3a-rtsp-source-ba8a6d` (cut from the phase 2 branch).
The owner dropped Ring and bought a PoE camera with a microphone (ONVIF/RTSP, H.264, G.711 8 kHz mono, Basic
auth). The camera was not contacted: nothing in this phase touched any address except loopback.

### What was built

- **RTSP source** (`src/sources/rtsp.mjs`). One ffmpeg per session: `-rtsp_transport tcp -i URL -map 0:a:0 -vn`,
  two outputs: 60 s FLAC segments at the stream's native rate (no `-ar`), and raw PCM on a pipe with
  `-flush_packets 1`. Arrival of PCM is the liveness signal (`onAudio`). **Stall watchdog**: no audio bytes for
  `capture.stall_s` (15) kills ffmpeg (SIGTERM, SIGKILL after 3 s), close reason `stall`. ffmpeg's own `-timeout`
  (10 s socket I/O) backs it up. Reconnect: 1 s after a session that heard audio, else `capture.backoff_s`
  (2, 5, 15, 30, 60 s, then 60 s for as long as it takes). No session cap, no token, no client rebuild.
- **Sessions and coverage** (`src/capture/session.mjs`, `runner.mjs`): the Ring special cases (30-minute cap, auth,
  throttling, "silent" spans) are gone. Audio older than `capture.liveness_s` (3) is `not_listening / no_audio`
  (silence is never counted as listening); close reasons are `stall`, `ffmpeg_exit`, `shutdown`, `no_first_audio`,
  `no_password`, `open_failed`. Chunks are registered with `source = 'local'` and wall-clock spans (file creation
  time to next chunk's creation, as before).
- **Config**: `sources: [{ id, kind: "rtsp", label, url, username, enabled }]`; `url` must have no user info
  (rejected otherwise); ids are `[a-z0-9_-]{1,32}`. Old keys (`devices`, `ring_clips`, `capture.mode` and the Ring
  retry knobs) are gone; an old config.json that still has them loads, and the daemon logs `no_sources` until
  `sources` is added.
- **Secret** (`src/core/secrets.mjs`): `secrets/rtsp-<id>`, mode 600, read when each session opens (so a new
  password applies at the next reconnect, no restart); refused if group/other can read it; written by temp file,
  fsync, rename. `buildUrl` percent-encodes user and password (including `!'()*`); `makeScrubber` and the logger
  remove the password in every form and any `user:pass@` from ffmpeg output before it is logged or stored
  (`sessions.close_body_json` holds only the scrubbed stderr tail). Passwords of any length are registered with the
  logger (`registerSecret(v, { minLen: 1 })`).
- **CLI** (`src/cli/source.mjs`): `rbl source list`, `rbl source set-password <id>` (raw-mode TTY prompt, no echo,
  asked twice, refuses a pipe), `rbl source test <id> [--seconds N]` (30 s default, nothing stored; prints codec,
  sample rate, RMS and peak dBFS, audio seconds, longest gap and "Continuous: yes/NO"). `rbl status` shows
  whether each source's password is set.
- **Classifier at 8 kHz**: `classify/media.py` probes a chunk's native rate; `worker.decode` resamples to 16 kHz in
  memory (ffmpeg to a pipe) and nothing resampled is stored. `onsets.count_barks(..., native_sr)` caps the band at
  90% of the native Nyquist (3.6 kHz at 8 kHz). Detections from `local` chunks carry `source = 'local'`; episodes get
  `timing_source = 'local'`, `sources = 'local'`, `timing_approximate = false`, `ring_clip_status = 'not_applicable'`.
  `render.py` writes the excerpt FLAC and spectrogram at the chunk's native rate (`derivation.sample_rate`).
- **Review page**: shows "camera audio, timed by this computer's clock" for local episodes; Ring rows appear only
  for old episodes that have them.

### What was removed

`src/ring/`, `src/sources/ring.mjs`, `src/evidence/clips.mjs` (all Ring clips), `src/cli/ringcmds.mjs`,
`src/core/token.mjs`, `src/probe/` (all probes were Ring probes), CLI commands `auth cameras markers fetch probe`,
`classify/scan_clip.py` and its test (only the Ring clip path used it), `.env.example`, the `ring-client-api` and
`dotenv` dependencies (`package-lock.json` now has no dependencies), `test/{allowlist,export,markers}.test.mjs`,
the token tests, the Ring-only capture tests, `layout.token`, the daemon's token watcher and `ctl/token-updated`.
Moved, not deleted: `FINDINGS.md`, `docs/PROBES.md`, and the old `spike/` to `docs/history/` (with a one-line
note). `README.md` and `config.example.json` were rewritten for the camera setup.
Kept on purpose, as historical readers: the Ring tables and views in the schema, `ring247`/`live` detections and the
clip-window rules in `classify/episodes.py`, `render.py`'s Ring clip fallback, `worker.fill_clip_barks`, the review
API's marker and clip queries, `ring_clip` in the servable file kinds, and the `ring247` column in `devices`. No
migration was added and no row changed: existing `ring247` and `live` episodes still list and play.

### Deviations from the task

- **The test server is not ffmpeg.** `-f rtsp -rtsp_flags listen` does not work as a server: ffmpeg's rtsp *muxer*
  only publishes to a server (it tried to connect out), and `listen` belongs to the demuxer. Tests use a small
  RTSP server on loopback written in Node (`test/helpers/rtsp-server.mjs`: OPTIONS/DESCRIBE/SETUP/PLAY, G.711
  u-law 8 kHz RTP interleaved over TCP, optional Basic auth). The client is the real ffmpeg. It also lets the test
  check that a password with `@ / : # & ' !` and a space arrives byte-exact.
- **ps visibility.** ffmpeg has no option to read its input URL from a file or the environment (`-/i` is not
  accepted), so the URL with the password is in ffmpeg's argument list while it runs. It is visible to the same user
  via `ps` and is never written anywhere. This is documented in the README. Avoiding it would need a local
  authenticating relay; not built.
- Detections of local chunks are `source = 'local'` (a new value of an existing free-text column), not `live`.
- Classifier tests of the 8 kHz path use a stand-in scorer (loud window = bark) for the worker end to end, since
  a synthetic signal does not score as a dog; real YAMNet was not run on 8 kHz audio.

### Tests

`npm test`: 39 pass (rtsp: 9, including source test output, chunks at 8 kHz with wall-clock spans, reconnect after
the server dies, stall watchdog, password scrubbing across log, database and ffmpeg error text, missing password,
daemon wiring; core: secret file, config validation, log scrubbing). `classify/tests` (pytest): 38 pass, 1 skipped
(no spike capture), 5 new in `test_native_rate.py` (probe and in-memory resample, band cap, bark counting from 8 kHz
audio, energy between the cap and Nyquist ignored, 8 kHz chunks to a `local` episode and an 8 kHz excerpt).
Manually, with a temporary `RBL_HOME` and the loopback server only: `source list`, `source set-password` through a
pseudo-terminal (the typed value never appeared on the terminal), `source test` (pcm_mulaw, 8000 Hz, RMS -9.0 dBFS
for a 0.5 sine, continuous), and a refused connection printed with the URL scrubbed.

### Open

- **Live test against the real camera** has not happened. Run `rbl source set-password <id>` and
  `rbl source test <id>` first. Things to look at: the real codec and rate, whether packets are continuous, the
  noise floor, and whether main or sub stream is the better choice. If the camera's audio packets arrive in bursts
  longer than `capture.liveness_s` (3 s), coverage will flap; raise it.
- ONVIF Digest-only cameras are untested (ffmpeg supports it, the test server speaks Basic only).
- YAMNet on 8 kHz telephone-band audio is untested on real barking; accuracy and the 0.3 threshold may need a look
  once the camera is mounted. The microphone hears nothing useful until then.
- The owner's `RBL_HOME/config.json` still has the Ring keys and no `sources`; add `sources` before starting the
  daemon. Old Ring `secrets/ring-token` is unused and can be deleted by the owner.
- The pruner and 24 h buffer rules are unchanged; `rbl prune --dry-run` before the first real prune.
- `DESIGN.md` and `BUILD_PLAN.md` still describe Ring in places (a note on top says so).

## 2026-11-17: phase 3B (evidence package, printable report, per-dog grouping)

Built by a Sonnet 5.5 session at high effort on branch `claude/phase-3b-report-f23747` (cut from phase 3A). The
camera was not contacted and the real `RBL_HOME` was not read or changed: every run used a temporary home, loopback
only. Another session worked on `deploy/` and `docs/DEPLOY.md` in parallel; neither was touched.

### What was built

**Evidence package**
- `src/evidence/manifest.mjs`, `rbl manifest --from D --to D [--out dir]`: every confirmed episode whose start lies in the
  period, with its files (the 60 s chunks overlapping start-pad..end+pad, the excerpt, the spectrogram): path (relative to
  the media root), SHA-256, size, wall-clock span, `integrity_at_build` (ok, missing or mismatch against the hash
  recorded when the file was written), the episode's times (UTC and local), barks, peak, the latest review (decision,
  reviewer, time, seconds played), source id, software name, version and git commit, classifier model hash, timezone, and
  `manifest_sha256`. That hash is the SHA-256 of the canonical JSON (keys sorted at every level, no whitespace) of the
  manifest without that field, so anyone can recompute it. `SHA256SUMS` (the `sha256sum -c` format) is written beside it.
- `rbl verify <manifest.json> [--root dir]` re-hashes: reports a manifest whose own hash is wrong, missing files,
  size differences, hash differences and paths that leave the media folder; exit code 1 on any problem. (`bin/rbl.mjs`
  now exits with `process.exitCode`.)
- Retention: the pruner already pinned chunks of confirmed episodes as `evidence`; now the excerpt and spectrogram of a
  confirmed episode become `evidence` too, and anything with retention `evidence` is never deleted, also if the episode is
  rejected afterwards (conservative; the owner would delete such a file by hand). Tests in `test/evidence.test.mjs` cover
  where the pruner and the evidence meet (ten years later: buffer chunk gone, evidence files and manifest intact,
  idempotent; later rejection; pending audio is pinned only).
- Ring leftovers out of `src/ui/` and `src/core/db.mjs` (code, comments, UI text): the marker and clip queries, the
  `ring_clip` servable kind, the "Ring clip" rows and player, the `ring247` argument of `upsertDevice`. No column, view or
  migration was touched.

**Report** (`rbl report --from D --to D [--out dir] [--no-pdf] [--thumbs N]`, `src/report/`, `src/cli/report.mjs`)
- Writes `report.html` (one self-contained file: inline CSS, inline SVG charts made by code, spectrograms as data URIs,
  no scripts, no external assets; US Letter print CSS with `@page` margins, page breaks, page numbers "Page x of y" and a
  running footer, `print-color-adjust: exact`), `report.pdf` when a headless Chrome/Chromium/Edge/Brave is found
  (`RBL_CHROME` overrides; nothing added to the dependencies; otherwise the CLI prints the HTML path and how to print it),
  `episodes.csv`, `manifest.json`, `SHA256SUMS`. Default folder `RBL_HOME/reports/<from>_<to>_<stamp>/`; a `reports` row records it.
- Order: summary (period, listening coverage with gaps and their reasons, episodes, barking time, estimated barks, nights
  with barking 22:00 to 07:00, longest episode, worst day, counts of pending/unsure/rejected episodes which are not
  counted), calendar heatmap by day, hour-of-day chart, per-day table, per-dog section (only with a named voice), episode
  log (date, start, end, duration, estimated barks, peak score, dog, reviewer decision; spectrogram thumbnails for the 8
  longest), method page in plain language, evidence-manifest page with the manifest hash last.
- Honesty rules: totals use confirmed episodes only; the coverage percentage is listening time over the whole period
  (up to now when the period is still running), time before the first coverage record counts as not listening; barking
  time is the union of the detection segments (pauses inside an episode are not counted, the episode span is shown
  separately); bark counts are marked "~" and "estimate"; a night belongs to the evening it starts on; times are local in the configured
  timezone, which is named, with the DST day of 25 hours handled. The calendar marks days listened to less than 90% and
  hatches days listened to less than half ("no data"), so a quiet day and a dead camera look different.
- Design: black on white, one accent colour (blue), a sequential ramp whose lightness is monotonic so it survives
  greyscale (checked by rendering the PDF to greyscale, see below), real tables with tabular numerals, numbers printed inside the
  heatmap cells so colour is never the only carrier.
- Optional title lines from `config.json` (`report.title`, `report.location`, `report.prepared_by`), never in git.

**Voices (per-dog grouping)** (`classify/voices.py`, `src/voices/voices.mjs`, `db/migrations/003_phase3b.sql`)
- The worker now measures every bark it counts (`onsets.bark_peaks` returns the peaks; `count_barks` is unchanged in
  behaviour and the estimate equals the number of stored rows): extent (until 15 dB under the peak), fundamental frequency
  (normalised autocorrelation of the loudest 64 ms, 70 to 1200 Hz), spectral centroid, 85% rolloff and flatness within
  100 Hz to 90% of the native Nyquist (3.6 kHz at 8 kHz), 12 cepstral coefficients of a 20-band mel spectrum, duration,
  interval to the previous bark, SNR, plus the YAMNet 1024-number embedding of the bark alone (read from the TFLite model's
  pooled layer; the bark is cut out, zero elsewhere and peak-normalised so neighbours and loudness do not leak in). One
  `bark_features` row per bark; "usable" means SNR of at least 9 dB and at least 40 ms.
- Grouping (`voices.update`): no number of dogs needed, uncertain barks stay unassigned, deterministic (no randomness at
  all, so "fixed seeds" is moot), numpy only (no scipy, no scikit-learn added). A fixed feature model (robust scaling plus an 8
  component PCA of the embeddings) is fitted on the first run and stored in `meta`, so positions never move as data grows.
  Unassigned barks are matched to an existing voice when they are within 1.35 radii of its prototype and clearly closer
  to it than to any other; the rest are searched for new dense groups with an HDBSCAN-style density method written in numpy
  (mutual-reachability MST, condensed tree, excess-of-mass selection, a single dense group accepted as one cluster, points
  trimmed below 25% of their group's density; minimum group size 8 barks; at most 3000 barks per discovery run, the rest are
  assigned afterwards). Voice ids (`AUTOINCREMENT`) are never reused; assigned barks never move, owner-moved barks are
  flagged `owner`; barks of rejected episodes are ignored. The worker runs it as barks pile up (25 new, or half an hour).
- Owner actions, in the review page tab **Dogs**, in `rbl voices ...` and in the API: name, merge into another voice (the
  old row is kept with `merged_into`), split off ticked barks, or divide a voice in two by 2-means. Example barks are
  short WAV clips cut on demand with ffmpeg from the episode excerpt (or the chunk). The episode view lists the voices
  heard. Every owner action is logged in `voice_events`.
- Report: with at least one named voice that has barks in the period, a per-dog table (episodes with at least 2 barks of
  that dog, barking time as bursts of barks less than 2 s apart, estimated barks, hours of day) with "unassigned" as
  its own row, a "Dog (by sound)" column in the log, and the method note (grouping by sound similarity, checked and named by
  the owner, an estimate). Without a named voice the section and column are absent.

### Synthetic grouping results

`classify/tools/validate_voices.py` builds scenes of bark bursts from synthetic dogs (`classify/synth.py`: a harmonic source with a
pitch contour, two resonances, breath noise, per-bark jitter in pitch, duration and level, background noise, optional wind),
passes them through a real G.711 mu-law 8 kHz round trip with ffmpeg and back to 16 kHz as the worker does, finds barks with the
program's own bark finder, extracts the features, groups them and compares with the truth. Three seeds per scenario, about 90 to
390 barks each. "found" is barks matched to a true bark (the rest are missed, mostly merged peaks), "voices" is the number of
groups made, purity is the share of grouped barks that belong to the majority true dog of their group, unassigned is the share
of found barks without a group.

With the YAMNet embedding plus acoustic features (what the worker does):

```
scenario                                true found dogs voices  purity unassigned
A clean, 3 dogs                          313   313    3    4.0  100.0%       0.0%
B 4 dogs (medium and hoarse alike)       386   386    4    5.0   99.9%       0.0%
C far away + wind, 3 dogs                305   279    3    3.0  100.0%       0.4%
D two dogs barking together              313   263    3    4.3   98.9%       7.1%
F hard: two dogs sound alike             215   215    3    2.0   71.1%       0.0%
E one dog only                            92    92    1    1.0  100.0%       0.0%
```

Acoustic features only (no model needed):

```
scenario                                true found dogs voices  purity unassigned
A clean, 3 dogs                          313   313    3    4.0  100.0%       0.2%
B 4 dogs (medium and hoarse alike)       386   386    4    5.0  100.0%       0.5%
C far away + wind, 3 dogs                305   279    3    3.7  100.0%       0.2%
D two dogs barking together              313   263    3    4.0   98.5%       5.5%
F hard: two dogs sound alike             215   215    3    2.7   71.9%       0.6%
E one dog only                            92    92    1    1.0  100.0%       0.0%
```

Reading it: clean, well separated dogs are grouped almost perfectly (purity 99 to 100%, under 1% unassigned), but a dog is
often split into two voices (A: 4 voices for 3 dogs; the small dog's pitch estimate is bimodal), which the owner fixes
with a merge; a distant dog in wind still groups (C); overlapping barks (D) cost recall and push the unassigned rate to 5 to 7%;
two dogs that sound alike (F) are not told apart: they become one voice and purity falls to about 70%. The embedding adds
little over the acoustic features on these synthetic dogs, so it is not evidence that YAMNet separates real dogs.
**Real-world accuracy is unknown until real recordings exist.** The synthetic dogs differ in exactly the properties the
features measure, so these numbers are an upper bound, not an estimate.

The same code path was also run end to end on synthetic audio (`classify/tools/make_demo_home.py`: 61 synthetic episodes
over 27 days written as 8 kHz FLAC chunks, run through the real worker with a stand-in dog scorer, real YAMNet embeddings and the real
episode builder, renderer and voice grouping): 6,344 barks, 5 voices made in the first run and 3 more later as data
grew, 8 barks unassigned; after the "owner" named voices after the dog they mostly contained and merged the extra
groups of the same dog, every voice was 100% one synthetic dog. The 53 confirmed, 1 rejected and 7 pending episodes
of that home produced the demo report.

### Demo report

Synthetic data, not a real recording or place (the title says so): `phase-3b-demo-report/` in the shared notes folder of
this group of sessions (`report.html`, `report.pdf`, `episodes.csv`, `manifest.json`, `SHA256SUMS`). Rebuild with:

```bash
.venv/bin/python classify/tools/make_demo_home.py --home /tmp/rbl-demo   # about 10 minutes
RBL_HOME=/tmp/rbl-demo node bin/rbl.mjs report --from 2026-10-20 --to 2026-11-15
```

The 9-page PDF was rendered to greyscale and looked at (summary, charts, day table, dogs, method and manifest pages of the final one; the episode-log pages of the previous build of the same demo): the day heatmap keeps its order of shades, the hatched
no-data day is distinct, the numbers in the cells carry the information, tables do not split rows across pages and the page
numbers print ("Page x of y", Chrome 157).

### Tests

`npm test`: 62 pass (was 39): `evidence.test.mjs` (canonical hash, manifest contents, verify with changed, missing and
escaping paths and a changed manifest, missing file at build time, the pruner and pinned evidence meeting, period parsing and DST),
`voices.test.mjs` (list, rename, merge, split-off, WAV bark audio over the API, voices heard in an episode),
`report.test.mjs` (totals only from confirmed episodes, coverage with a gap and a 25 hour day, nights, hour bins, per-dog
section and its absence, escaping, self-contained HTML and section order, CSV formula guard, `rbl report` and `rbl verify`
through the real CLI, empty and unfinished periods). `classify/tests` (pytest): 46 pass, 1 skipped (was 38 and 1): density
clustering on blobs, single group, determinism, 2-means, bark features on synthetic dogs (pitch, count equal to the bark
estimate), re-runs keep every grouped bark and the named voice, merge, split, owner barks never moved, ids only grow,
rejected episodes' barks not grouped, the `python -I` command line the Node side uses, and bark rows from the 8 kHz worker path.

### Deviations from the task

- **No scipy, no scikit-learn.** The density clustering is written in numpy (about 120 lines). It is a reimplementation of the
  HDBSCAN recipe and has been tested only on the synthetic data and on blobs; scikit-learn's `HDBSCAN` (BSD-3, `pip`) is the
  drop-in replacement if a problem shows up on real recordings. The stand-in costs O(n squared) memory in the discovery
  sample, which is why discovery is capped at 3000 barks per run.
- **Voice stability by stickiness, not by re-clustering.** "Re-runnable without renumbering" is met by never moving a bark
  that has a voice, instead of re-clustering everything and matching clusters back to names. The cost: a poor early grouping
  stays until the owner merges or splits it (both are one click on the Dogs tab).
- **Bark time per dog and "episodes heard in"** are defined in the report text (bursts of barks less than 2 s apart; at least
  2 barks of that dog); the task did not define them.
- **`manifests` table (per-day hash chain from the first design) is not used.** The manifest is a file per report/period;
  `reports` records each report folder. The old table is untouched.
- Pytest and Chrome: `pytest` is not in `classify/requirements.txt`; the phase used a venv from `requirements-dev.txt`.
  PDF rendering to PNG for visual checks used a throwaway Swift script (PDFKit) outside the repo; nothing was installed.
- The demo and synthetic generator live in `classify/tools/` (committed) and write only to a folder passed on the command line.

### Open

- **Real-world accuracy of the per-dog grouping is unknown** until real recordings exist. The synthetic dogs differ on
  purpose, by pitch, timbre and rhythm. What would make it fail on real audio: dogs with similar voices (scenario F: two
  similar dogs become one voice and purity drops to about 70%); overlapping barks (scenario D: merged peaks are missed and
  mixed barks land in the wrong voice or stay unassigned); distance and reverberation, which change the spectrum and level
  of one dog's bark from one episode to the next (so one dog can split into several voices); wind or traffic under the
  bark; the 8 kHz limit (G.711 keeps only 0 to 4 kHz, so the upper formants and noisy fricative parts that often tell dogs
  apart are gone, and the pitch estimate of a small dog with a fundamental near 1 kHz is shaky); barks from dogs
  that are not the owner's subject at all; a single dog that barks in different "moods" (growl, yip, howl). Expect to
  merge several voices and to leave many barks unassigned at first. Tuning knobs: `DEFAULTS` and `GROUP_WEIGHTS` in
  `classify/voices.py`.
- A first look at a few real episodes on the Dogs tab is the real validation: listen to the examples of each voice
  and check that they are one animal. If the grouping is not useful the report works without it (omit naming).
- Opus is not needed so far; the design question the task flagged (grouping) was settled on stickiness plus density
  clustering and passes the synthetic checks. If the real-recordings check fails in a way that needs a different feature
  design (for example speaker-embedding style learning), that would be the Opus-sized job.
- The 7-episode "still pending" note and the unreviewed episodes: reviewing is manual; the report prints a note when episodes in
  the period are not reviewed yet.
- Chrome is used for the PDF only if found; the page numbers rely on Chrome 131 or newer margin boxes (tested with Chrome
  157 on macOS). Other browsers print the HTML without page numbers or with their own headers.
- The report does not yet include a clock-accuracy statement (clock checks are recorded in the schema but no NTP check exists).
- Excerpts of a confirmed-then-rejected episode stay forever (see above).
- Per-bark interval for the first bark of a detection segment is empty (the previous segment is not looked at).

## 2026-11-19: retention limit and weak-blip filter

First day on a real outdoor microphone. In a breeze with no dogs out the classifier produced about ten one-second,
low-score detections an hour (peak 0.33 to 0.41, one or two frames over the threshold); each became an episode that
pinned two or three minutes of audio plus an excerpt until someone reviewed it. Real barking the same day scored 0.74 to
0.80 with five to seven frames per detection.

- `episodes.min_hot_frames` (default 3): a low-confidence group with fewer frames over the threshold is not an episode.
  Its detections stay recorded and still join later barking inside the merge gap.
- `retention.unreviewed_days` (default 30): the pruner sets a still-pending episode to `expired`, stops pinning its audio
  and deletes its excerpt and spectrogram. Open, unsure and confirmed episodes never expire.
- The pruner deletes excerpts and spectrograms whose episode no longer exists (`episode_dropped`).
- The pruner deletes superseded excerpt copies (`superseded`): the excerpt is rendered again each time an episode grows,
  and the old copies were never removed (one seven-minute episode held eight of them, 19 MB).
- `deploy/service.sh restart` now waits for launchd to unload the agent before starting it again.

Not done: excerpts still duplicate the pinned one-minute files. Removing that copy touches the review page, the
manifest and the voice examples, and saves little once weak blips are gone.


## 2026-11-19: optional video beside the audio

`video.enabled`: the capture ffmpeg gets a second output that copies the video stream into `video-NNNNNN.mp4` files in
the session folder; a second `ChunkWatcher` registers them as `chunk_video`. The pruner keeps video only where it
overlaps an episode that still pins audio, never marks it evidence, and deletes everything `video.keep_days` old; other
video goes after `video.buffer_hours` once the audio of that time is classified. The review page plays the overlapping
minutes (`GET /api/video/<file id>`, with ranges). Unregistered video left by a crash is removed at start.
Measured on a 5 MP H.265 camera: 17 to 20 MB per minute, video and audio from one RTSP session.

Not covered by an automated end-to-end test: the test RTSP server sends audio only.

## 2026-11-20: Statistics tab

`GET /api/stats?days=N&mode=detected|confirmed` (`src/ui/stats.mjs`) runs `gatherReport` over the last N local days,
never starting before the first record, and returns the figures plus the report's heat map and hour chart as SVG.
`gatherReport` gained `include: 'detected'` (everything not rejected); the report and manifest never pass it, so they
still count confirmed episodes only. The page gets the chart styles the report defines, with the page's colours.

## 2026-12-03: no minimum listening time to confirm

The owner asked for the 30 s play-before-confirm rule to go: detection is accurate and skipping through an episode is
enough to judge it. Confirm now needs only that an excerpt exists. Played ranges and `played_s` are still saved with
every decision and appear in the manifest; the report's method note says so instead of claiming a minimum.

## 2026-12-03: rule reviewer

After 210 owner decisions the split by detected barking time was clean: at or under 1.6 s, 46 rejected and 1
confirmed; over 6 s, 95 confirmed and 0 rejected; in between, 32 and 32. `src/daemon/autoreview.mjs` applies those two
limits to pending episodes (config `auto_review`, off by default), writing ordinary review rows with reviewer `rule`.
It runs with the pruner and as `rbl autoreview [--dry-run]`. The report no longer claims every episode was heard when
rule decisions are present: it gives both counts, labels each episode, and prints the track record computed from the
owner's decisions at report time. The CSV says `accepted_by_rule`.

## 2026-12-03: History view as the landing page

`GET /api/history?days=N` (`src/ui/history.mjs`) returns per-day totals, episodes and sun times; `src/core/sun.mjs` is
the sunrise equation with no dependency, tested against published times for Denver, London and Sydney to within four
minutes, and returning nulls in polar night. Barking time is split at midnight and at sunrise and sunset from the
detection intervals. `location` is in config and null by default, so nothing about where the user lives is in the code.

## 2026-12-03: weather in the History view

The owner noticed more barking on nicer days. `src/daemon/weather.mjs` fetches hourly temperature, precipitation, cloud
cover, wind and weather code from Open-Meteo once an hour (first run goes back to the first recording, at most 92 days)
into `weather_hours` (migration 004). Off by default; the request carries only the location rounded to two decimals.
Only hours that have started are stored, and later fetches replace them as the model is revised. `historyFor` adds a
weather line per day (sky from the daylight hours), the temperature for each episode, and `by_weather`: average barking
per whole day grouped by daytime sky. Model values for the area, shown on screen only, never in the report.

## 2026-12-03: no review queue when the rule decides everything

The owner does not want reviewing to be an ongoing part of the app. His 324 decisions by ear show that episodes with
1.6 to 6 s of detected barking cannot be separated by any feature the logger has (best single threshold on peak, mean,
bark count or detections: 60 to 69%), so the answer is a cut-off, not a better rule. With both `auto_review` limits
equal the rule decides every episode (`decidesAll`); the rule reviewer now runs every minute; `/api/status` carries
`auto`, and the page then hides Pending and Low confidence, shows Open and Unsure only when they hold something, and
labels the rest Counted and Not counted. The report's method note says the rule decides which episodes count and that
leaving out short real barking makes totals lower. Owner decisions, including earlier unsure ones, are never overridden.

## 2026-12-03: at least two barks to count

`auto_review.confirm_min_barks` (null by default): accepting also needs that many barks in the episode's estimate. An
episode long enough but with too few is rejected when the limits meet, otherwise left for the owner. The owner asked for
3 seconds and at least two spikes; in his reviewed sample every episode over 3 s already has two or more, so the
condition is a guard against a single long sound rather than a change to the record.

## 2026-12-03: a page for someone else to hear the recordings

`rbl share` (`src/share/page.mjs`) writes a static folder: `index.html` with no script, one MP3 per counted episode cut
from the excerpt at episode start and end plus a pad (default 5 s, re-encoded at 24 kbit/s mono; the excerpts are 8 kHz),
`clips.json`, and a Basic-auth `middleware.js` for Vercel that reads PAGE_USER and PAGE_PASSWORD from the host's
environment and answers 503 when they are unset. The owner chose a password, the report period only, and barking plus
5 seconds, to keep other yard sound off the internet. Clips are listening copies; the page shows each source excerpt's
SHA-256 so it can be matched to the manifest. Nothing is uploaded by the command.

## 2026-12-03: publish the listening page with the report

The owner wants the page to cover the last seven days and to go up when a report is made, not before. `--days N` now
works wherever a period is given. `rbl report --publish` (and `rbl share --publish`) rebuilds the page for `share.days`
days ending on the report's last day into a reused `share-site` folder, runs `share.publish_command` there, and then
requests the page and one clip from `share.url` without credentials; anything but 401 for both is reported as an open
page with exit code 2. Publishing is never automatic: it needs the flag and a configured command.


## 2026-12-11: renamed to Nuisance Bark Logger and prepared for release

The barking stopped after the owner talked to the neighbour, so no report was filed, and the owner decided to publish
the tool. The project is now `nuisance-bark-logger` (Ring cameras turned out to be unusable, so the old name misled).
The default data folder follows the new name, but an existing `ring-bark-logger` folder is used when the new one does
not exist, so a running installation is not disturbed. Added an MIT licence, a new README introduction with a prompt
for setting the tool up with an AI assistant, and three documents: `docs/OUR-STORY.md` (what was tried and found),
`docs/CHECK-YOUR-RULES.md` (the county rule this was built for, and how to find your own) and `docs/HARDWARE.md` (the
camera used, what another must have, and why the logger runs on a second computer). The original design documents
moved to `docs/history/`; the Ring spike scripts were removed from the tree.

## 2026-12-11: camera listing added

`docs/HARDWARE.md` now names the Amazon listing the camera came from (brand LVQ, ASIN B0HJ873C4H), with a
warning that the listing's wording does not match what the camera reports. Documentation only.

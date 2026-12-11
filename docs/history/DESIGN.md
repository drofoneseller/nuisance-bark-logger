> Written when audio came from Ring cameras. Ring was dropped in phase 3A; the audio source is now a local RTSP camera (see `docs/BUILD_LOG.md`). Parts about Ring are historical.

# ring-bark-logger v1 design

Status: design for review, 2026-11-10. Nothing here is built yet. `BUILD_PLAN.md` splits the build
into sessions. Where this document and the spike's `FINDINGS.md` differ, this document wins.

**Revised 2026-11-11:** `BUILD_PLAN.md` "Revision 2" records the API probe results and overrides
this document where they differ (evidence backend settled, timing taken from Ring clips, the
timing-correct capture of sections 5.2 to 5.4 not built, Partner API dropped).

Items marked **[probe Pn]** depend on a measurement made at the start of build phase 1 (section 18).
Each has a stated fallback, so the design holds whichever way the probe comes out. Decisions only
the owner can make are collected in section 20.

---

## 1. What v1 must do

Produce a dated, factual log of dog barking heard by a wired Ring camera the owner already has,
good enough to hand to a sheriff's office or code-enforcement officer:

- when barking happened and for how long, per day, including at night;
- how much of the time the logger was actually listening, and every gap when it was not;
- audio for every listed episode, plus Ring-made video with sound for the same minutes where Ring
  can provide it;
- a SHA-256 hash for every file, so anyone can check that nothing changed after it was written;
- a person has listened to every episode that appears in the report.

Constraints:

- Use the cameras already installed. No new hardware and no new spending.
- Ring has no official consumer API for continuous audio. We use the unofficial `ring-client-api`.
  Ring rotates refresh tokens, so exactly one process holds the login.
- Runs unattended on an always-on Mac. Production is a Mac mini that also runs local LLMs.
- Read and download only. The logger never shares, deletes or changes anything in the Ring
  account, including settings and modes.
- Publishable as open source: nothing personal in the repository, and it should work for any
  owner of a wired Ring camera.

Non-goals: loudness in decibels (the camera microphone is uncalibrated, noise-gated and
level-controlled), identifying which dog, any statement about a neighbour, and legal conclusions.
The ordinance that motivated this project sets no minute threshold ("unreasonable noise"), so the
report shows the pattern (how often, how long, what time of day) rather than testing a number.

## 2. What we know

### 2.1 From the spike (`FINDINGS.md`), still valid

- Audio-only live view works: Opus at 48 kHz, 47 to 56 kbit/s on the download side, first audio
  1 to 3 s after opening (4 to 7 s on some reconnects).
- Ring ends every live session at 30:00 with `{code:10, text:"answered_timeout"}`. Audio resumed
  about 5 s later.
- Unexplained drops hit both cameras within 10 s of each other. Most recovered in 11 to 16 s. In
  one run every reconnect failed silently for more than 10 minutes, and a fresh client worked at
  once.
- Silence suppression (DTX): packets stop in quiet stretches. Measured gaps inside sessions were
  mostly 1 to 5 s, up to 23 s. The back camera, which is quieter, had hundreds of gaps over 1 s
  per session.
- The front camera is the more sensitive one: 19 bark segments against 8, about 9 dB louder. The
  back camera added only 0.1 to 0.3 points of merged coverage.
- Capture costs about 4% of one core and 130 MB. YAMNet classifies 20 minutes of audio in 2.4 s.
- No 401, 403 or 429 responses were seen, and refresh-token rotation was handled.

### 2.2 Verified in the owner's Ring account on 2026-11-10

These supersede `FINDINGS.md`.

- 24/7 Recording is on for the front camera only. 24/7 footage carries audio: a 1-minute download
  had an AAC 16 kHz mono track, and the spike's classifier found barking in it whose first segment
  started at the same second as Ring's own "Dog Barking" marker.
- That 1-minute download was 49 MB (2688x1520 H.264 at 24 fps, about 6.6 Mbit/s).
- The account.ring.com timeline player plays 24/7 video with silent audio tracks. Never use the
  player to judge audio.
- With 24/7 on, events show "No Video" in history; they are markers on the continuous timeline.
- Every live-view session the spike opened (before 24/7 was turned on) was saved by Ring as a
  "Live View" video with picture, for example a 24:15 clip, although our client negotiated audio
  only. The camera most likely uploads full video during live view, so the spike's 50 kbit/s is
  the download side only.
- Camera upload with 24/7 on is unmeasured (section 15).
- Ring Edge (local storage) does not support this camera model.

### 2.3 Found in this design pass (2026-11-10)

- **Ring's help article on 24/7 Recording**: 24/7 footage is kept for up to 14 days (its own
  storage-time setting); event videos, including Live View recordings, follow the event storage
  time (default 60 days, up to 180). The article limits 24/7 downloads to 10 minutes (the web
  offers 1 or 10 minutes) and lists "1 hour" and "Entire day" under Delete; the owner saw all four
  lengths in the same Manage panel. The fetcher therefore assumes 10 minutes per download unless
  probe P4 shows longer windows work. 24/7 needs continuous power and is incompatible with Ring
  Edge and end-to-end encryption.
- **The web timeline's own calls.** The account.ring.com timeline page lists footage and markers
  with `GET /api/cgw/evm/v2/timeline/24/devices/{id}?start_time=<ISO>&end_time=<ISO>&order=ASC&pagination_key=…&visualizations=cloud,local,footage`
  (seen in the network log). Per the page's JavaScript, Download calls
  `PUT /api/cgw/share_service/v3/downloads` with body
  `{device_id, file_type, start_timestamp, end_timestamp}` (epoch ms), then polls `POST` on the
  same path once a second, up to 90 times, until `status` is Done and `result_url` (https) is
  set, then fetches that URL. Footage entries carry `file_type`, `start_time`, `end_time` and
  `playback_duration`. The same service also creates share links and has
  `DELETE /shared_videos`; the logger must never call either.
- **Auth for those calls.** `/api/cgw/` requests carry the browser session cookie plus a
  `csrf-token` header held in page memory (also `X-API-VERSION: 1`, `x-ring-client: as`). A test
  GET without the token got 401 `invalid-csrf-token`. So the logger's OAuth refresh token does
  not authenticate them as they stand. The web's `cgw/clients_api` path mirrors
  `api.ring.com/clients_api` (same API version 11), which suggests `cgw/<service>` is a gateway
  prefix and that `https://api.ring.com/share_service/v3/downloads` and
  `https://api.ring.com/evm/v2/timeline/...` may accept the OAuth bearer token the logger already
  holds. That is untested. **[probe P4]**
- **Ring's official Partner API** has a "Private App" track for personal use: developer
  registration with government-ID verification, up to 10 linked Ring accounts, no certification.
  Its `POST https://api.amazonvision.com/v1/devices/{id}/media/video/download` takes a start time
  and a duration (at most 15 minutes) plus optional resolution, frame rate and `audio_enabled`,
  and returns MP4 with `X-Media-Timestamp` and `X-Media-Length` headers (206 when only part of the
  window exists). The pages read do not say whether 24/7 footage is served, and a search summary of
  Ring's release notes reports a mandatory visible watermark on partner media (unverified). Its
  live video is capped at 60 s per session for
  wired devices, so it cannot replace live view for detection. It uses a separate OAuth token
  (about 4 h access, 30-day rotating refresh).
- **`ring-client-api` 14.3.0** passes RTP packets with sequence number and timestamp, and its
  werift peer connection also exposes received RTCP (`session.connection.pc.onAudioRtcp`). It has
  no 24/7 support. Its `getRecordingUrl` fetches event recordings with the existing token through
  `clients_api/dings/{id}/recording?disable_redirect=true` (or `share/play`, which the logger will
  not use); whether that works for Live View sessions, with sound, is probe P3.
- **The production Mac mini**: Apple M5 Pro (18 cores), 64 GB RAM, 1.4 TB free of 1.8 TB, system
  sleep already disabled, restart after power failure on, automatic login on, FileVault off, NTP
  offset 7 ms. Homebrew provides Node 26, ffmpeg 9 and Python 3.12 and 3.14. It has swapped at
  times (local model loads). Port 8765 is free.

## 3. The recommended direction, reviewed

**One camera: confirmed.** Detect on the front camera only. It hears more (19 against 8
segments, about 9 dB louder). The back camera adds at most 0.3 points of coverage because Ring's
drops hit both cameras together. If live view makes a camera upload full video, a second camera
doubles that upload and doubles the Live View entries in Ring's history. The code stays
multi-device (other owners may need it, and adding the back camera later is a config change), and
episodes are always computed on one merged timeline.

**Hybrid evidence: confirmed, with three changes.**

1. Fetch the Ring clip for every pending episode, not only confirmed ones. Review can lag, and
   24/7 footage expires after 14 days. Clips of rejected episodes are deleted after a 7-day grace
   period.
2. The source of the Ring-made clip is pluggable, because which source works depends on the 24/7
   decision and on the probes (section 8): a 24/7 window download (24/7 on); the Live View
   recording Ring makes of our own session (24/7 off; existing token, event retention 60 to 180
   days) **[probe P3: does it carry audio?]**; or manual import of a file the owner downloads from
   the Ring web timeline, which is always available.
3. An episode whose clip is still missing 2 days before Ring's retention deadline raises an alert,
   and the episode is flagged in the review page and the report.

**Download-based detection: ruled out for v1, not for good.** At full quality, pulling all 24/7
footage is about 2.1 TB a month (49 MB a minute). There are two leads for a small export, and
phase 1 measures both **[probe P5]**: the web code distinguishes high- and low-quality footage
file types (`CUSTOM_HQ_*` and `CUSTOM_LQ_*`, seen for multi-lens devices) and the download call
takes a `file_type`; the Partner API accepts a resolution and frame rate. If an export with audio
of 2 MB a minute or less (about 90 GB a month) can be fetched programmatically, a `ring247` audio
source becomes worth building: first to backfill gaps, possibly later as the primary source. It
would remove the 30-minute cap, the Live View history entries and the silence-suppression timing
problem. The source interface (section 17) already allows it.

**Upload decides more than expected.** If the camera uploads full video during live view, then
continuous live view costs on the order of 1.4 Mbit/s of upload (about 450 GB a month) whether or
not 24/7 is on, and 24/7 may add up to 6.6 Mbit/s (about 2.1 TB a month) on top. Section 15 is a
cheap measurement with a decision rule.

**Keep 24/7 on? It depends on that measurement.** 24/7 brings two things nothing else does: it
covers the moments our live stream misses, and it keeps recording when the Mac is down, so a
night-long outage can be recovered later within 14 days. Without 24/7, Ring still records each of
our Live View sessions (probe P3 checks for sound), which gives Ring-made evidence for episodes,
with longer retention and no new endpoints, but nothing for gaps.

## 4. Architecture

```
                         Ring cloud (unofficial API, owner's login)
     live view (WebRTC, audio only)     event history        recordings / 24/7 downloads
                 |                            |                          |
+----------------v----------------------------v--------------------------v-----------------+
| rbl daemon (Node) - the only process holding the Ring token                              |
|  capture runner -> RTP/RTCP tap -> jitter buffer -> Ogg Opus chunks + time map           |
|  sessions, liveness, coverage spans, heartbeat          events poller -> ring_events     |
|  clip fetcher (allowlisted HTTP) -> clips/              pruner, daily manifests          |
|  review page + control API (127.0.0.1:8765)             alerts, worker supervisor        |
+------------------------------------------+-----------------------------------------------+
                                           |  SQLite (WAL) + media tree under RBL_HOME
+------------------------------------------v-----------------------------------------------+
| rbl-worker (Python, child of the daemon, no network)                                     |
|  decode chunks -> YAMNet -> detections -> episodes -> bark-count estimate                |
|  episode excerpts and spectrograms; timing cross-check against Ring clips                |
+-------------------------------------------------------------------------------------------+
   rbl CLI: auth, status, cameras, probe, verify, report, export, import-clip, prune --dry-run
```

- **`rbl daemon`** (Node) captures live audio, writes chunks and the time map, tracks coverage,
  polls Ring's event history, fetches Ring clips, serves the review page and a loopback control
  API, applies retention, writes daily manifests, raises alerts and supervises the worker. It runs
  under launchd. ffmpeg is no longer in the live path: the daemon writes the Opus packets itself
  (probe P0 confirms the stream does not need ffmpeg attached).
- **`rbl-worker`** (Python) is started and restarted by the daemon. It has no network access and
  does all signal processing.
- **The CLI** reaches Ring only through the daemon's control API. `rbl auth` and `rbl probe` take
  the token lock themselves and refuse to run while the daemon holds it. `rbl report`, `rbl
  verify` and `rbl export` read the database and files directly.

### 4.1 State directory (`RBL_HOME`)

All state lives outside the repository, so code checkouts and git worktrees share one token and
one database. Default `~/Library/Application Support/ring-bark-logger` on macOS,
`${XDG_STATE_HOME:-~/.local/state}/ring-bark-logger` on Linux, overridable with `RBL_HOME`.
`storage.media_root` can move the media trees to another disk.

```
RBL_HOME/
  config.json
  secrets/ring-token              0600, directory 0700
  run/daemon.lock                 pid, host, start time
  db/rbl.sqlite                   WAL mode
  media/YYYY/MM/DD/<device>/<session>/chunk-000001.opus
                                      chunk-000001.timemap.csv.gz
  clips/YYYY/MM/DD/<device>/<job>_<start>.mp4 + .json (provenance)
  excerpts/YYYY/MM/DD/episode-<id>.flac + .png
  inbox/                          Ring downloads the owner drops in for manual import
  manifests/YYYY-MM-DD.sha256
  probes/<timestamp>.json
  reports/<generated>_<from>_<to>/
  logs/daemon.jsonl, worker.jsonl
  backups/rbl-YYYY-MM-DD.sqlite
```

### 4.2 Code layout

```
bin/rbl.mjs                      CLI entry point
src/core/      home, config, lock, token, db, files (write-once registry), log, clock (SNTP)
src/ring/      api.mjs (RingApi with token persistence), http.mjs (allowlisted requests)
src/sources/   ring.mjs (AudioSource), README.md
src/capture/   tap, jitter, timemap (+ fit), chunker, session, runner
src/media/     opus-toc.mjs, ogg-opus-writer.mjs, ogg-reader.mjs (tests and tools)
src/evidence/  events-poller, clip-fetcher, backends/{ring247,partner,liveview,manual}, manifest, verify
src/ui/        server.mjs, api.mjs, static/
src/alerts/    index.mjs, channels/{ntfy,webhook,smtp,command}.mjs
src/daemon/    main.mjs, supervisor.mjs, pruner.mjs
src/probe/     p0..p6
classify/      worker.py, yamnet.py, episodes.py, onsets.py, render.py, xcorr.py, db.py
report/        report.py, charts.py, csvs.py, export.py
db/migrations/ 001_init.sql
deploy/        launchd plist template, install-macos.sh, uninstall-macos.sh
docs/          PROBES.md, UPLOAD_MEASUREMENT.md, RUNBOOK.md, BUILD_LOG.md
spike/         the spike's code, moved here unchanged for reference
```

### 4.3 Config (`RBL_HOME/config.json`, defaults shown)

```json
{
  "timezone": "America/Denver",
  "devices": [{ "match": "<camera name or id>", "enabled": true, "ring247": "on" }],
  "capture": {
    "mode": "audio-only", "chunk_seconds": 60, "jitter_buffer_ms": 200,
    "first_audio_timeout_s": 45, "stall_s": 30, "silent_max_unverified_s": 120,
    "backoff_s": [5, 15, 30, 60], "rebuild_client_after_failures": 3,
    "slow_retry_after_min": 30, "slow_retry_s": 300, "overlap_handover": false
  },
  "classifier": { "threshold": 0.30, "review_min_peak": 0.50 },
  "episodes": { "merge_gap_s": 60, "pad_s": 60 },
  "night": { "start": "22:00", "end": "07:00" },
  "ring_clips": {
    "enabled": true, "backends": ["ring247-api", "liveview", "manual"], "pad_s": 10,
    "fetch_delay_min": 10, "max_full_min": 30, "daily_budget_gb": 10, "deadline_margin_days": 2
  },
  "backfill": { "episode_adjacent_gaps": true, "long_gap_min": 0 },
  "retention": { "buffer_hours": 24, "rejected_grace_days": 7 },
  "review": { "bind": "127.0.0.1", "port": 8765, "reviewer": "" },
  "alerts": {
    "channels": [], "heartbeat_url": null, "coverage_gap_min": 10, "repeat_hours": 6,
    "disk_warn_pct": 80, "disk_stop_clips_pct": 95
  },
  "report": { "title": "Dog barking log", "location_label": "", "prepared_by": "" },
  "storage": { "media_root": null }
}
```

## 5. Capture and timestamps (problem 1)

### 5.1 What arrives

RTP packets carrying Opus with a 48 kHz clock, plus RTCP on the same transceiver. Under standard
RTP with DTX, the sender stops sending packets in silence, the sequence number keeps counting only
sent packets, and the timestamp keeps advancing in media time. So a gap in sequence numbers means
lost packets, and a timestamp jump with consecutive sequence numbers means the camera suppressed
silence. **[probe P1]** checks that Ring's packets behave this way (fallback in 5.4).

### 5.2 Packet tap

The Ring source subscribes to `session.onAudioRtp` and `session.connection.pc.onAudioRtcp` and does
not call `startTranscoding` (**[probe P0]** confirms audio keeps flowing to the 30-minute cap
without it). It keeps sending `stream_options {audio_enabled: true, video_enabled: false}` at
+1 s and +5 s after the answer, as the spike does. For each RTP packet it records the arrival time
twice (monotonic `process.hrtime.bigint()` and wall-clock microseconds from
`performance.timeOrigin + performance.now()`), the sequence number and timestamp extended to 64
bits across wraparound, and the payload. A 200 ms jitter buffer releases packets in sequence
order, drops duplicates and counts packets that arrive too late.

### 5.3 Chunk files: the original record

Each session is written as consecutive 60-second chunks (by arrival time, cut on packet
boundaries). Each chunk is two files.

**`chunk-NNNNNN.opus`** is an Ogg Opus file holding the received Opus packets byte for byte.
Where the camera sent nothing, or packets were lost, the writer inserts Opus silence frames (a
TOC byte for a CELT fullband mono frame of 20, 10, 5 or 2.5 ms followed by `0xFF 0xFE`, which
decodes to digital silence; phase 1's tests prove this for each frame size by decoding) adding up
to exactly the missing duration, so sample offset equals
media time. A gap that is not a multiple of 2.5 ms is rounded to the nearest 120 samples and the
residual is logged. `OpusHead` has pre-skip 0 (sample 0 is the first received packet; decoder
start-up adds under 7 ms), input rate 48000 and the channel count from the SDP. `OpusTags` records
device, session, chunk index, the first RTP timestamp and `GAPFILL=celt-silence`. Pages are
flushed about once a second, so a crash loses at most the last second, and any player (VLC,
ffmpeg) plays the file with correct timing. Each chunk is its own Ogg stream; chunk k+1 starts at
the media sample where chunk k ended.

**`chunk-NNNNNN.timemap.csv.gz`** is the explicit packet-arrival to sample-time map. One row per
received packet:
`kind=rtp, seq_ext, rtp_ts_ext, arrival_wall_us, arrival_mono_ns, payload_bytes, samples, granule_start`.
One row per inserted fill: `kind=fill, granule_start, samples, cause=dtx|loss`. One row per RTCP
sender report: `kind=sr, ntp_sec, ntp_frac, rtp_ts, arrival_wall_us`. Packet duration comes from
the Opus TOC byte (frame size times frame count), not from timestamp differences.

The two files together are the original capture. Nothing derived from them replaces them.

### 5.4 From media time to wall-clock time

For a session, take x = extended RTP timestamp / 48000 (seconds) and y = arrival wall time.
Network delay only ever adds, so the smallest value of y - x in a window is the best estimate of
the offset. Take the minimum per 30-second bucket and fit a straight line through the bucket
minima with Theil-Sen: wall(x) = x + a + b*x. Store a, the drift b (in ppm) and the 50th and 99th
percentile of the residuals (the jitter). The fit runs provisionally while the session is open, so
episodes can be handled in near real time, and finally at session close. Detections store media
positions; their wall times are recomputed if the final fit moves them by more than 50 ms.

What the time means: when the sound reached our computer over the fastest path seen in that
session. That lags the sound at the camera by the one-way delay (an unknown constant, expected
0.1 to 0.5 s). The cross-check in 5.6 measures it against Ring's own recording. Reports give
whole seconds.

Fallbacks:

- If probe P1 shows timestamps do not advance across silences (a relay restamping them), gap
  lengths come from arrival time: fill = arrival gap minus nominal packet duration when that is
  over 100 ms. The session is flagged `timing_method = arrival`.
- If a timestamp jump disagrees with the arrival gap by more than 2 s, a new timing segment with
  its own fit starts there.
- If RTCP sender reports arrive and their NTP time precedes arrival by a stable positive amount,
  their implied offset is stored as a second estimate. v1 uses it as a cross-check only.

### 5.5 Clock

Wall time comes from the system clock, which macOS keeps on NTP. The daemon queries an NTP server
hourly with a minimal read-only SNTP client and stores the offset in `clock_checks`. Over 250 ms
raises a warning; over 2 s marks the hour as `clock_suspect` in the report and raises an alert.

### 5.6 Cross-checks

- **Against Ring's clip.** For each Ring clip, extract its audio, compute 0.5 to 4 kHz energy
  envelopes at 100 Hz for the clip and for our audio over the same nominal window, and
  cross-correlate over lags of plus or minus 10 s. Store the lag and the normalised peak. Pass
  means peak at least 0.5 and lag within 1.5 s. The clip's start comes from the request (24/7),
  `X-Media-Timestamp` (Partner API) or the Live View event's start; for a manual import whose
  start is only known to the minute, the cross-correlation aligns the clip and the result is
  recorded as `aligned_only`. The report states the median and 95th-percentile lag.
- **Against Ring's markers.** For each Ring "Dog Barking" marker in an episode window, store the
  time to the nearest detection onset. This is coarse and only corroborates.

## 6. Coverage and gaps (problem 2)

### 6.1 States

Every moment for each device is in exactly one state:

- `listening`: packets are arriving;
- `silent`: the connection is alive but the camera is sending nothing because it is quiet;
- `not_listening`: no session, or a dead one.

A `not_listening` span can later become `backfilled` when 24/7 audio for it has been downloaded
and classified (6.5). Coverage = (listening + silent + backfilled) / wall time, with each part
also shown separately.

### 6.2 Liveness during silence

A session is alive while any of these holds: an RTP packet in the last 2 s; an RTCP packet from
the far end in the last 10 s; the peer connection is `connected` and the signalling socket is
open. **[probe P1]** measures whether Ring keeps sending RTCP while the camera is silent.

- If RTCP keeps flowing: silence of any length counts as `silent`. No RTP and no RTCP for
  `stall_s` (30 s) is a stall: close, record `not_listening` from the last sign of life, and
  reconnect.
- If it does not: silence of up to `silent_max_unverified_s` (120 s) with the connection up
  counts as `silent` but is marked unverified; past that, close and reconnect. The report shows
  unverified silent time separately.

Silence suppression also hides quiet sounds. Barking quieter than the camera's noise gate is never
transmitted and cannot be detected; the report says so.

### 6.3 Watchdog and backoff

One loop per device:

- After a session that delivered audio ends (30-minute cap, Ring drop), reconnect after 1 s.
- After a failed session (no audio within 45 s, or an open error), back off 5, 15, 30 and 60 s,
  then every 60 s.
- After 3 consecutive failures, rebuild the RingApi client (fresh signalling and access token);
  in the spike a fresh client recovered where retries kept failing.
- After 30 minutes of continuous failure, retry every 5 minutes and alert.
- On HTTP 401 or 403, or a token refresh refused with `invalid_grant`: stop all Ring calls at
  once (section 13.2). No retry.
- On HTTP 429: pause 30 minutes, then 2 hours, then 6 hours, alerting at each step.

Optional overlap handover **[probe P6]**: open the next session at 29:00 and close the old one once
the new one has audio. If Ring allows two concurrent sessions on one camera, this removes the
roughly 5-second gap at every cap (about 4 minutes a day). Off until probed.

### 6.4 Recording the gaps

Every state change writes a `coverage_spans` row, so each device's spans tile its timeline with no
overlaps and no holes. Reasons for `not_listening`: `session_cap`, `ring_drop`,
`no_first_audio`, `stall`, `packet_loss` (1 s or more of contiguous loss), `auth_required`,
`throttled`, `network`, `process_down`, `host_sleep`, `disabled`. The daemon updates a heartbeat
every 10 s; at start-up it records `process_down` from the previous run's last heartbeat to now. A
crash loses at most about 1 s of audio.

### 6.5 Does 24/7 cover the gap?

Each `not_listening` span carries `backup_247`: `n/a` (24/7 off), `expected` (on, not checked),
`present` (Ring's timeline listing shows footage over the span), `absent` (no footage; the camera
or its connection was down too) or `backfilled`. Checking `present` needs the timeline listing
**[probe P4]**; without it spans stay `expected`.

Backfill in v1 is automatic for gaps that touch an open or pending episode (within the merge gap),
so we know whether the barking went on through the gap. Backfill of other long gaps (for example
a night when the Mac was down) is off by default and runs within the daily download budget when
`backfill.long_gap_min` is set. Backfilled detections carry `source = ring247`.

## 7. Detection and episodes (problem 4)

### 7.1 Classifier

YAMNet TFLite as in the spike: 16 kHz mono, 0.975 s windows, 0.48 s hop; the dog score is the
maximum over Dog, Bark, Yip, Howl, Bow-wow, Growling and Whimper (dog). Frame threshold 0.30, set
for recall; review handles precision. The worker decodes each closed chunk with
`ffmpeg -i chunk.opus -ac 1 -ar 16000 -f f32le -`, joins consecutive chunks of a session exactly
(they are contiguous in media time) and carries a 1-second overlap across boundaries. Hot frames
no more than 2 frames apart form one detection segment (the spike's rule). Each detection stores
media start and end, wall start and end, peak and mean dog score, top classes, the model's SHA-256
and the threshold.

### 7.2 Episode rule

An episode is a maximal run of detections, on the merged timeline of all sources, in which each
detection starts no more than `merge_gap_s` (60 s) after the previous one ends. An episode may
bridge a `not_listening` span only if that span is itself no longer than the merge gap; a longer
gap always splits it, and the pieces are flagged `ends_at_gap` and `starts_at_gap`.

Why 60 seconds:

1. Barking comes in bursts with pauses. A listener hears pauses of a few seconds up to a few tens
   of seconds as one continuing episode; a quiet minute reads as the barking having stopped.
2. Transmission artefacts must not split episodes. Silence-suppression holes (up to 23 s
   observed), the reconnect at the 30-minute cap (about 5 s), drops (11 to 16 s) and a few missed
   frames are all well under 60 s.
3. It limits inflation. No counted pause exceeds 60 s, and the report also gives active barking
   time (the union of detection segments) as a lower bound.
4. The report recomputes the totals at 30 s and 120 s, so the conclusions visibly do not hinge
   on the parameter.

### 7.3 Episode fields

Start, end, duration, active time, detection count, estimated bark count, peak and mean score,
night time (overlap with 22:00 to 07:00 local), coverage inside the episode, bridged gap time,
sources, flags, status, our excerpt, Ring clip status and files, Ring "Dog Barking" markers in
[start - 30 s, end + 30 s] (a view, section 16), and the timing cross-check result.

### 7.4 Bark count

An estimate, labelled as one. Inside detection segments, compute the 0.5 to 4 kHz band envelope
in 10 ms steps and count peaks at least 6 dB above the local median and at least 0.25 s apart.

### 7.5 Lifecycle

`open` while detections keep arriving; `pending_review` once `merge_gap_s` of listening time has
passed with no detection, or a long gap ended it; then `confirmed`, `rejected` or `unsure` by
review. A reviewed episode is frozen. Later detections that would have extended it (for example
from backfill) form a new episode with `adjacent_to` set, which goes to review. Episodes with a
peak below `review_min_peak` (0.5) go to a "low confidence" list instead of the main queue; they
can still be reviewed and never reach the report unless confirmed.

## 8. Ring evidence: the clip fetcher and Ring's markers

### 8.1 Backends

Tried in the order set in config; phase 3 enables the ones the probes support.

| Backend | Needs | Window per request | Ring keeps it | Auth |
|---|---|---|---|---|
| `ring247-api` | 24/7 on; **[probe P4]** passes | 10 min (probe tries longer) | 14 days | existing token |
| `partner-api` | 24/7 on; owner registers a Private App | 15 min | 14 days (24/7 coverage unconfirmed) | separate token, also held only by the daemon |
| `liveview` | 24/7 off; **[probe P3]** passes | whole session, up to 30 min | 60 to 180 days | existing token |
| `manual` | nothing | owner's choice (1 or 10 min) | n/a | none: the owner downloads |

### 8.2 Safety: an allowlist in front of every request we write

Every Ring HTTP request the logger builds itself goes through `src/ring/http.mjs`, which uses
`ring-client-api`'s own `restClient.request()` (so the same token, refresh and rotation apply) and
first checks method, host, path pattern and body keys against an allowlist. Anything else throws
before a byte is sent. DELETE is never allowed. The v1 allowlist:

- `GET  api.ring.com/clients_api/dings/{id}/recording?disable_redirect=true` (Live View recording);
- `GET  api.ring.com/evm/v2/timeline/24/devices/{id}?…` (if P4 passes; exact host and path as P4
  found them);
- `PUT  api.ring.com/share_service/v3/downloads` and `POST` on the same path, body keys exactly
  `device_id, file_type, start_timestamp, end_timestamp` (if P4 passes, same caveat);
- `GET  <result_url>` with no auth header, host matching the probed download host pattern;
- Partner API: `POST api.amazonvision.com/v1/devices/{id}/media/video/download` and
  `GET api.amazonvision.com/v1/history/devices/{id}/events` (only if enabled).

Explicitly forbidden, with tests that prove they throw: `shared_videos`, share creation,
`share/play`, `ugc_submissions`, anything Neighbors, device settings, modes, and every DELETE. A
source scan in the test suite fails if code calls `ring-client-api` methods other than
`getCameras`, `startLiveCall`, `getEvents` and the rest client through the wrapper. Browser or UI
automation of the Ring site is never used.

### 8.3 Fetching a 24/7 window (`ring247-api`)

1. Window = [episode start - 10 s, episode end + 10 s], split into pieces no longer than the
   backend allows.
2. Wait until 10 minutes after the episode closed, so Ring has finalised the footage.
3. `PUT /downloads`, then poll `POST /downloads` every 2 s for up to 3 minutes until Done.
4. Fetch `result_url` without our auth header into `clips/...tmp`, hashing while writing; fsync,
   rename, `chmod 0444`.
5. `ffprobe` the file: duration, and an audio stream is required.
6. Write the provenance sidecar: requested window, reported times, response headers without any
   auth values, URL host, size and SHA-256.

Retries after 10 min, 30 min, 2 h and 6 h, then every 12 h until the deadline (footage start +
14 days - 2 days), after which the job is `expired`. Priority: confirmed episodes, then pending by
peak score, then gap backfill; nearest deadline first within each.

Long episodes: the full window up to 30 minutes; beyond that, the first 10 minutes, the last 2
minutes and 1 minute every 15 minutes between (`sampled`). A daily download budget (10 GB by
default) defers further jobs, never drops them, and alerts.

### 8.4 Live View recordings (`liveview`)

The daemon links each of our sessions to Ring's `on_demand` event by time. For an episode, it
fetches the recording of the session that contains it once and reuses it for every episode in
that session; the cross-correlation locates the episode inside it. **[probe P3]** confirms the
recording has an audio track and covers the whole session.

### 8.5 Manual import (`manual`)

For each episode without a clip, the review page shows the exact time range, a link to the Ring
timeline for the device, and the steps (Manage, choose start time and length, Download). The
owner drops the file into `RBL_HOME/inbox/` or uploads it on the page. The daemon matches Ring's
file name `Ring_<Camera>_<YYYYMMDD>_<HHMM>.mp4` plus the `ffprobe` duration to the episode, then
hashes and files it like any other clip with source `manual`.

### 8.6 Ring's own markers

Every 10 minutes the daemon fetches Ring's event history for the last 2 hours and stores each
event once, raw JSON included, in `ring_events`, with a normalised label: `dog_barking`,
`motion`, `person`, `live_view` or `other`. **[probe P2]** finds which call returns "Dog Barking"
(`getEvents` or the timeline listing). Markers corroborate only; they never create or confirm an
episode.

## 9. Evidence integrity (problem 3)

- **Write once.** Every file goes to a temporary name, is fsynced, renamed into place, its
  directory fsynced, and set to mode 0444. SHA-256 is computed while writing and checked once by
  re-reading after close. The `files` table records path, hash, size, time, kind, device, session,
  the wall-clock span covered, and what it was derived from.
- **Originals stay original.** Our originals are the Ogg chunks and their time maps; Ring's are
  the MP4s exactly as downloaded. Neither is ever re-encoded or modified. Everything else
  (excerpts, spectrograms, reports) is derived, with `derived_from` and `derivation` (tool,
  version, arguments) so it can be reproduced.
- **Daily manifest.** Shortly after local midnight, `manifests/YYYY-MM-DD.sha256` lists every file
  registered that day (hash, size, kind, path). Its first line is the previous manifest's
  SHA-256, which makes a hash chain, and the manifest itself is registered. Deleted files keep
  their rows with the deletion time and reason. `rbl verify` re-hashes every existing file, checks
  the chain, and lists deletions with their reasons.
- **The database is append-only where it matters.** Triggers block updates and deletes on
  `reviews`, `ring_events`, `clock_checks` and `manifests`, and on the identity columns of
  `files`. Every daemon start records software versions, git commit, the model hash and the full
  config.
- **Source of every span.** Coverage spans and detections record their source (`live` or
  `ring247`, plus device); episodes and their durations are computed on the merged timeline, and
  the report shows the mix.
- **Clock.** NTP offset checks are logged (5.5).
- Later, not v1: external timestamping of the daily manifest hash.

## 10. Privacy and retention (problem 6)

- **Rolling buffer.** Chunks not near an episode are deleted 24 hours after they close
  (configurable from 1 to 72 h). 24 hours is enough to survive a worker outage overnight.
- **Pinned audio.** Chunks overlapping [start - 60 s, end + 60 s] of any open, pending, unsure or
  confirmed episode are kept. Confirmed episodes become evidence and are never deleted
  automatically. Rejection unpins after a 7-day undo window; Ring clips of rejected episodes are
  deleted then too.
- Detections and other metadata (times and scores, no audio) stay in the database.
- No transcription or speech processing, and nothing is uploaded anywhere. The review page is
  local.
- **Ring's copies are Ring's.** Ring keeps 24/7 footage for up to 14 days (its 24/7 storage-time
  setting) and event videos, including the Live View recordings our sessions create, for the event
  storage time (default 60 days, up to 180). The logger leaves them alone: it never deletes,
  shares or changes settings.
- The README asks owners to check local rules on recording audio near a property line. The
  logger keeps only barking episodes and drops everything else within the buffer period.

## 11. Human review (problem 5)

The daemon serves a local page at `http://127.0.0.1:8765` (port configurable).

- **Queue**: pending episodes, oldest first, with tabs for low confidence, unsure, confirmed and
  rejected.
- **Episode page**: date, start, end, duration, active time, estimated barks, peak and mean
  score, coverage inside the episode, Ring markers and the timing check. Our audio (a 48 kHz
  decode of the original Opus, served as FLAC with range requests) with a spectrogram that marks
  the detections and seeks on click, plus a "next detection" button. The Ring clip with sound, if
  fetched. Buttons Confirm, Reject and Unsure, a note field, and keyboard shortcuts.
- **Coverage**: one strip per day showing listening, silent and not listening.
- **Status**: token state, current session, coverage in the last hour, disk, review backlog,
  active alerts.

Rules:

- Confirm needs an audio excerpt to exist but no minimum listening time (the 30 s minimum was removed
  2026-12-03 at the owner's request). The played ranges are recorded.
- Each decision is a new row in `reviews`, which is append-only: reviewer, time, decision, note,
  played ranges, UI version, and a snapshot of the episode fields and file hashes at that moment.
  The latest row sets the episode's status, so changing a decision adds a row.
- The report states how many episodes were reviewed, confirmed and rejected, which is a measured
  precision for the detector.

Security: loopback only by default, with no login. Binding to any other interface requires a
password (scrypt hash in config), a session cookie and a CSRF token. For remote review, use SSH
port forwarding or `tailscale serve`. No CORS.

## 12. Report (problem 7)

`rbl report --from YYYY-MM-DD --to YYYY-MM-DD` writes
`reports/<generated date>_<from>_<to>/` containing `report.pdf`, `episodes.csv`, `daily.csv`,
`gaps.csv`, `files.csv` and `SHA256SUMS`. Only confirmed episodes count.

The PDF:

1. **Header**: title, recording location (owner-supplied text), period, generated at, software
   version, device.
2. **Summary**: days in the period; days with barking; episodes; total episode time; active
   barking time; the longest continuous episode (date, start, end, duration, any bridged gap);
   episodes and minutes between 22:00 and 07:00; listening coverage and total time not
   listening; how many episodes have a Ring clip.
3. **Daily table**: date, episodes, minutes, longest episode, night minutes, coverage, minutes
   not listening.
4. **Pattern chart**: one row per day on a 24-hour axis, confirmed episodes as dark bars and
   time not listening hatched; plus a bar chart of daily minutes.
5. **Episode index**: number, date, start, end, duration, active time, estimated barks, night
   flag, peak score, Ring "Dog Barking" markers in the window, our audio file and its SHA-256, the
   Ring clip file and its SHA-256 or the reason it is missing. The PDF shows the first 16 hex
   digits of each hash; the CSVs have them in full.
6. **Gaps**: every gap of 5 minutes or more, with reason and whether 24/7 footage covers it;
   shorter gaps totalled per day by reason.
7. **Method and checks**: how audio was captured and timed; the classifier and threshold; the
   60-second rule and the 30 and 120 s comparison; review numbers; the timing cross-check (median
   and 95th-percentile lag against Ring's recordings); clock checks; the head of the manifest
   chain; software versions; limitations (barking below the camera's noise gate is not
   transmitted, the classifier can miss barks, times are when the sound reached our computer and
   typically within a second of the event, and no loudness is measured).

Wording rules: factual and neutral ("barking detected and confirmed by listening"). No adjectives
about the noise, no description of any person, no legal conclusions, and no names or addresses
other than the owner's location label. Local times with the zone abbreviation; in CSVs, ISO 8601
with offset plus UTC epoch milliseconds. Days split at local midnight; DST changes handled with
the IANA time zone.

`rbl export --from --to --out <dir>` builds a hand-over package: the report and CSVs, episode
audio (FLAC and spectrogram), Ring clips, the original chunks and time maps for confirmed
episodes, the relevant manifests, a `SHA256SUMS` over every file, and a `README.txt` explaining
`shasum -a 256 -c SHA256SUMS` and how to play the files. `--no-ring-clips` makes a small package.

## 13. Unattended operation (problem 8)

### 13.1 One token holder

The token lives at `RBL_HOME/secrets/ring-token`, outside the repository. The daemon holds an
exclusive lock (`run/daemon.lock`, created with O_EXCL and holding pid, host and start time; a
lock whose pid is gone on the same host is stale and taken over). All Ring access happens inside
the daemon; CLI commands go through the control API, and `rbl auth` and `rbl probe` refuse while
the lock is held. Token writes go to a temporary file, are fsynced, renamed and the directory
fsynced, so a power cut straight after Ring rotates the token cannot lose it. Every machine logs
in separately and the token is never copied between machines. When production starts, the owner
removes the development login in Ring's Control Center (Authorized Client Devices).

### 13.2 When the token dies

On 401 or 403, or a refresh refused with `invalid_grant`: stop all Ring activity, set state
`auth_required`, record `not_listening` with that reason, send a critical alert, and keep running
so the review page can show what to do. Never retry with the dead token and never exit: exiting
would make launchd restart the daemon into the same failure. The owner runs `rbl auth` in a
terminal on the Mac (it needs the 2FA code); the daemon notices the new token and resumes. Network
errors during a refresh are not auth failures and back off like other network errors.

### 13.3 Alerts

Channels are pluggable: ntfy (URL, topic, optional token), webhook (POST JSON), SMTP email, and
command (runs a local program with the message, for owners with their own messaging). A
dead-man heartbeat URL (healthchecks.io style) is pinged every 5 minutes, because a machine that is
down cannot send its own alert. Alerts are deduplicated by key, repeated every 6 hours while
active, and followed by a "resolved" message. They carry counts and states only, never audio or
episode details.

| Alert | Severity | Trigger |
|---|---|---|
| Token dead | critical | 401/403 or `invalid_grant`; repeats daily until fixed |
| Not listening | warning, then critical | `not_listening` for 10 min (critical after 30 min) |
| Low coverage | warning | under 90% over the last hour |
| Throttled | warning | any 429 |
| Ring clip failed | warning | job failed permanently, or missing 24 h after the episode closed |
| Ring clip about to expire | critical | missing 2 days before Ring's retention deadline |
| Disk | warning / critical | 80% / 90%; at 95% clip fetching pauses (capture continues) |
| Worker | warning | worker crash-looping, or classification over 30 min behind |
| Clock | warning / critical | NTP offset over 250 ms / over 2 s |
| Review backlog | info | pending episodes older than 7 days (daily digest) |
| Sleep possible | warning | at start-up, system sleep enabled and no power assertion held |

### 13.4 launchd, sleep and restarts on the Mac mini

- A LaunchAgent (the mini logs in automatically) with `RunAtLoad`, `KeepAlive` set to
  `{SuccessfulExit: false}`, `ThrottleInterval` 30, `ProcessType` `Interactive` (so the real-time
  stream is never throttled as background work), `PATH` including `/opt/homebrew/bin`, `RBL_HOME`,
  and stdout and stderr files under `RBL_HOME/logs`. The daemon exits 0 only when told to stop.
  `deploy/install-macos.sh` and `uninstall-macos.sh` install and remove it.
- Sleep: the mini already has system sleep disabled, restart after power failure and automatic
  login. In addition, the daemon runs `caffeinate -i -w <its own pid>` as a child, and at start-up
  reads `pmset -g` and alerts if system sleep is enabled without an assertion.
- After a power cut the mini restarts and logs in, launchd starts the daemon, the outage is
  recorded as `process_down`, and with 24/7 on the outage can be backfilled later (6.5).
- macOS updates restart the machine; schedule them, and the gap is recorded either way.
- Nightly database backup with `VACUUM INTO`, 14 kept. Logs are JSON lines rotated at 20 MB, 10
  files kept.

## 14. Load and capacity on the Mac mini (problem 9)

- **CPU**: capture about 4% of one core, which is about 0.2% of the 18-core machine; the worker's
  YAMNet duty cycle is about 0.2% (2.4 s per 20 minutes of audio) plus short ffmpeg decodes; a
  cross-correlation per clip takes under a second.
- **Memory**: daemon about 150 MB, worker about 200 MB, against 64 GB. The real risk is the LLM
  stack pushing the machine into swap, which can stall the daemon briefly. A stall shows up as
  arrival jitter and packet loss: the time map absorbs the jitter and coverage records the loss.
  `ProcessType Interactive` and an event-loop lag monitor (warning if the 99th percentile is over
  500 ms for 5 minutes) are the mitigations.
- **Disk**: chunks about 0.5 GB a day on the 24-hour rolling buffer; kept audio about 0.4 MB per
  minute of episode; Ring clips about 49 MB per minute. One hour of barking a day is about 3 GB a
  day, roughly 90 GB a month; with 1.4 TB free that is more than a year. Alerts at 80 and 90%;
  clip fetching pauses at 95%.
- **Network**: live audio download about 16 GB a month; clip downloads about 90 GB a month at an
  hour of barking a day. Camera upload: section 15.

It fits comfortably. The only shared-resource risk is memory pressure from model loads, which is
monitored and recorded rather than prevented.

## 15. Upload measurement (a go/no-go input)

Two numbers are unknown: the camera's upload with 24/7 on, and its upload during our audio-only
live view (probably full video). Measure four configurations, each for 60 minutes in daylight and
60 minutes at night (night infrared video compresses differently):

| Config | 24/7 | Live view running |
|---|---|---|
| D (baseline) | off | no |
| A | on | no |
| B | off | yes |
| C | on | yes |

Methods, best first:

1. The router's per-device counters for the camera (most mesh and consumer routers show them):
   read the camera's upload at the start and end of each window.
2. Whole-house WAN counters (router page, or `scripts/wan-counter.py` reading UPnP counters every
   minute) during quiet hours, minus the baseline.
3. Last resort, the ISP's daily usage meter, one configuration per day for four days.

Conversion: GB per month = average kbit/s x 0.324 (50 kbit/s is 16 GB a month; 6.6 Mbit/s is
2.1 TB a month). Toggling 24/7 is done by the owner in the Ring app; the logger never changes
Ring settings.

Proposed decision rule: a configuration is acceptable if household monthly usage stays under 80%
of any ISP data cap and its average upload stays under half of the measured upstream speed.

- C acceptable: keep 24/7 on; evidence from 24/7 windows; gaps backfilled.
- C too much but B acceptable: turn 24/7 off; evidence from Live View recordings if probe P3
  passes, manual import otherwise; no backfill.
- B too much: continuous live view at this scale is not viable. The options are then the
  download-based route if probe P5 finds a small export, live view only at night, or the
  RTSP/USB microphone fallback, which is the owner's call.

## 16. Data model (SQLite)

All times are integer epoch milliseconds, UTC. WAL mode, foreign keys on. Migrations live in
`db/migrations/`; phase 1 creates the whole schema so later phases do not need migrations.

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);          -- schema_version, install_id

CREATE TABLE devices (
  id               INTEGER PRIMARY KEY,
  source           TEXT NOT NULL,              -- 'ring' (later 'rtsp', 'mic', 'ring247')
  source_device_id TEXT NOT NULL,
  name             TEXT NOT NULL,
  model            TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  ring247          TEXT NOT NULL DEFAULT 'unknown',   -- on | off | unknown (owner-declared)
  UNIQUE (source, source_device_id)
);

CREATE TABLE runs (                            -- one row per daemon start
  id            INTEGER PRIMARY KEY,
  started_ms    INTEGER NOT NULL,
  ended_ms      INTEGER,
  end_reason    TEXT,
  last_alive_ms INTEGER NOT NULL,              -- heartbeat, every 10 s
  host          TEXT NOT NULL,
  versions_json TEXT NOT NULL,                 -- app, git commit, node, ffmpeg, ring-client-api, python, model sha256
  config_json   TEXT NOT NULL
);

CREATE TABLE sessions (                        -- one live-view session
  id              INTEGER PRIMARY KEY,
  run_id          INTEGER NOT NULL REFERENCES runs(id),
  device_id       INTEGER NOT NULL REFERENCES devices(id),
  opened_ms       INTEGER NOT NULL,
  first_audio_ms  INTEGER,
  last_alive_ms   INTEGER,
  closed_ms       INTEGER,
  close_reason    TEXT,     -- session_cap | ring_drop | no_first_audio | stall | auth_required | throttled | shutdown | crash
  close_body_json TEXT,
  ring_event_id   TEXT,     -- Ring's on_demand (Live View) event for this session, once matched
  codec           TEXT,
  ssrc            INTEGER,
  timing_method   TEXT,     -- rtp | arrival
  fit_offset_ms   REAL,     -- a in wall = x + a + b*x
  fit_drift_ppm   REAL,
  jitter_p50_ms   REAL,
  jitter_p99_ms   REAL,
  rtcp_sr_count   INTEGER,
  rtcp_offset_ms  REAL,
  pkts            INTEGER,
  lost_pkts       INTEGER,
  late_pkts       INTEGER,
  dtx_fill_ms     INTEGER,
  loss_fill_ms    INTEGER,
  audio_bytes     INTEGER,
  video_bytes     INTEGER
);

CREATE TABLE files (                           -- every file written or downloaded
  id              INTEGER PRIMARY KEY,
  kind            TEXT NOT NULL,   -- chunk_opus | timemap | ring_clip | clip_provenance | excerpt | spectrogram | manifest | report | export
  path            TEXT NOT NULL UNIQUE,         -- relative to RBL_HOME or the media root
  sha256          TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  created_ms      INTEGER NOT NULL,
  device_id       INTEGER REFERENCES devices(id),
  session_id      INTEGER REFERENCES sessions(id),
  chunk_index     INTEGER,
  span_start_ms   INTEGER,                      -- wall-clock span covered, for media
  span_end_ms     INTEGER,
  media_start_smp INTEGER,                      -- chunks: first sample (48 kHz) in session media time
  media_samples   INTEGER,
  source          TEXT,                         -- live | ring247-api | partner-api | liveview | manual
  derived_from    TEXT,                         -- JSON array of file ids
  derivation      TEXT,                         -- tool, version, arguments
  retention       TEXT NOT NULL DEFAULT 'buffer', -- buffer | pinned | evidence
  deleted_ms      INTEGER,
  delete_reason   TEXT
);
CREATE INDEX files_span ON files (device_id, span_start_ms);

CREATE TABLE coverage_spans (
  id          INTEGER PRIMARY KEY,
  device_id   INTEGER NOT NULL REFERENCES devices(id),
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL CHECK (end_ms >= start_ms),
  state       TEXT NOT NULL,       -- listening | silent | not_listening
  verified    INTEGER NOT NULL DEFAULT 1,   -- 0 for silent spans without RTCP evidence
  reason      TEXT,                -- not_listening reasons, section 6.4
  session_id  INTEGER REFERENCES sessions(id),
  backup_247  TEXT                 -- n/a | expected | present | absent | backfilled
);
CREATE INDEX coverage_time ON coverage_spans (device_id, start_ms);

CREATE TABLE chunk_progress (                  -- worker bookkeeping
  file_id       INTEGER PRIMARY KEY REFERENCES files(id),
  classified_ms INTEGER NOT NULL,
  frames        INTEGER NOT NULL,
  hot_frames    INTEGER NOT NULL
);

CREATE TABLE episodes (
  id               INTEGER PRIMARY KEY,
  start_ms         INTEGER NOT NULL,
  end_ms           INTEGER NOT NULL,
  active_ms        INTEGER NOT NULL,            -- union of detection segments
  detections       INTEGER NOT NULL,
  barks_est        INTEGER,
  peak_score       REAL NOT NULL,
  mean_score       REAL NOT NULL,
  night_ms         INTEGER NOT NULL,
  bridged_gap_ms   INTEGER NOT NULL DEFAULT 0,
  coverage_pct     REAL NOT NULL,               -- listening inside [start, end]
  sources          TEXT NOT NULL,               -- live | live+ring247 | ring247
  flags            TEXT,                        -- JSON: starts_at_gap, ends_at_gap, low_confidence, adjacent_to
  merge_gap_s      REAL NOT NULL,
  status           TEXT NOT NULL,               -- open | pending_review | confirmed | rejected | unsure
  excerpt_file_id  INTEGER REFERENCES files(id),
  ring_clip_status TEXT NOT NULL DEFAULT 'queued',  -- not_applicable | queued | fetching | fetched | partial | failed | expired | manual_pending
  timing_lag_ms    REAL,
  timing_peak      REAL,
  timing_status    TEXT,                        -- pass | weak | fail | aligned_only
  created_ms       INTEGER NOT NULL,
  updated_ms       INTEGER NOT NULL
);
CREATE INDEX episodes_time ON episodes (start_ms);

CREATE TABLE detections (
  id            INTEGER PRIMARY KEY,
  device_id     INTEGER NOT NULL REFERENCES devices(id),
  source        TEXT NOT NULL,                  -- live | ring247
  session_id    INTEGER REFERENCES sessions(id),
  clip_file_id  INTEGER REFERENCES files(id),   -- for ring247 backfill
  media_start_s REAL NOT NULL,
  media_end_s   REAL NOT NULL,
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER NOT NULL,
  peak_score    REAL NOT NULL,
  mean_score    REAL NOT NULL,
  hot_frames    INTEGER NOT NULL,
  barks_est     INTEGER,
  top_classes   TEXT,                           -- JSON
  model_sha256  TEXT NOT NULL,
  threshold     REAL NOT NULL,
  episode_id    INTEGER REFERENCES episodes(id)
);
CREATE INDEX detections_time ON detections (start_ms);

CREATE TABLE ring_events (                     -- Ring's own events and markers, raw
  id            INTEGER PRIMARY KEY,
  device_id     INTEGER NOT NULL REFERENCES devices(id),
  ring_event_id TEXT NOT NULL,
  label         TEXT NOT NULL,                  -- dog_barking | motion | person | live_view | other
  kind_raw      TEXT NOT NULL,
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER,
  raw_json      TEXT NOT NULL,
  fetched_ms    INTEGER NOT NULL,
  UNIQUE (device_id, ring_event_id)
);

CREATE TABLE clip_jobs (
  id                INTEGER PRIMARY KEY,
  device_id         INTEGER NOT NULL REFERENCES devices(id),
  purpose           TEXT NOT NULL,              -- episode | gap_backfill
  episode_id        INTEGER REFERENCES episodes(id),
  coverage_span_id  INTEGER REFERENCES coverage_spans(id),
  backend           TEXT,                       -- ring247-api | partner-api | liveview | manual
  want_start_ms     INTEGER NOT NULL,
  want_end_ms       INTEGER NOT NULL,
  part              INTEGER NOT NULL DEFAULT 1,
  sampled           INTEGER NOT NULL DEFAULT 0,
  state             TEXT NOT NULL,              -- queued | requested | downloading | done | failed | deferred | expired
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms   INTEGER,
  deadline_ms       INTEGER NOT NULL,
  last_error        TEXT,
  file_id           INTEGER REFERENCES files(id),
  reported_start_ms INTEGER,
  reported_end_ms   INTEGER,
  created_ms        INTEGER NOT NULL,
  updated_ms        INTEGER NOT NULL
);

CREATE TABLE reviews (                         -- append-only
  id            INTEGER PRIMARY KEY,
  episode_id    INTEGER NOT NULL REFERENCES episodes(id),
  decision      TEXT NOT NULL CHECK (decision IN ('confirm', 'reject', 'unsure')),
  reviewer      TEXT NOT NULL,
  decided_ms    INTEGER NOT NULL,
  note          TEXT,
  played_json   TEXT NOT NULL,                  -- [[from_s, to_s], ...] of episode audio played
  played_s      REAL NOT NULL,
  ui_version    TEXT NOT NULL,
  snapshot_json TEXT NOT NULL                   -- episode row and file hashes at decision time
);

CREATE TABLE clock_checks (
  id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, server TEXT NOT NULL,
  offset_ms REAL, rtt_ms REAL, ok INTEGER NOT NULL
);

CREATE TABLE alerts (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, severity TEXT NOT NULL,
  first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, count INTEGER NOT NULL,
  message TEXT NOT NULL, resolved_ms INTEGER, last_notified_ms INTEGER
);

CREATE TABLE manifests (
  day         TEXT PRIMARY KEY,                 -- YYYY-MM-DD local
  file_id     INTEGER NOT NULL REFERENCES files(id),
  sha256      TEXT NOT NULL,
  prev_sha256 TEXT,
  created_ms  INTEGER NOT NULL
);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY, generated_ms INTEGER NOT NULL,
  from_day TEXT NOT NULL, to_day TEXT NOT NULL, params_json TEXT NOT NULL,
  folder TEXT NOT NULL, sha256sums_file_id INTEGER REFERENCES files(id)
);

CREATE VIEW episode_ring_markers AS
  SELECT e.id AS episode_id, r.id AS ring_event_row, r.start_ms, r.label, r.kind_raw
  FROM episodes e
  JOIN ring_events r
    ON r.label = 'dog_barking'
   AND r.start_ms BETWEEN e.start_ms - 30000 AND e.end_ms + 30000;

-- Append-only guards. Same pattern for ring_events, clock_checks and manifests.
CREATE TRIGGER reviews_no_update BEFORE UPDATE ON reviews
  BEGIN SELECT RAISE(ABORT, 'reviews are append-only'); END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
  BEGIN SELECT RAISE(ABORT, 'reviews are append-only'); END;
CREATE TRIGGER files_identity BEFORE UPDATE OF kind, path, sha256, bytes, created_ms ON files
  BEGIN SELECT RAISE(ABORT, 'file identity is immutable'); END;
CREATE TRIGGER files_no_delete BEFORE DELETE ON files
  BEGIN SELECT RAISE(ABORT, 'set deleted_ms instead of deleting the row'); END;
```

Code also enforces that `files.retention` only moves from buffer to pinned to evidence, except
the explicit unpinning of a rejected episode's files.

## 17. Interfaces

**AudioSource** (extends the spike's `src/sources/README.md`). The capture core does all writing;
the source only delivers packets.

```
createSource(config) -> {
  name,
  listDevices(): [{ id, name, info }],
  openSession(device, { onRtp(pkt), onRtcp(pkt), onState(state) }) -> {
    ended: Promise<{ reason, closeBody }>,
    stop(),
    codec(): { name, clockRate, channels },
  },
  close()
}
pkt = { seq, timestamp, payload, arrivalMonoNs, arrivalWallUs }
```

A future `ring247` source (download-based detection) produces Ogg or PCM chunks with known
wall-clock starts through the same writer path; an RTSP or USB microphone source would be another
implementation.

**ClipBackend**

```
{ name, maxWindowMs, retentionDays,
  listFootage?(device, startMs, endMs) -> [{ startMs, endMs, fileType }],
  request(device, startMs, endMs) -> handle,
  poll(handle) -> { status: 'pending' | 'done' | 'failed', url?, reportedStartMs?, reportedEndMs?, error? },
  download(handle, destPath) -> { bytes, sha256, headers } }
```

**Control API** (loopback; the review page uses the same endpoints): `GET /api/status`;
`GET /api/episodes?status=&from=&to=`; `GET /api/episodes/:id`; `GET /api/episodes/:id/audio`
(range requests); `GET /api/episodes/:id/spectrogram.png`; `POST /api/episodes/:id/review`;
`GET /api/files/:id` (range requests; clips and excerpts only); `POST /api/clips/import`;
`GET /api/coverage?day=`; `GET /api/cameras`; `POST /api/ctl/token-updated`;
`POST /api/ctl/pause`; `POST /api/ctl/resume`.

**CLI**: `rbl auth [--import <spike token file>]`, `rbl daemon`, `rbl status`, `rbl cameras`,
`rbl probe <p0..p6|all>`, `rbl verify`, `rbl report`, `rbl export`, `rbl import-clip <file>`,
`rbl prune --dry-run`.

## 18. Probes (start of build phase 1)

Each probe runs once with the existing token (no daemon running), writes raw JSON to
`RBL_HOME/probes/`, and adds a sanitised summary (no ids, tokens or URLs with signatures) to
`docs/PROBES.md`.

| Probe | Question | Method | If it fails |
|---|---|---|---|
| P0 | Does audio flow to the 30-minute cap without `startTranscoding`? | one 31-minute session, tap only | keep `startTranscoding` writing to `/dev/null` and tap alongside |
| P1 | Do RTP timestamps advance across silences, is the sequence continuous, does RTCP keep arriving while silent? | 30 min of packet logs; compare timestamp gaps with arrival gaps; count RTCP per minute | arrival-based gaps (5.4) and the 120 s unverified-silence rule (6.2) |
| P2 | Which call returns Ring's "Dog Barking" events? | `getEvents` for the last 24 h, list distinct kinds and fields around a known marker | timeline listing (P4); otherwise markers are left out of v1 |
| P3 | Do Live View recordings carry audio and cover the session? | for a pre-24/7 Live View event, fetch `dings/{id}/recording`, `ffprobe` streams and duration; also check whether sessions opened with 24/7 on produce a recording | `liveview` backend disabled |
| P4 | Do `api.ring.com/evm/v2/timeline/24/...` and `api.ring.com/share_service/v3/downloads` accept the OAuth token? | the allowlisted calls only; request one 1-minute window from the last hour | `partner-api` (owner's decision) or `manual` |
| P5 | Is there a smaller export with audio? | from P4's listing, list footage file types; download one minute of each; record MB per minute and audio presence | download-based detection stays out |
| P6 | Can two live sessions run on one camera at once? | open a second session while one is running; check both receive audio for 2 minutes | no overlap handover |

## 19. Deliberately left out of v1

- Download-based detection over all 24/7 footage (unless P5 finds a small export; then v2).
- A second camera (supported by config, off by default).
- RTSP and USB microphone sources (the interface allows them).
- Better classifiers: fine-tuning on the owner's dog, LLM or audio-model second opinions.
- Measured recall: a "random quiet window" spot-check page is a good v1.1 addition.
- Editing episode boundaries during review, multiple reviewers, a phone-optimised page.
- Loudness figures of any kind.
- External timestamping or notarisation of manifests.
- Cloud sync or backup of evidence (the owner's own backup covers `RBL_HOME`).
- Any change to Ring settings, any sharing, any deletion in Ring, and any automation of the Ring
  web site.
- Windows support, an installer, a graphical login, and a chosen open-source licence (decide
  before publishing).

## 20. Decisions for the owner

1. **Upload**: run the section 15 measurement and decide whether the numbers are acceptable.
2. **24/7**: keep it on (Ring-made clips for episodes and gaps, outage backfill, more upload) or
   turn it off (Live View recordings as Ring-made evidence if P3 passes, less upload, no gap
   backfill). If P4 fails with 24/7 on, the choice is between registering as a Ring developer
   (Private App, government-ID check) and importing clips by hand.
3. **One camera**: detect on the front camera only, as recommended.
4. **Review page port**: 8765 on loopback, reached from other devices by SSH forwarding or
   Tailscale, or another port and binding.
5. **Live View entries**: continuous live view adds about 48 Live View entries a day to Ring's
   history (more on days with drops; failed attempts count too). With 24/7 off each is a saved
   video kept for the event storage time; with 24/7 on they are timeline markers. Shared users on
   the account will see them.
6. **Alerts**: where they should reach the owner (ntfy, email, a webhook, or a local command).

## 21. Risks

- The unofficial API can change or be blocked without notice, and continuous live view may sit
  uneasily with Ring's terms. The coverage record makes an outage visible rather than silent.
- Ring may throttle or flag an account that keeps a live view open around the clock; none was seen
  in 2.5 hours of testing.
- Upload may rule out the preferred configuration (section 15).
- The noise gate hides quiet barking; recall is unmeasured.
- The web download endpoints are undocumented and may change; manual import always remains.
- Memory pressure on the shared Mac can cause short capture stalls; they are recorded.

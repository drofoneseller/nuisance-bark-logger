> Written when audio came from Ring cameras. Ring was dropped in phase 3A; the audio source is now a local RTSP camera (see `docs/BUILD_LOG.md`). Parts about Ring are historical.

# ring-bark-logger v1 build plan

Five phases. Each brief below is written to be pasted as the first message of a new Claude Code
session opened in `~/dev/ring-bark-logger`. `DESIGN.md` is the specification; the briefs say
which sections each phase needs.

| Phase | What | Model | Depends on |
|---|---|---|---|
| 0 | Upload measurement kit | Haiku 5.5 | nothing (can run alongside phase 1) |
| 1 | Probes, core, simple capture, Ring marker log (see Revision 2) | Sonnet 5.5 | nothing |
| 2 | Classifier worker, episodes, review page | Sonnet 5.5 | 1 |
| 3 | Ring evidence: markers, clip fetcher, timing check, manifests | Sonnet 5.5 | 2, and the decision gate |
| 4 | Report, alerts, deployment on the Mac mini | Sonnet 5.5 (4A), Haiku 5.5 (4B) | 2, 3 |

**Decision gate** (between phase 1's probe checkpoint and phase 3): the owner reads
`docs/PROBES.md` and the upload results from phase 0, then fills in the decision record at the end
of this file (24/7 on or off, which clip backends, review port, alert channel). Phase 3 and
phase 4 read that record.

## Revision 2 (2026-11-11): what the API probes changed

**This section overrides everything below it, and `DESIGN.md`, wherever they differ.** It records
measurements made on 2026-11-10 and 11 with the logger's own token and the changes that follow.

### Measured

| Question | Result |
|---|---|
| P2: Ring's own bark alerts | Passed. `getEvents` returns them as `event_type: motion` with `cv_properties.detection_type: "dog_bark"` and `verified_timestamps` (epoch ms). |
| P4: 24/7 listing with the OAuth token | Passed. `GET https://api.ring.com/evm/v2/timeline/24/devices/{id}?start_time=<ISO>&end_time=<ISO>&order=ASC&visualizations=cloud,local,footage` with `Authorization: Bearer` and `X-API-VERSION: 1`. Items have `schema` `CloudMedia` (with `is24x7`), `Event`, `Footage` or `Gap`. |
| P4: export with the OAuth token | Passed. `PUT https://api.ring.com/share_service/v3/downloads`, then poll `POST` on the same URL with the same body until `result_url` is set. Body: `{"device_id": "<id as a STRING>", "file_type": "VIDEO", "start_timestamp": <epoch ms>, "end_timestamp": <epoch ms>}`. A numeric `device_id` or ISO times return 400 "request is invalid". |
| Export speed | 1 minute ready in 3 to 6 s, 10 minutes in 20 s, 60 minutes in 78 s. |
| Export format and size | MP4, H.264 2688x1520 plus AAC 16 kHz mono. 4.7 to 14 MB a minute depending on the scene (60 minutes: 393 MB). `result_url` is a presigned S3 GET link: HEAD returns 403; `Range: bytes=0-0` returns the size. |
| P5: a smaller export | Failed. `file_type` is ignored (every value tried returned the same file). Audio is 3.6% of the bytes but interleaved in thousands of runs, so an audio-only range fetch is not practical. |
| Audio in 24/7 footage | Continuous: no packet gaps and no silence-suppression holes in the files checked. Ring's bark marker lined up with YAMNet detections in a downloaded minute. |
| Timeline item URLs | Not usable as footage: a `CloudMedia` item spans hours but its `url` serves one piece of about 2 minutes. Use the export call for any chosen window. |
| `getPeriodicalFootage` | Returns 405. Do not use. |
| P3: Live View recording | Unresolved: one `dings/{id}/recording` call returned "Source video not available". |

### Consequences

1. **Evidence is settled.** The `ring247-api` backend works as designed in DESIGN 8.3 (use the
   exact request above). The Partner API backend and the Private App registration are dropped
   from v1. `manual` stays as the fallback.
2. **Scanning all footage by download stays out.** At 4.7 to 14 MB a minute it would be roughly
   300 to 600 GB a month. Live audio remains the detector; exports are fetched only for episodes,
   Ring's own bark markers and gaps.
3. **Reported times come from the Ring clip, not from live audio.** After a clip is fetched, the
   classifier runs on the clip's audio, and the episode's reported start, end and bark segments
   are those found in the clip (timing source `ring247`). Live audio is the trigger and a backup
   copy; when no clip could be fetched the episode keeps live times, labelled approximate.
   So the timing-correct capture of DESIGN 5.2 to 5.4 is not built: no Ogg writer, no jitter
   buffer, no packet-to-sample time map, no Theil-Sen fit. Capture is the spike's approach
   (ffmpeg to 60 s FLAC chunks) with the wall-clock start and end of each chunk recorded.
   Export windows are padded by 60 s on each side to absorb the live timing error. `xcorr.py`
   (DESIGN 5.6) stays as the check between the two recordings.
4. **Ring's bark markers are a second, independent trigger.** Every `dog_bark` event gets a clip
   (marker time minus 60 s to plus 120 s) and a classifier pass, whether or not live audio heard
   it. Markers and our detections appear side by side in the report.
5. **Gaps are backfilled from 24/7.** Each `not_listening` span (dropped session, failed
   reconnects, the Mac off or asleep) is exported and scanned afterwards, oldest deadline first,
   within the daily download budget and the 14-day retention. Ring's own `Gap` timeline items are
   recorded as "no Ring footage" spans. A machine outage therefore no longer loses coverage.
6. **Budget.** Keep the 10 GB daily download budget; assume 15 MB a minute when planning a fetch
   and record the real size.
7. **Upload.** 24/7 probably uploads at about the stored rate (the piece checked was 4 MB a
   minute, about 0.5 Mbit/s, roughly 180 GB a month). This is an estimate; the owner's router
   figure decides. Phase 0 is unchanged and optional.

### Changes to the phases

| Phase | Change |
|---|---|
| 0 | Unchanged. |
| 1A | Probes P2, P4 and P5 are done: write the results above into `docs/PROBES.md` and do not rerun them. P1 is dropped. Still to run: P0, P3, P6, and a new **P7**: fetch one 1-minute export around a known Ring bark marker and report the offset between the requested start time and the audio (using the marker's `verified_timestamps` and the classifier). The allowlist uses the exact requests above; remove the Partner API entries. |
| 1B | Replaced by simple capture: 60 s FLAC chunks with wall-clock start and end, session open and close records, the watchdog and backoff of DESIGN 5.5, `not_listening` spans. Skip build items 7 to 9 and their tests. |
| 1C (new, same session, after 1A) | The marker log: `src/ring/timeline.mjs` (listing, with `Gap` items), `src/ring/export.mjs` (PUT, poll every 2 s for up to 3 minutes, fetch without the auth header, hash while writing, `ffprobe`, provenance sidecar), marker import from `getEvents`, and `rbl fetch --from --to` and `rbl markers --since`. Done when a day of Ring bark markers each has a clip on disk, classified, with rows in the database. This alone is a usable log. |
| 2 | As written, except episodes take their reported times from the clip once it exists (consequence 3). |
| 3 | The fetcher moved to 1C. What remains: clip jobs for episodes, gap backfill, `xcorr.py`, manifests and `verify`, retention. The `partner` backend and its stub are removed. The decision gate no longer blocks phase 3. |
| 4 | Unchanged. |

Phases 0 and 1 can still start together. Phase 1 no longer waits on any owner decision.

### If Ring cannot deliver: a PoE camera as the listener

Not needed on the evidence so far. Reconsider if (a) the 24/7 upload is unacceptable and 24/7 is
turned off (the owner is on a satellite connection), (b) the phase 4 soak shows live coverage
below 98%, (c) Ring blocks the unofficial live view, or (d) the owner judges the Ring-made evidence
not compelling enough. A PoE camera with a microphone and an RTSP stream would then become the detector: the
Mac reads its audio over the local network (no recorder, no cloud, no internet use, no 30-minute
cap, no Live View history entries), and Ring keeps supplying the evidence clips and stays the
security service. The source interface (DESIGN 17) already allows this; it is one new file under
`src/sources/`.

### Detection does not depend on Ring's alerts

Ring's own bark alerts are sparse (7 in about 45 hours on the front camera, never closer than 9
minutes apart, during days with far more barking) and its notifications can be grouped by Ring's
own features. The logger treats them only as corroboration. Its detector listens continuously,
scores every second of audio, and has its own threshold in `config.json` (0.3 by default; lower
means more sensitive, with every episode still confirmed by ear before it reaches a report). It
never changes Ring settings.

## Ground rules for every phase

1. **Where.** Work in `~/dev/ring-bark-logger`. Phases 0 and 1 branch from `design/v1`; each later
   phase branches from the tip of the phase before it and merges any finished earlier branch it
   lacks (phase 0 touches only its own files). Branch names: `build/phase-N-<slug>`. Commit as you
   go. Never push (there is no remote) and never merge into `main`; the owner does that.
2. **Worktrees.** If the session runs in a git worktree, gitignored things are not there:
   `node_modules/`, `.venv/`, `models/`, `config.json`, `captures/`. Recreate them in the worktree
   (`npm install`, the venv, the model download). From phase 1 on, the Ring token and all state
   live in `RBL_HOME` outside the repository, so every checkout shares them.
3. **The Ring token.** Never print, log, copy or commit it. Only one process may use it at a time:
   before any live test, run `rbl status` (or check `RBL_HOME/run/daemon.lock`) and make sure
   nothing else holds it, including the spike capture. Never copy it to another machine.
4. **Ring safety.** Read and download only. Never call share, unshare, delete, settings or mode
   endpoints, never automate the Ring web site, and send every hand-written Ring request through
   the allowlist in `src/ring/http.mjs` (from phase 1 on). If a task seems to need anything else,
   stop and ask the owner.
5. **Nothing personal in git.** No device ids, camera names, addresses, host names, IP addresses,
   user names or tokens in code, tests, fixtures or docs. Use placeholders.
6. **Tests.** `npm test` (Node's built-in `node:test`) and `.venv/bin/python -m pytest`. Every
   acceptance test in the brief must exist and pass before the phase is done. Live tests are
   recorded in `docs/BUILD_LOG.md` with date, duration and results, without personal data.
7. **Finish.** Append a dated section to `docs/BUILD_LOG.md`: what was built, what was verified
   live, what is open. Commit. Report back in a few lines: branch, commit, test counts, open
   issues.

---

## Phase 0: upload measurement kit

```
## EXECUTION CONTEXT
Recommended model: Haiku 5.5 (claude-haiku-5-5). Purely mechanical: one standard-library
Python script and one worksheet, both fully specified below.
Tradeoff: Haiku may handle unusual UPnP gateways less gracefully than Sonnet. Acceptable,
because the router's own per-device counters are the primary method and the script is a
fallback. Switch to Sonnet only if the fake-gateway test cannot be made to pass.

## Context
ring-bark-logger keeps an audio-only Ring live view open around the clock to log dog barking.
Nobody knows how much the camera uploads while that runs, or while Ring's 24/7 Recording is on.
The owner will measure it, and the result decides whether 24/7 stays on (DESIGN.md section 15).
This phase gives them the tools. It does not touch Ring at all.

## Where
~/dev/ring-bark-logger, new branch build/phase-0-upload from design/v1. Read BUILD_PLAN.md
"Ground rules" and DESIGN.md section 15 first.

## Files
- scripts/wan-counter.py (new): Python 3.10+ standard library only.
- tests/scripts/test_wan_counter.py (new): pytest, with a fake UPnP gateway.
- docs/UPLOAD_MEASUREMENT.md (new): the worksheet.

## Build
1. wan-counter.py reads the router's WAN byte counters over UPnP IGD:
   - discovery: SSDP M-SEARCH for InternetGatewayDevice:1 and :2 (3 s timeout), or
     --gateway-url <description.xml URL> to skip discovery;
   - parse the description XML, find the WANCommonInterfaceConfig service's control URL;
   - every --interval seconds (default 60) call GetTotalBytesSent and GetTotalBytesReceived
     (SOAP), handle 32-bit counter wraparound, and append a CSV row:
     utc_iso, bytes_sent, bytes_received, delta_sent, delta_received, kbit_up, kbit_down;
   - --out <file> (default wan-counter.csv), --once (one sample, print and exit);
   - if UPnP is unavailable, exit 2 with one plain sentence saying so and pointing to the
     router-app method in the worksheet.
2. The test starts a local HTTP server serving a description XML and SOAP responses, and checks:
   one sample row; the delta between two samples; wraparound (4294967000 to 500 gives 796);
   the "UPnP unavailable" exit.
3. UPLOAD_MEASUREMENT.md, in plain language for the owner:
   - the four configurations from DESIGN.md section 15 (D, A, B, C), each for 60 minutes in
     daylight and 60 minutes at night, with a suggested order over two days;
   - toggling 24/7 is done by the owner in the Ring app (the software never changes Ring
     settings);
   - how to run live view for a window: the spike capture,
     node src/capture.mjs --camera "<front camera name>" --minutes 60 --mode audio-only
     (node spike/src/capture.mjs after phase 1 moves it; once phase 1 has moved the login into
     RBL_HOME, only the phase 1 branch's copy can find it), and that nothing else may be using
     the Ring login at the same time;
   - method 1, router per-device counters (note that some routers label the camera's upload as
     "download" from the router's point of view); method 2, wan-counter.py during quiet hours;
     method 3, the ISP's daily meter, one configuration per day;
   - a results table to fill in (config, window, start/end counter, bytes, average kbit/s,
     GB/month), the conversion GB/month = kbit/s x 0.324 with two worked examples (50 kbit/s
     = 16 GB; 6.6 Mbit/s = 2.1 TB), and the decision rule and outcomes from DESIGN.md section 15.

## Acceptance tests
- pytest passes for the fake-gateway, delta, wraparound and unavailable cases.
- python3 -I scripts/wan-counter.py --gateway-url http://127.0.0.1:<port>/desc.xml --once
  against the fake server prints one CSV row.
- The worksheet contains the four configurations, all three methods, the formula with both
  worked examples, and the decision rule.

## Done when
The tests pass, the worksheet is complete, BUILD_LOG.md has a phase 0 entry, and the branch is
committed. Do not run the measurement yourself.
```

---

## Phase 1: probes, core and timing-correct capture

```
## EXECUTION CONTEXT
Recommended model: Sonnet 5.5 (claude-sonnet-5-5). Careful systems work (a binary container
format, timing estimation, live API probes) that DESIGN.md specifies fully, with tests that
pin the hard parts.
Tradeoff: Opus would read ambiguous probe results with more judgment. If a probe result is
ambiguous, write it up as ambiguous in docs/PROBES.md and stop that probe rather than guessing;
the owner can have an Opus session review it.

## Context
ring-bark-logger logs dog barking from a wired Ring camera through Ring's cloud live view (the
unofficial ring-client-api), as evidence for a local authority. The spike in this repo proved it
works but cannot time barks accurately, because Ring suppresses silence and file offsets drift.
This phase builds the foundation: state and token handling, the database, the probes that settle
open questions, and a capture daemon that writes timing-exact original audio.

## Where
~/dev/ring-bark-logger, new branch build/phase-1-capture from design/v1. Read BUILD_PLAN.md
"Ground rules", then DESIGN.md sections 2, 4, 5, 6, 9, 13.1, 16, 17 and 18. Work on the
development MacBook. The spike's login (.ring-token in the main checkout) is the one to use.

## Files
- package.json (rename to ring-bark-logger, version 0.1.0, private, engines node >= 22.13,
  scripts: test, rbl), bin/rbl.mjs
- spike/ (git mv the spike's src/, classify/ and scripts/ here and keep them runnable: fix the
  paths to models/, config.json and captures/ so they still resolve to the repository root, and
  change spike/src/lib.mjs to read and write the token at RBL_HOME/secrets/ring-token and to
  refuse to run while RBL_HOME/run/daemon.lock is held; keep npm scripts spike:capture etc.
  working, because the owner's upload measurement uses the spike capture)
- src/core/{home,config,lock,token,db,files,log,clock}.mjs, db/migrations/001_init.sql
- src/ring/{api,http}.mjs, src/sources/ring.mjs, src/sources/README.md
- src/media/{opus-toc,ogg-opus-writer,ogg-reader}.mjs
- src/capture/{tap,jitter,timemap,chunker,session,runner}.mjs
- src/daemon/main.mjs (capture, heartbeat, lock, control API with /api/status only)
- src/probe/p0.mjs ... p6.mjs, docs/PROBES.md
- test/** (node:test), scripts/setup-models.sh (the model download from the README)

## Build, in this order

1A. Core and probes. Then commit and write docs/PROBES.md before 1B.
  1. RBL_HOME resolution and directory layout (DESIGN 4.1), config loading with the defaults
     in DESIGN 4.3, structured JSON logging that can never contain the token.
  2. Token handling (DESIGN 13.1): read; write via temp file, fsync, rename, fsync directory;
     rbl auth (interactive, as the spike's auth.mjs) and rbl auth --import <path>, which MOVES
     the spike's token into RBL_HOME (rename, then verify the old path is gone). Lock file
     with pid, host and start time; stale-lock takeover on the same host.
  3. SQLite via the built-in node:sqlite (fall back to better-sqlite3 only if node:sqlite is
     unavailable on the installed Node; record why in BUILD_LOG.md). Migration 001 is the full
     schema in DESIGN section 16, including the view and the triggers.
  4. src/core/files.mjs: the write-once registry (temp, fsync, rename, chmod 0444, SHA-256 while
     writing, verified by re-reading, a files row).
  5. src/ring/http.mjs: the allowlist wrapper of DESIGN 8.2 around ring-client-api's
     restClient.request(). Write the forbidden-call tests first.
  6. Probes P0 to P6 as specified in DESIGN section 18. Each takes the lock, writes raw JSON to
     RBL_HOME/probes/, and adds a sanitised summary to docs/PROBES.md: question, method,
     numbers, verdict (pass, fail or ambiguous), and which DESIGN fallback applies. P3 downloads
     at most one Live View recording; P4 and P5 request at most one 1-minute window per file
     type. Report the probe verdicts to the owner at the checkpoint.

1B. Capture.
  7. src/media/opus-toc.mjs: samples per packet from the TOC byte (frame size by config number
     times frame count for codes 0 to 3).
  8. src/media/ogg-opus-writer.mjs (DESIGN 5.3): Ogg pages with CRC, OpusHead (pre-skip 0,
     48000 Hz, channels from SDP), OpusTags, data pages flushed about once a second, silence
     fill from the CELT silence frames for timestamp jumps (cause dtx) and sequence gaps
     (cause loss). ogg-reader.mjs for tests and tools.
  9. src/capture/tap.mjs and jitter.mjs (DESIGN 5.2), timemap.mjs (rows and the gzip CSV of
     DESIGN 5.3; the Theil-Sen fit of DESIGN 5.4 with the fallbacks), chunker.mjs (60 s chunks,
     both files registered on close).
  10. src/sources/ring.mjs per DESIGN section 17, without startTranscoding unless P0 failed.
  11. session.mjs and runner.mjs: liveness (DESIGN 6.2 with the branch that P1 selected),
      watchdog and backoff (6.3), coverage spans (6.4), heartbeat and process_down on start,
      auth_required handling (13.2: stop Ring calls, stay running, never exit).
  12. rbl daemon (capture only for now) and rbl status.

## Acceptance tests
Unit (all in npm test):
- opus-toc: every config 0 to 31 with codes 0 to 3 gives the right sample count.
- Ogg CRC: parse a page from an ffmpeg-made Ogg Opus file, recompute its CRC, compare.
- Gap fill: real Opus packets (encode a 5 s tone with clicks using ffmpeg's libopus, 20 ms
  frames, then read the packets back with ogg-reader) fed with timestamps containing silences of
  0.5 s, 7.3 s and 23 s and a 2-packet sequence loss. ffprobe duration equals the expected media
  time within 1 ms; ffmpeg decode to s16le at 48 kHz gives exactly the expected sample count;
  every filled region decodes to zero within 1 LSB, for each silence frame size.
- Click position: a click at media time 12.340 s (after the 7.3 s silence) decodes at
  12.340 s within 3 ms.
- Time fit: simulated arrivals with true offset 80 ms, exponential jitter (mean 30 ms), drift
  40 ppm over 30 min and silence gaps give an offset within 10 ms and drift within 5 ppm, also
  when 1% of packets arrive 2 s late.
- Fallback: timestamps that do not advance across gaps produce arrival-based fills and
  timing_method = arrival.
- Coverage: scripted sessions (cap close, Ring drop, 3 failures, auth failure, restart after a
  stale heartbeat) produce spans that tile the timeline with no overlap and the right reasons.
- Lock: a second holder is refused; a stale lock is taken over.
- Token: writes go temp, fsync, rename (spied); the token value never appears in any log file.
- Allowlist: DELETE, shared_videos, share creation, share/play, ugc_submissions and unknown
  hosts throw before sending; allowed calls pass; extra body keys throw. A source scan fails if
  code calls ring-client-api outside the permitted methods.
- Database: migration creates every table; updating or deleting a review row fails; changing a
  file's sha256 fails.
Live (MacBook, front camera, nothing else holding the token):
- docs/PROBES.md has a verdict for P0 to P6.
- A 60-minute rbl daemon run: coverage at least 99% or every shortfall explained by recorded Ring
  drops; every chunk has a files row whose SHA-256 matches shasum -a 256; every full chunk
  decodes to 60 s within 50 ms; per session, total chunk media time equals the RTP span within
  20 ms; drift under 200 ppm; jitter percentiles recorded.
- kill -9 the daemon mid-run and restart it: a process_down span appears and capture resumes; a
  second rbl daemon refuses to start.

## Done when
All unit tests pass, the live checks are recorded in BUILD_LOG.md, PROBES.md is complete, and
the branch is committed. Tell the owner the probe verdicts: they feed the decision gate.
```

---

## Phase 2: classifier worker, episodes and review page

```
## EXECUTION CONTEXT
Recommended model: Sonnet 5.5 (claude-sonnet-5-5). A Python worker and a small local web page
against the fixed schema from phase 1. The episode rules are table-tested.
Tradeoff: no real gain from Opus here; Haiku would struggle with the episode edge cases and the
audio maths.

## Context
ring-bark-logger now captures timing-exact audio chunks from a Ring camera (phase 1). This phase
turns chunks into bark detections and episodes, and gives the owner a local page to listen to
each episode and confirm or reject it. Only confirmed episodes will reach the report.

## Where
~/dev/ring-bark-logger, new branch build/phase-2-review from the tip of build/phase-1-capture
(merge build/phase-0-upload if it is finished). Read BUILD_PLAN.md "Ground rules", then
DESIGN.md sections 6.1, 7, 9, 10, 11, 16 and 17, and spike/classify/yamnet_bark.py (the
classifier to reuse).

## Files
- classify/{worker,yamnet,episodes,onsets,render,db}.py, classify/requirements.txt (pinned),
  requirements-dev.txt, classify/tests/**
- src/daemon/{supervisor,pruner}.mjs, src/daemon/main.mjs (start the worker and the UI)
- src/ui/server.mjs, src/ui/api.mjs, src/ui/static/{index.html,app.js,style.css}
- test/** for the UI API and the pruner

## Build
1. worker.py: loop over closed chunk_opus files without a chunk_progress row, in session order.
   Decode with ffmpeg to 16 kHz mono float, join consecutive chunks of a session exactly, keep a
   1 s overlap, run YAMNet (DESIGN 7.1), write detections with media and wall times (wall from
   the session fit; recompute when the final fit moves them more than 50 ms), then mark
   chunk_progress. Idempotent: re-running a chunk never duplicates detections.
2. episodes.py: the rule, fields and lifecycle of DESIGN 7.2, 7.3 and 7.5 on the merged timeline,
   using coverage spans for bridging and closing; night_ms with zoneinfo; low-confidence flag
   below review_min_peak.
3. onsets.py: the bark-count estimate of DESIGN 7.4.
4. render.py: episode excerpt (48 kHz decode of the original chunks over
   [start - 60 s, end + 60 s], FLAC) and a spectrogram PNG with detections marked; both
   registered as derived files with derived_from and derivation.
5. supervisor.mjs: start the worker as a child; restart with backoff; raise a worker alert state
   if it crash-loops or falls more than 30 minutes behind (alert delivery comes in phase 4).
6. pruner.mjs: pin and unpin per DESIGN section 10; delete only eligible buffer chunks, keeping
   rows with deleted_ms and delete_reason; rbl prune --dry-run lists what would go.
7. The review page and API of DESIGN section 11 and the control API list in section 17 (minus
   clips, which come in phase 3). Loopback only by default; refuse to start on another
   interface without a configured password.

## Acceptance tests
- Episodes (table tests): merge at a 59.9 s pause and split at 60.1 s; bridge a 45 s
  not-listening span but split at a 75 s one with starts_at_gap and ends_at_gap; two sources
  merge on one timeline; a reviewed episode stays frozen and a later adjacent detection makes a
  new episode with adjacent_to; night_ms across 22:00, midnight, 07:00 and both DST changes in
  America/Denver; coverage_pct inside an episode with a gap.
- Onsets: synthetic pulse trains with known counts and spacing of at least 0.25 s, in noise,
  are counted within 5%.
- Worker: chunk joining loses and duplicates no samples; a fill-only chunk yields no detections;
  re-running is idempotent. A YAMNet integration test runs on a local spike capture if one
  exists and is skipped otherwise.
- Review API: confirm is refused when played time is below min(30 s, duration); every decision
  inserts a row with a snapshot that includes file hashes; the latest row sets the status; an
  UPDATE on reviews fails.
- Pruner: dry-run output equals the expected list for a fixture; rejected episodes unpin after
  the grace period; deleted files keep their rows.
- UI: binds 127.0.0.1 by default; a non-loopback bind without a password refuses to start.
Live (MacBook): a 2-hour run of daemon and worker. At least one real or played-back barking
episode appears within 3 minutes of its end; it plays in the page with its spectrogram; a review
decision is stored.

## Done when
Tests pass, the live run is recorded in BUILD_LOG.md, and the branch is committed.
```

---

## Phase 3: Ring evidence (markers, clip fetcher, timing check, manifests)

```
## EXECUTION CONTEXT
Recommended model: Sonnet 5.5 (claude-sonnet-5-5). Safety-critical in one respect (the endpoint
allowlist must make Share and Delete impossible) but narrow and test-driven.
Tradeoff: Opus would add little provided the forbidden-call tests are written first, which this
brief requires.

## Context
ring-bark-logger detects and reviews barking episodes (phases 1 and 2). This phase attaches
Ring's own evidence: Ring's "Dog Barking" markers, and for each episode a Ring-made clip with
sound, hashed and stored next to our audio, with a timing cross-check between the two. It also
adds the daily hash manifests and rbl verify.

## Where
~/dev/ring-bark-logger, new branch build/phase-3-evidence from the tip of build/phase-2-review.
Read BUILD_PLAN.md "Ground rules", the decision record at the end of BUILD_PLAN.md, and
docs/PROBES.md, then DESIGN.md sections 2.3, 5.6, 6.5, 8, 9, 10 and 16. If the decision record
is empty, stop and ask the owner which backends to enable.

## Files
- src/ring/http.mjs (extend the allowlist with exactly the hosts and paths PROBES.md confirmed)
- src/evidence/{events-poller,clip-fetcher,manifest,verify}.mjs
- src/evidence/backends/{ring247,partner,liveview,manual}.mjs
- classify/xcorr.py (timing cross-check) and its tests
- src/ui/** (clip player, manual import panel, inbox upload), bin/rbl.mjs (verify, import-clip)
- test/** for all of the above

## Build
1. Tests first: extend the forbidden-call tests to every share, unshare, delete, settings and
   mode path in DESIGN 8.2, then extend the allowlist.
2. events-poller.mjs (DESIGN 8.6) using whichever call P2 found; label normalisation; raw JSON
   kept; link sessions to their on_demand events.
3. clip-fetcher.mjs: jobs, priorities, delay, retries, deadline, budget, splitting and sampling
   (DESIGN 8.3). Backends: manual always (DESIGN 8.5: inbox watcher, file-name matching in the
   configured time zone, ffprobe check that audio exists, page upload); ring247 if P4 passed;
   liveview if P3 passed (DESIGN 8.4); partner only if the owner registered a Private App,
   otherwise a stub that reports "not configured".
4. Provenance sidecar for every clip (DESIGN 8.3 step 6). Clips are originals: never remuxed.
5. Gap annotation and backfill (DESIGN 6.5): backup_247 on every not_listening span;
   episode-adjacent backfill when 24/7 is on and a 24/7 backend works; detections with source
   ring247; episodes recomputed (reviewed ones stay frozen).
6. xcorr.py (DESIGN 5.6) writes timing_lag_ms, timing_peak and timing_status on the episode.
7. manifest.mjs (daily manifest with hash chain) and verify.mjs (re-hash, chain check, deletions
   with reasons); rbl verify.
8. Retention for clips of rejected episodes (DESIGN section 10).

## Acceptance tests
- Allowlist: every forbidden path and every DELETE throws before sending; allowed calls pass.
- Fetcher state machine with a fake backend: fetch delay, retry schedule, expiry at the
  deadline, priority order, budget deferral, windows split to the backend maximum, sampled
  windows for a 90-minute episode.
- ring247 backend against a local fake server reproducing PUT, POST polling and result_url,
  including timeouts, a failed status and a result URL on an unexpected host (rejected).
- liveview backend: session-to-event matching; one download reused by several episodes.
- Manual import: file names in the Ring pattern across a DST change map to the right episode; a
  file without an audio stream is refused.
- xcorr: synthetic envelopes shifted by known lags from -3.2 s to +4.7 s are recovered within
  20 ms; unrelated audio gives fail or weak.
- Manifests: three days chained; tampering with a file, deleting one with a reason, and breaking
  the chain are each reported by rbl verify.
- Rejected episodes lose their clips after the grace period, with rows kept.
Live: one real episode gets a Ring clip through an enabled backend (or a manual import), and its
timing check passes (lag within 1.5 s, peak at least 0.5). Record the lag in BUILD_LOG.md.

## Done when
Tests pass, the live check is recorded, and the branch is committed.
```

---

## Phase 4: report, alerts and deployment on the Mac mini

```
## EXECUTION CONTEXT
4A (report, alerts, launchd deployment). Recommended model: Sonnet 5.5 (claude-sonnet-5-5).
4B (README, RUNBOOK, CHANGELOG once 4A is done). Recommended model: Haiku 5.5
(claude-haiku-5-5); it is mechanical writing from finished code. Run 4B as its own session.
Tradeoff: Haiku on 4A risks subtle report arithmetic and launchd mistakes; Sonnet on 4B costs
more for no gain.

## Context
ring-bark-logger captures, detects, reviews and attaches Ring evidence (phases 1 to 3). This
phase produces the dated report and hand-over package for the authorities, the alerting that
makes unattended operation safe, and the production install on the always-on Mac mini.

## Where
~/dev/ring-bark-logger, new branch build/phase-4-ops from the tip of build/phase-3-evidence.
Read BUILD_PLAN.md "Ground rules" and the decision record, then DESIGN.md sections 12, 13 and 14.
For the Mac mini part, ask the owner for access. Do not install anything on the mini without
the owner's go-ahead in the session, and never copy the Ring token to it: the owner logs in
there with rbl auth.

## Files (4A)
- report/{report,charts,csvs,export}.py and tests (reportlab for the PDF, matplotlib for
  charts; pypdf as a dev dependency for tests)
- src/alerts/index.mjs, src/alerts/channels/{ntfy,webhook,smtp,command}.mjs, heartbeat pinger
- src/daemon/main.mjs (alerts wired to every condition in DESIGN 13.3, caffeinate child, pmset
  check, event-loop lag monitor, nightly VACUUM INTO backup, log rotation)
- deploy/launchd/ring-bark-logger.plist.template, deploy/install-macos.sh,
  deploy/uninstall-macos.sh
- bin/rbl.mjs (report, export)
## Files (4B)
- README.md (rewrite for owners), docs/RUNBOOK.md, CHANGELOG.md

## Build (4A)
1. rbl report and rbl export exactly as DESIGN section 12, from confirmed episodes only.
2. Alerts as DESIGN 13.3: channels, dedupe by key, repeat every 6 hours, resolved notices,
   dead-man heartbeat; alert text carries counts and states only.
3. launchd and sleep as DESIGN 13.4. The install script takes --dry-run and prints every action;
   it writes the plist with the absolute paths of node, the repo and RBL_HOME.
4. On the Mac mini, with the owner: install dependencies (npm ci, the Python 3.12 venv, the
   models), the owner runs rbl auth, install the LaunchAgent, then a 24-hour soak. The
   development MacBook must not run a capture against the same camera during the soak.

## Acceptance tests
- Report on a fixture database (confirmed episodes across midnight and both DST changes, some
  bridging a gap, rejected and pending ones that must not count): every summary number equals a
  hand-computed expected value in the test; CSV headers and row counts are right; the PDF's
  extracted text contains the expected totals and none of the words "nuisance", "excessive",
  "unreasonable", "violation" or "illegal".
- Export: shasum -a 256 -c SHA256SUMS passes; README.txt is present; --no-ring-clips leaves out
  every MP4.
- Alerts: dedupe, repeat and resolve with a fake clock; each channel against a fake server; no
  alert contains a file path or episode time.
- launchd: plutil -lint passes on the generated plist; install and uninstall --dry-run print the
  expected actions.
- Sleep: the caffeinate child is tied to the daemon pid; a mocked pmset with sleep enabled raises
  the warning.
- Backup: the VACUUM INTO copy opens and passes PRAGMA integrity_check.
Live on the Mac mini: a 24-hour soak with coverage of at least 98% (Ring-side outages recorded
as such), total memory of daemon and worker under 500 MB, at most one notification per alert key
per 6 hours, a daily manifest written, rbl verify clean, and a report generated for the soak day.
Then a reboot (the owner restarts the mini): the daemon is back within 2 minutes of login and the
outage is recorded as process_down.

## Done when
4A: tests pass, the soak and reboot are recorded in BUILD_LOG.md, the branch is committed, and
the owner has been told how to remove the development login from Ring's Control Center.
4B: README.md explains setup for any owner of a wired Ring camera (requirements, rbl auth,
config, review, report, the unofficial-API and local-law cautions); RUNBOOK.md covers renewing
the login, what each alert means and what to do, moving storage, producing a hand-over package,
and uninstalling; CHANGELOG.md has a 0.1.0 entry. Commit on the same branch.
```

---

## Decision record

Filled in by the owner (or a session on the owner's behalf) at the decision gate. Phases 3 and 4
read it.

| Decision | Choice | Date |
|---|---|---|
| Upload measurement result (configs A to D) and whether acceptable | | |
| 24/7 Recording on the front camera: on or off | On since 2026-11-10; final answer waits on the upload figure | |
| Clip backends to enable, in order | `ring247-api`, then `manual` (P4 passed) | 2026-11-11 |
| Register a Ring developer Private App (only if P4 failed and 24/7 stays on) | Not needed (P4 passed) | 2026-11-11 |
| Detect on the front camera only | Recommended yes (24/7 is on that camera only); awaiting owner | |
| Review page port and binding | | |
| Accept about 48 Live View entries a day in Ring's history | | |
| Alert channel(s) and dead-man heartbeat URL | | |

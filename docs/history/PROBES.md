> **Historical.** Ring was dropped from this project in phase 3A (2026-11-16); audio now comes from a local RTSP camera. This file records what was learned while Ring was the source.

# Probe results

Measured 2026-11-10 and 2026-11-11 on the owner's account, front camera. Raw results are kept in
`RBL_HOME/probes/` (outside the repository); this file holds sanitised summaries only: no ids,
camera names, URLs with signatures or tokens. See `BUILD_PLAN.md` (in this folder) Revision 2 for what each result
changed. Probes P2, P4 and P5 were run in the design pass and are recorded here, not rerun. P1 is
dropped (see below).

| Probe | Verdict | One line |
|---|---|---|
| P0 | fail | Two tap-only sessions (no ffmpeg) ended on their own after 106 s and 166 s, with no close message, so "audio flows to the 30-minute cap without `startTranscoding`" was not shown; capture keeps `startTranscoding` (ffmpeg writes the chunks). |
| P1 | dropped | Not run: timing-correct capture (Ogg writer, time map) is not built, so RTP-timestamp behaviour no longer matters. |
| P2 | pass | `getEvents` returns Ring's bark alerts. |
| P3 | fail | No Live View recording could be fetched: the recording call returned "Url not found" for the 4 oldest of 8 Live View events although each said `ready`; `liveview` backend stays disabled. |
| P4 | pass | The OAuth token lists 24/7 footage and exports any window with sound. |
| P5 | fail | No smaller export exists; `file_type` is ignored. |
| P6 | pass | Two concurrent sessions on one camera both delivered audio for 2 minutes; neither was closed. |
| P7 | pass (coarse) | The 1-minute export (59.2 s, 51 MB) holds the marker inside the loudest bark burst; across 3 clips the burst starts 2 to 4 s before the marker time, so no offset beyond a few seconds is visible at the classifier's resolution. |
| P8 | unclear | Session lifetime, two cameras at once (front 24/7 on, back 24/7 off): the first drop hit both within 2 s; afterwards the back camera reached the 30-minute cap and the front did not. Not enough to confirm that 24/7 shortens sessions. |

## P0: does audio flow to the 30-minute cap without `startTranscoding`?

- **Question.** Does audio keep flowing to Ring's 30-minute cap when the session is only tapped
  (`onAudioRtp`) and `startTranscoding` is never called?
- **Method.** `rbl probe p0`: one tap-only session (audio-only `stream_options` at +1 s and +5 s),
  asked to run 31 minutes; run twice (2026-11-11).
- **Numbers.** Attempt 1: first audio after 1.9 s, 887 packets, the last at 62 s, the session ended
  at 106 s (44 s after the last packet). Attempt 2: 2606 packets, longest gap 3.7 s, the session
  ended at 166 s. Neither received a close message, and neither reached 30:00. Sessions with
  ffmpeg attached (the daemon runs below) also ended on their own, with no close message, after 97 s
  to 541 s (one of 546 s was stopped by us), so the early ends are not clearly caused by the missing
  transcoder: they look like Ring ending calls in quiet periods. A session that goes silent for
  about a minute or more seems to be ended by Ring.
- **Verdict.** Fail (not shown). DESIGN fallback applied: `startTranscoding` stays in the capture
  path. Separately, the 30-minute cap (`answered_timeout`, code 10) was not observed in this
  phase, because no session lasted that long; the `session_cap` classification is covered by a
  scripted test only.

## P1: RTP timestamps, sequence continuity and RTCP during silence

Dropped by Revision 2. The capture is the spike's approach (ffmpeg writes 60 s FLAC chunks) with
wall-clock start and end of each chunk recorded, and the reported times come from Ring's 24/7
clip. Liveness therefore uses the "RTCP not verified" branch of DESIGN 6.2: silence of up to
`silent_max_unverified_s` (120 s) with the session up counts as `silent` and is marked
unverified; longer silence closes the session as a `stall`.

## P2: which call returns Ring's "Dog Barking" events?

- **Question.** Which Ring call lists the "Dog Barking" markers?
- **Method.** `getEvents` for the last 24 to 72 hours (design pass 2026-11-10/11), then re-checked
  while building the marker log.
- **Result.** `getEvents` returns them as `kind: motion`, `event_type: motion`, with
  `cv_properties.detection_type: "dog_bark"`. The marker time is in
  `cv_properties.detection_types[].verified_timestamps` (epoch ms), not at the top level of the
  event. The event id is `ding_id_str` (also `event_id`); there is no `id` field. Over 72 hours the
  front camera had 10 bark markers among 100 events. A marker's `created_at` is about 4 to 5 s
  before the verified time in the examples seen.
- **Sensitive fields.** Each event also carries the camera's GPS placement, `last_location`, owner
  and device ids. `src/ring/markers.mjs` keeps a whitelist of fields and drops everything else
  before storing; a test asserts that none of those fields survive.
- **Verdict.** Pass. DESIGN fallback not needed.

## P4: does the OAuth token work on the timeline and download calls?

- **Result.** Pass (design pass 2026-11-11). Listing:
  `GET api.ring.com/evm/v2/timeline/24/devices/{id}?start_time=<ISO>&end_time=<ISO>&order=ASC&visualizations=cloud,local,footage`
  with `Authorization: Bearer` and `X-API-VERSION: 1`; items have schema `CloudMedia` (with
  `is24x7`), `Event`, `Footage` or `Gap`. Export: `PUT api.ring.com/share_service/v3/downloads`,
  then `POST` on the same URL with the same body until `result_url` is set; body
  `{"device_id": "<id as a STRING>", "file_type": "VIDEO", "start_timestamp": <epoch ms>, "end_timestamp": <epoch ms>}`.
  A numeric `device_id` or ISO times return 400.
- **Numbers.** 1 minute ready in 3 to 6 s, 10 minutes in 20 s, 60 minutes in 78 s. MP4, H.264
  2688x1520 plus AAC 16 kHz mono; 4.7 to 14 MB a minute in the design pass (393 MB for 60 minutes).
  `result_url` is a presigned S3 link: HEAD returns 403, `Range: bytes=0-0` returns the size.
  Timeline item URLs are not usable as footage (a `CloudMedia` item spans hours but its `url`
  serves about 2 minutes); use the export call. `getPeriodicalFootage` returns 405.
- **Audio.** Continuous in the files checked: no packet gaps, no silence-suppression holes.
- **Verdict.** Pass. Backend `ring247-api` as designed. See P7 for the size actually seen in the
  build session.

## P5: is there a smaller export with audio?

- **Result.** Fail. `file_type` is ignored (every value tried returned the same file). Audio is
  3.6% of the bytes but interleaved in thousands of runs, so an audio-only range fetch is not
  practical.
- **Verdict.** Fail. Download-based detection stays out; live audio remains the detector.

## P3: do Live View recordings carry audio and cover the session?

- **Question.** Do the Live View recordings Ring makes of our sessions carry audio and cover the
  session, so that the `liveview` backend can supply evidence when 24/7 is off?
- **Method.** `getEvents` for 3 days gave 8 Live View (`on_demand`) events, all from 2026-11-10
  (before and just after 24/7 was turned on). The recording call
  `GET /clients_api/dings/{id}/recording?disable_redirect=true` was made for the 4 oldest, through
  the allowlist, stopping at the first success (limit: one download). Nothing was downloaded.
- **Numbers.** Every event reported `recording_status: ready`. All 4 calls returned HTTP 404
  "Url not found". The design pass saw "Source video not available" on one call.
- **Verdict.** Fail. With this token the recording URL of a Live View event is not available, so
  whether such a recording carries audio could not be tested. DESIGN fallback: `liveview` backend
  disabled; evidence comes from `ring247-api` (24/7 on) or `manual`. If 24/7 is later turned off,
  retry once against a fresh Live View event before relying on this conclusion; events from the
  first minutes of 2026-11-10, before 24/7 was enabled, were among those tried.

## P6: can two live sessions run on one camera at once?

- **Question.** Can a second live session run on a camera while one is open (overlap handover at
  the 30-minute cap)?
- **Method.** Tap-only sessions (`startLiveCall`, packets counted, no ffmpeg). The second opened
  20 s after the first; both ran about 2 minutes.
- **Numbers.** First session 2547 audio packets over 150 s, longest gap 0.84 s, no close message.
  Second session 2002 audio packets over 120 s, longest gap 0.77 s. Both also received a small
  number of video packets (115 and 452) although `stream_options` asked for audio only.
- **Verdict.** Pass: two sessions coexist. Overlap handover (DESIGN 6.3) is possible but not built
  in this phase (`overlap_handover` stays off); it would save the roughly 5 s gap at each cap.

## P7: where is a Ring bark marker inside a 1-minute export?

- **Question.** Where does a Ring bark marker fall inside an export, and what is the offset
  between the requested start time and the audio?
- **Method.** One export of 60 s starting 30 s before the marker's `verified_timestamps` time of
  the newest marker older than 2 hours (the marker should sit at 30 s), downloaded to disk, then
  `ffprobe` and the YAMNet classifier on the local file. The two 3-minute marker clips of the
  acceptance run (marker at 60 s) give two more points; no extra download.
- **Numbers.** The 1-minute export lasted 59.2 s (0.8 s short of the 60 s asked), 51 MB (about
  51 MB a minute in daylight, against the 4.7 to 14 MB a minute of the design pass; the planning
  figure in config is raised to 50 MB a minute until more is known), MP4 H.264 2688x1520 and AAC.
  Classifier segments at 19.2 to 20.2, 23.0 to 24.0, **25.9 to 34.1** (peak 0.89), 36.0 to 38.9,
  41.8 to 43.2 and 47.5 to 49.9 s. The marker (30 s) lies inside the strongest segment, 4.1 s after
  its start. In the 3-minute clips (marker at 60 s) the segments containing it are 58.1 to 70.6 s
  (2 s after its start) and 56.2 to 64.3 s (3.8 s after its start). Ring's `created_at` is about
  4.7 s earlier than its verified time in the events seen.
- **Reading.** The classifier's frames are 0.975 s long every 0.48 s and segments merge across
  gaps, so this only shows that the marker and the loudest burst coincide to within a few
  seconds: the export starts where it was asked to start, to that resolution. It does not give a
  precise offset. A finer figure needs the cross-correlation of phase 3 or a known click.
- **Verdict.** Pass at coarse resolution; precise offset not measured.

## P8: why do live sessions end early?

- **Question.** Does 24/7 Recording on a camera shorten its live sessions? (The spike, before 24/7
  was on, held sessions to the 30-minute cap; later daemon runs on the front camera saw drops after
  97 to 541 s.)
- **Method.** One daemon process captured both cameras at the same time for 41 minutes
  (2026-11-11, 17:55 to 18:36 UTC; front 24/7 on, back 24/7 off). Per-session records in the
  database; the end of each call logged with peer-connection states and the number of ffmpeg
  children alive.
- **Numbers, front camera (24/7 on).** 4 sessions: 218 s (ring_drop), 63 s (ring_drop), 1233 s
  (ring_drop), 838 s (stopped by us). First audio 2.0 to 3.9 s after opening. Coverage 95.0%
  (not listening: 94 s drops, 14 s waiting for first audio, 16 s start-up).
- **Numbers, back camera (24/7 off).** 3 sessions: 219 s (ring_drop), 1801 s (the 30-minute cap; no
  close message arrived, so it was first labelled ring_drop), 346 s (stopped by us). First audio
  2.0 to 4.0 s. Coverage 95.8%.
- **Coincidence.** The first drops ended at 218 s and 219 s after start, 2 s apart (the same
  moment on both cameras). The front camera's two later drops (63 s, 1233 s) had no counterpart on
  the back camera.
- **Own-code check.** Compared with the spike: same `stream_options` messages at +1 s and +5 s,
  same `startTranscoding` call (only the output differs: a segment muxer instead of one file),
  library ping every 5 s unchanged, and no watchdog that kills quiet sessions (the spike's stopped
  after 15 s of silence, ours after 120 s). At each end the peer connection went to `closed`
  with no `close` message and the ffmpeg children were still alive, so ffmpeg exiting is not the cause and
  nothing in our code ends a call. Two defects of ours were found and fixed, neither of which ends
  sessions: (1) waiting for ffmpeg to finish the last chunk delayed each reconnect by up to a minute
  (the final flush now runs in the background); (2) a session of 1790 s or more with no close
  message is now labelled `session_cap`. No before/after rerun was made, since neither changes
  how long Ring keeps a call open; a 100 s smoke run after the changes registered 3 chunks, all
  matching `shasum`.
- **Verdict.** Unclear. A drop that hits both cameras at once points at the account or Ring's
  service, not at 24/7. The front camera lost sessions at 63 s and 1233 s while the back camera
  reached the cap, which fits the hypothesis, but it is one back-camera session against four front
  ones, within one 41-minute window. A test that turns 24/7 off for the front camera (the owner's
  call) would settle it.

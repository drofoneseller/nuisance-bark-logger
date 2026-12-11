> **Historical.** Ring was dropped from this project in phase 3A (2026-11-16); audio now comes from a local RTSP camera. This file records what was learned while Ring was the source.

# Spike findings (2026-11-10)

Question: can a Mac pull usable audio more or less continuously from wired Ring floodlight cameras
(through Ring's cloud, using `ring-client-api` 14.3.0), and can a local classifier pick out dog barking?

Setup: two wired `floodlight_pro` cameras ("A" = front, "B" = back), Apple Silicon Mac, Node 22, ffmpeg 8.1.
Runs: a 3-minute audio-only test and a default-mode control, a 10-minute capture while a dog was barking,
then 60-minute run B (stopped at 21 min), 40-minute run C (both cameras started together) and 40-minute
run D (camera B started 8 minutes after A). About 2.5 hours of live capture in total.

## Verdict: GO, with conditions

Audio-only live view works, is cheap, and the classifier hears the dog on both cameras. Coverage was 99.4
to 99.8% in the clean runs. Main risk: Ring sometimes drops sessions for reasons it does not state, and in
one run (B) all reconnects failed silently for more than 10 minutes. The design must treat gaps as normal
and record them as such. See "Risks".

## Measurements

| Item | Result |
|---|---|
| Audio-only session negotiable | Yes. After the answer, send `stream_options {audio_enabled:true, video_enabled:false}`. A 0.3 to 0.6 s video burst (4 to 6 Mbit/s) arrives first, then about 0 |
| Default mode (control) | About 1.4 Mbit/s video plus about 50 kbit/s audio, about 470 GB/month per camera |
| Audio-only upload | 47 to 56 kbit/s per camera, 15 to 18 GB/month per camera, about 31 to 36 GB/month for two |
| Codec | Opus 48 kHz (transcoded here to 16 kHz mono FLAC). Spectrograms show bark energy up to 8 kHz |
| Time to first audio | 1.0 to 2.6 s normally, 4 to 7 s in some reconnects |
| Ring hard cap | 30:00 per session, explicit close `{code:10, text:"answered_timeout"}`; audio resumed after 4.8 to 5.6 s (run C) |
| Other drops | Run B at about 16.5 min and run D at about 16 min / 7.7 min: both cameras dropped within 10 s of each other, with no close reason |
| Recovery from those drops | Run D: 11 and 16 s. Run B: six consecutive reconnects per camera opened but delivered no audio within 25 s, 4+ min; a fresh session about 7 minutes later worked immediately |
| Coverage, single camera | Run C 99.5 to 99.7%; run D 98.9 to 99.4% |
| Coverage, merged (any camera) | Run C 99.8% (longest gap 4.3 s); run D staggered 99.5% (longest gap 8.6 s) |
| HTTP errors / throttling | None. No 401, 403 or 429 anywhere; token rotation handled and persisted |
| CPU / memory (capture) | Node about 3.5 to 4.1% of one core, peak 105 to 131 MB (brief start-up spike to 80%); each ffmpeg about 0.5 to 0.7% and 22 MB |
| Classifier (YAMNet TFLite, CPU) | 20 minutes of audio in 2.4 s, 130 MB |

## Do both cameras hear the dog?

Yes. In the 10-minute capture every barking episode on one camera overlapped one on the other. In run C a
long barking period (about 2 minutes) was seen on both. Camera A (front) is more sensitive: 19 segments to
camera B's 8, and camera B's average level is about 9 dB lower. Distant barking at camera B may fall below the
detector threshold; not tested with a known-distance source.

## Staggering the two cameras

Run D started B eight minutes after A. Both still dropped within 8 seconds of each other, so the unexplained
drops are not per-camera timers. Staggering does not help against them. It helps only against the 30-minute
cap, where the gap is already about 5 s. Combined coverage was no better than the synchronized run.
If gap-proofing matters, a second, independent source (RTSP, USB mic) would help more than a second Ring
camera.

## Ring's own recording while a session is open

Undetermined. Each live session shows up in the camera's Ring history as an `on_demand` event (one per
session, including failed ones). Only two motion events occurred in the window and both fell outside open
sessions, so no test happened. The API also returns no recording status. The account-level
`hadSubscription` flag on events is true, while the per-camera `subscribed` flag reads false for every
camera, so the per-camera flag is not reliable. Tier (Standard vs Premium) is not exposed.

## Audio quality caveats

- Ring applies silence suppression (DTX). Packets stop in quiet stretches, with gaps of 2 to 23 s inside a
  session. The FLAC is therefore shorter than wall time: camera B was about 18 s short over 10 minutes.
  Bark timestamps derived from file offsets drift. Two ffmpeg attempts to fill the gaps produced truncated
  files and were reverted. The full build must keep an explicit packet-arrival-to-sample map.
- Spectrograms show abrupt dark stretches consistent with noise gating. Barks themselves come through as
  broadband vertical streaks.
- Camera B's level is low (about -42 to -48 dBFS RMS vs -32 for camera A).

## Classifier

YAMNet (Apache-2.0 TFLite) with Dog, Bark, Yip, Howl, Bow-wow, Growling and Whimper classes, threshold 0.3.
It flagged the audible barking bursts on both cameras with peak scores 0.7 to 0.89. Isolated segments with
scores 0.33 to 0.5 whose top class is "Animal" are suspected false positives; I could not verify by ear.
No ground-truth labelling was done, so no precision or recall number exists.

## Risks

1. Unexplained correlated drops and one multi-minute reconnect failure. Needs a watchdog, patient backoff
   (5, 15, 30, 60 s), and an explicit "no coverage" record rather than assuming continuity.
2. Unofficial API: no support, single maintainer, Ring can change or block it. A 2FA login is needed.
3. Timestamp accuracy (DTX) must be solved before the log can be presented as evidence.
4. Ring history gets an `on_demand` entry per session, about 48 per camera per day at the 30-minute cap.

## Design notes

- If coverage is stitched from several sources, the log must record which camera covered each span, and
  episode durations must be computed on the merged timeline, not per camera.
- `summarize` already prints a merged-coverage figure and a per-span camera list.

## Always-on headless machine

- Prevent sleep (`caffeinate`, or `pmset` / Energy settings), and run under `launchd` for start at boot and restart on exit.
- Run exactly one capture process per Ring token. Ring rotates refresh tokens on use; a second process or a
  second machine sharing the token invalidates the other. Token writes here are atomic and mode 600.
- If the token becomes invalid, a human must re-run `npm run auth` (needs a TTY and a 2FA code). The service
  should alert rather than loop.
- Network changes while unattended are a candidate cause of the correlated drops; not confirmed.

## Could an ordinary Ring owner run this?

Setup is developer-grade: Node, Python, ffmpeg, a command-line login with 2FA, a manual model download.
Only wired cameras are sensible (a battery camera would be drained by continuous live view). The unofficial
API and Ring's terms are the main non-technical blockers. No throttling was seen at this usage level.
Not tested: Windows, a free (no-subscription) account, multiple simultaneous viewers.

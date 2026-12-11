# Nuisance Bark Logger

A neighbour's dogs barked for hours a day. We wanted a record nobody could argue with: every barking episode with
its date, time, length and the sound itself, kept automatically, around the clock, without anyone sitting by a
window with a notebook.

This is the tool we built for that. One outdoor camera with a microphone listens. A small computer on the same
network records the sound, finds the barking with an open sound-recognition model, and keeps a dated log you can
listen to, count, print and hand to whoever enforces the noise rule where you live. The recordings stay on your own
computer. There is no cloud service, no account and no subscription.

It ran at our house for three weeks and logged 656 episodes. In the end we never filed anything: the owner talked to
the neighbour, and the dogs went quiet. We are publishing it because the approach works and because the hard parts,
which were choosing hardware and finding out what actually separates barking from a passing truck, are already done.

**Start with these, in this order:**

1. [docs/OUR-STORY.md](docs/OUR-STORY.md): what we tried, what failed, what we measured and how it ended.
2. [docs/CHECK-YOUR-RULES.md](docs/CHECK-YOUR-RULES.md): the rule we were working under, and how to find and read
   your own, with a prompt you can give an AI assistant.
3. [docs/HARDWARE.md](docs/HARDWARE.md): the exact camera we bought, what any other camera must be able to do, and
   why the logger runs on a second computer and not the one you use every day.
4. [docs/DEPLOY.md](docs/DEPLOY.md): step-by-step installation on a Mac that stays on.

The rest of this page is the reference: how it works, every command and every setting.

## What you need

- A camera with a microphone that serves **RTSP** on your own network, wired if at all possible. Details and the
  one we used are in [docs/HARDWARE.md](docs/HARDWARE.md).
- A computer that is always on, on the same network, on a cable. We used a Mac mini; the logger takes about one
  percent of one processor core and under 1 GB of memory, so almost anything will do. macOS is what we ran and
  tested. Linux should work for everything except the background-service scripts in `deploy/`, which are for macOS.
- Node 22.13 or newer, Python 3.10 or newer, and `ffmpeg`.
- An hour or two, and some comfort with a terminal, or an AI assistant that has it (next section).

## Have an AI assistant set it up with you

This was built by one person working with AI coding assistants, and it shows: it is configured for one house, one
camera and one county. Yours will differ in the camera's address and stream path, your time zone and location, how
your local rule is worded, and what the person you report to wants to see.

You do not need to work that out alone. Clone this repository, open it in the AI coding tool you like (Claude Code,
Codex, Cursor or any other that can read files and run commands), and give it something like this:

```text
This repository is Nuisance Bark Logger, a tool that records a camera's microphone, detects dog
barking and keeps a dated evidence log. I want to run it at my home. Read README.md and everything
under docs/ first, then help me step by step. Do not skip ahead, and ask me before changing anything
outside this folder.

My situation:
- The computer it will run on: [make, model, operating system; is it always on?]
- My camera: [make and model, or "not bought yet, help me choose using docs/HARDWARE.md"]
- Where I live: [city or county, state or country]
- Who I would report barking to, if I know: [animal control, police, sheriff, landlord, HOA, not sure]

Please:
1. Check this computer has what the logger needs and install what is missing.
2. Help me find my camera's RTSP address and confirm with `rbl source test` that the audio arrives.
   Never ask me to paste the camera password into this chat; I will type it into the tool's own
   prompt myself.
3. Set my time zone and approximate location in the config.
4. Help me find and read the noise or animal rule that applies at my address, using
   docs/CHECK-YOUR-RULES.md, and tell me what the rule means for how the log and report should
   be set up.
5. Install it as a background service and show me how to check each day that it is listening.
6. After a week of recordings, help me listen to a sample, compare my decisions with the automatic
   rule using `rbl autoreview --dry-run`, and adjust the rule to my yard.
```

Two cautions. An AI assistant can be confidently wrong about law, so treat what it tells you about your local rule
as a starting point and read the rule yourself. And keep your camera password out of the conversation: the logger
asks for it directly and stores it in a protected file.

## What this is not

- **Not legal advice.** We are not lawyers. Laws on noise, on dogs and on recording differ from place to place.
- **Not proof by itself.** It produces an honest, checkable record. Whether that is enough is up to whoever
  enforces your rule.
- **Not a dog identifier.** It hears barking; it cannot tell you whose dog it was. The video kept around each
  episode and your own ears do that.
- **Not tuned for your yard.** The numbers in our story come from one microphone, one distance and one set of
  dogs. Yours need checking against your own ears, and the tool has a command for that.
- **Not supported.** It is shared as it is. Use it, change it, improve it; we make no promise to answer questions
  or fix things.

A word on privacy, yours and your neighbours': a microphone that hears dogs also hears people. Point the camera at
your own property, keep the recordings to yourself, and share only the short clips of barking. In many places the
law treats recording a conversation very differently from recording a noise. Check before you start.

## How it works

1. `rbl daemon` runs one `ffmpeg` per camera, reading only the audio over RTSP/TCP, and writes
   60 s FLAC chunks at the stream's own sample rate (8 kHz for the usual G.711 cameras). The chunks are
   hashed, write-once, and stamped with wall-clock start and end from this computer's clock.
2. A Python worker scores the audio with YAMNet (resampled to 16 kHz in memory only), groups barking into
   episodes, estimates the number of barks and renders an excerpt and spectrogram per episode.
3. You review episodes on a local page (`http://127.0.0.1:8765/`): listen, then Confirm, Reject or Unsure.
   Decisions are append-only.
4. Coverage is recorded too: every moment is `listening` or `not_listening` (with a reason), so a quiet
   night can be told apart from a camera that was off.

## Requirements in detail

- macOS or Linux, Node 22.13 or newer, Python 3.10+, `ffmpeg` and `ffprobe` on PATH (`brew install ffmpeg`)
- A camera that serves RTSP with audio. Tested design: H.264 video plus G.711 (u-law or a-law) 8 kHz mono
  audio, Basic authentication. The camera must be powered and reachable from this computer.

## Setup

```bash
npm install
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
mkdir -p models
# YAMNet TFLite model (Apache-2.0) and its class map (about 4 MB, not in git):
curl -L -o models/yamnet.tar.gz "https://www.kaggle.com/api/v1/models/google/yamnet/tfLite/classification-tflite/1/download"
tar -xzf models/yamnet.tar.gz -C models && mv models/1.tflite models/yamnet.tflite && rm models/yamnet.tar.gz
curl -L -o models/yamnet_class_map.csv https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv
```

State lives outside the repository in `RBL_HOME` (default `~/Library/Application Support/nuisance-bark-logger` on
macOS, `~/.local/state/nuisance-bark-logger` elsewhere): `config.json`, the database, media, logs and `secrets/`.
(An installation from before the rename keeps using its `ring-bark-logger` folder; the logger looks for it when the
new one does not exist.)

### Add a camera

1. Put the camera in `RBL_HOME/config.json` (see `config.example.json`). The URL has no credentials in it:

   ```json
   { "sources": [ { "id": "yard", "kind": "rtsp", "label": "Yard camera",
                    "url": "rtsp://CAMERA-ADDRESS:554/live/0/MAIN", "username": "admin" } ] }
   ```

   `id` is 1 to 32 characters of `a-z 0-9 - _`. Use the sub stream path (often `/live/0/SUB`) if the main
   stream is heavy; only the audio is read either way.
2. Type the password (not shown, not stored anywhere but `RBL_HOME/secrets/rtsp-<id>`, mode 600):

   ```bash
   node bin/rbl.mjs source set-password yard
   ```

3. Check the stream. This records 30 s without storing anything and prints codec, sample rate, level
   (RMS and peak in dBFS) and whether the audio packets arrived continuously:

   ```bash
   node bin/rbl.mjs source test yard
   ```

4. Run it:

   ```bash
   node bin/rbl.mjs daemon
   ```

## Commands

```
rbl source list                    cameras and whether a password is set
rbl source set-password <id>       type the password (hidden); written to secrets/rtsp-<id>
rbl source test <id> [--seconds N] record 30 s, print codec, rate, level, continuity
rbl status                         sources, lock, last run, coverage, file counts
rbl daemon                         capture, classify, serve the review page (127.0.0.1:8765)
rbl review                         serve only the review page
rbl review --hash-password         password hash for binding the page off loopback
rbl prune [--dry-run]              retention: pin evidence, delete expired buffer audio
rbl report --from D --to D [--out dir]   printable report: report.html, report.pdf (if Chrome is found), episodes.csv, manifest.json
rbl manifest --from D --to D [--out dir] only the evidence manifest (every confirmed episode, its files and SHA-256 hashes)
rbl verify <manifest.json> [--root dir]  re-hash the files in a manifest; exit code 1 on any mismatch or missing file
rbl voices list                    the groups of barks that sound alike ("voices")
rbl voices name <id> <name...>     name a voice, for example: rbl voices name 2 big dog, deep bark
rbl voices merge <from> <into>     two voices are one dog
rbl voices split <id> [--bark 12,15]  move some barks out into a new voice (no --bark: divide the voice in two)
rbl voices run                     group new barks now (the worker also does this as barks pile up)
```

`npm test` runs the Node tests (they use a throwaway RTSP server on loopback and a temporary `RBL_HOME`);
`.venv/bin/python -m pytest classify/tests` runs the classifier tests.

## Report and evidence

Review the episodes first (only episodes you confirmed are counted), then:

```bash
node bin/rbl.mjs report --from 2026-11-01 --to 2026-11-30
```

`--from` and `--to` are local dates (both days included) in the configured timezone. The report goes to a new
folder under `RBL_HOME/reports/` (or `--out`): `report.html` (self-contained, made for printing on US Letter, readable
without scripts), `report.pdf` when a headless Chrome, Chromium or Edge is installed (set `RBL_CHROME` to its path if it is
not found; without one, open the HTML and print it), `episodes.csv`, `manifest.json` and `SHA256SUMS`. The pages are: a
summary (period, listening coverage and gaps, episodes, barking time, estimated barks, nights with barking, longest episode,
worst day), a calendar of barking by day, barking by hour of day, a day-by-day table, barking by dog (only when you have
named voices), the episode log with spectrograms of the longest episodes, a plain-language method page, and the manifest hash.
Optional lines for the title page go in your `config.json` (never in git): `"report": { "title": "", "location": "", "prepared_by": "" }`.

The manifest lists every confirmed episode with its audio chunks, excerpt and spectrogram, the SHA-256 and size of each,
times, source id and software version, plus a hash of the manifest itself (the SHA-256 of its canonical JSON without the
`manifest_sha256` field). `rbl verify manifest.json` re-hashes the files and reports anything changed or missing. Audio of
confirmed episodes is pinned as evidence and the pruner never deletes it.

### Which dog? (voices)

The worker measures every bark (pitch, tone, length, spacing, a YAMNet embedding of the bark alone) and groups barks that sound
alike into *voices*, without being told how many dogs there are; barks that fit no group stay unassigned. This is a help for
you, not an identification. Open the review page, tab **Dogs**: listen to the examples of each voice, type a name
("big dog, deep bark"), merge voices that are one dog, and split off barks that do not belong. Or use `rbl voices ...` above.
Voice numbers are never reused, named voices keep their barks when new data arrives, and barks you moved yourself are never
moved by the program. When at least one named voice has barks in the period, the report gets a per-dog section and a dog
column. Accuracy on real dogs is unknown until real recordings exist; see `docs/BUILD_LOG.md` (phase 3B).

## Passwords and privacy

The camera password is read from `secrets/rtsp-<id>` when a session starts. It is never in the config, the
database, the logs or git. `ffmpeg` can only take it inside the RTSP URL, so while `ffmpeg` runs the URL
(with the percent-encoded password) is in its argument list, which any process of the same user can see with
`ps`; run the logger on a machine only you use. Everything `ffmpeg` prints is scrubbed before it is logged
or stored. Keep the camera on its own network segment; RTSP with Basic authentication is not encrypted.

## Notes on 8 kHz audio

G.711 cameras only offer 8 kHz audio, so everything above 4 kHz is missing and the classifier works from
the telephone band. Chunks and excerpts keep the camera's rate (nothing is upsampled in storage); the
worker resamples to 16 kHz in memory for YAMNet, and the bark counter stops at 3.6 kHz. Mount the camera
and check a few real barks before relying on the numbers.

## Layout

- `src/sources/rtsp.mjs` the RTSP source (ffmpeg, watchdog, test); `src/capture/` chunks, sessions, coverage, runner
- `src/evidence/` manifest and verify; `src/report/` the report (data, charts, HTML, CSV, PDF); `src/voices/` voice actions; `src/daemon/` daemon, classifier supervisor, pruner; `src/ui/` review page and API; `src/cli/`, `bin/rbl.mjs`
- `classify/` Python worker, episodes, onsets, voices (per-dog grouping), excerpt renderer, `classify/tools/` validation and demo scripts; `db/migrations/` schema
- `docs/BUILD_LOG.md` what was built when; `docs/history/` the original design documents and the cloud-camera era

Nothing personal is committed: `config.json`, `models/` and `.venv/` are gitignored, and no camera name,
address or credential appears in the code.

## Dependency licenses

| Dependency | License |
|---|---|
| ffmpeg (external program, not bundled) | LGPL or GPL depending on build; Homebrew's is GPL. Invoked as a subprocess only |
| ai-edge-litert | Apache-2.0 |
| numpy | BSD-3-Clause (plus bundled permissive components) |
| tzdata | Apache-2.0 |
| YAMNet model + class map (Google) | Apache-2.0 |

The Node side has no runtime dependencies (built-in `node:sqlite`, `node:net`, and so on). Choose this
project's own license before release; none is set yet.

## What is kept, and for how long

Audio is stored as lossless FLAC at the camera's own sample rate, in one-minute files. Every file has its start and
end time and a SHA-256 hash in the database. The pruner runs in the daemon (`rbl prune --dry-run` shows what it would do).

| What | Kept for | Setting |
| --- | --- | --- |
| Audio with no barking | 24 hours | `retention.buffer_hours` |
| Audio of an episode waiting for review (plus one minute either side) | 30 days after it ended, then the episode expires | `retention.unreviewed_days` (0 = never expire) |
| Audio of a rejected episode | 7 days after the decision | `retention.rejected_grace_days` |
| Audio of a confirmed episode | until you delete it: it is the evidence behind the report | |

| Video (optional) with no barking | 2 hours | `video.buffer_hours` |
| Video overlapping an episode | 30 days at most, confirmed or not | `video.keep_days` |

Video is off by default. With `"video": { "enabled": true }` in `config.json`, the same ffmpeg copies the camera's
video stream (no re-encoding, so almost no CPU) into one-minute MP4 files. The review page shows the minutes that
overlap an episode. Video is an aid for seeing which dog it was; the audio stays the evidence, and video is not
part of the manifest or the report. Set `"codec_tag": "hvc1"` if the camera sends H.265, so the files play in Safari.
Budget about 20 MB per minute for a 5 MP stream.

A group of detections that never scored confidently (peak under `classifier.review_min_peak`) and has fewer than
`episodes.min_hot_frames` frames over the threshold (default 3) does not become an episode. Wind and birds produce such
one-second blips; they stay in the detections table but pin no audio.


## Statistics

The review page has a **Statistics** tab: episodes, minutes of barking, estimated barks, night-time barking, the
longest episode and the worst day, a chart by hour of day, a calendar of minutes per day and a day-by-day table, for
today or the last 7, 30, 90 or 365 days. It uses the same arithmetic and charts as the report. "Everything detected"
counts every episode that has not been rejected, including ones not reviewed yet, so you can watch the picture build
up; "Confirmed only" matches what the report would say. The tab is a view, not evidence: the report and its manifest are.

## Rule reviewer (optional)

Once you have reviewed enough episodes to see a pattern, clear cases can be decided for you. With
`"auto_review": { "enabled": true }` in `config.json`, a pending episode with at most `reject_max_active_s` seconds of
detected barking (default 1.6) is rejected and one with more than `confirm_min_active_s` (default 6) is accepted;
anything in between stays pending for you. The daemon applies it every minute; `rbl autoreview --dry-run` shows
what it would do and how the two limits compare with your own decisions, so set them from that, not from the defaults.
These decisions are recorded with reviewer `rule`. The report says how many episodes you heard and how many the rule
accepted, marks each episode accordingly, and prints the rule's record against your decisions. You can override any
of them on the review page; your decision then replaces the rule's.

To have no review queue at all, set both limits to the same number, for example
`"reject_max_active_s": 4, "confirm_min_active_s": 4`. Every episode is then decided within a minute of ending, the
page hides the Pending and Low confidence tabs and renames the others Counted and Not counted, and the report says the
rule decides which episodes count. Pick the number from `rbl autoreview --dry-run` against your own decisions: a higher
limit counts less noise and leaves out more short real barking, so the totals err low. Episodes not counted lose their
audio after the rejected grace period, like any rejection. `"confirm_min_barks": 2` adds a second condition: an episode
is accepted only if its bark estimate is at least that many, so one long single sound does not count.

## Sharing recordings

Someone outside your household, such as a deputy, may want to hear the recordings for themselves.
`rbl share --from 2026-11-20 --to 2026-12-03` writes a folder holding one plain web page and one short MP3 per counted
episode of that period (use the same dates as the printed report). Each clip runs from 5 seconds before the first bark
to 5 seconds after the last (`--pad-s`), with nothing cut out in between, so the minute of yard sound on either side of
the stored excerpt is not published. The clips are listening copies; beside each one the page shows the SHA-256 of the
original excerpt, which is the file in the evidence manifest. The command uploads nothing.

The folder is ready for [Vercel](https://vercel.com) and carries its own password gate (`middleware.js`), which checks
every request, audio included, against two environment variables you set on the host. They are never written into the
folder, and without them the page serves nothing. From inside the folder:

```
npx vercel link                              # create or pick a project; give it a name that says nothing personal
npx vercel env add PAGE_USER production      # type a user name
npx vercel env add PAGE_PASSWORD production  # type a password; share it by phone or in person, not in the same email as the link
npx vercel deploy --prod
curl -sI https://<your-page>.vercel.app/ | head -1     # must say 401; if it says 200 the gate is not running: remove the deployment
```

Check that last line every time before giving anyone the address. To take the page down, remove the project in the
Vercel dashboard. Any static host works if you put your own password in front of it.

To have the page go up whenever you make a report, set it up once and then add `--publish`:

```
"share": { "days": 7, "publish_command": ["npx", "vercel", "deploy", "--prod", "--yes"], "url": "https://<your-page>.vercel.app" }
```

`rbl report --days 7 --publish` then writes the report for the last seven days, rebuilds the page for the `share.days`
days ending on the report's last day in a folder it reuses (`share-site` in the data folder, so the project link made
by `vercel link` there is kept), uploads it, and asks the page for itself and for one clip without a password. It
prints whether both were refused, and shouts and exits with an error if either was served. Nothing is uploaded unless
you pass `--publish`; `rbl share --publish` uploads without making a report.

## History view

The page opens on **History**: one block per day, newest first. Each has a strip from midnight to midnight with a mark
for every barking episode, the day's totals, and a log listing each episode in time order. Set
`"location": { "lat": 39.74, "lon": -104.99 }` (your own town; north and east positive) in `config.json` and the strip
shades the hours before sunrise and after sunset, the log gains Sunrise and Sunset lines, and the totals split barking
into daylight and dark. It counts confirmed episodes (yours and the rule reviewer's); undecided ones are shown faded and
not counted. Click a mark or a log line to open that episode. The review lists, Dogs, Statistics and Coverage are the
other tabs. This is a view for the screen; the printable report is separate.

Weather is optional and off by default. With `"weather": { "enabled": true, "units": "us" }` (or `"metric"`) and a
location set, the logger asks [Open-Meteo](https://open-meteo.com) once an hour for the past hours at that location,
rounded to two decimals, and keeps them in its own database. Each day then shows the daytime sky, high and low, wind
and precipitation, each log line the temperature at the time, and a small table compares barking per day by kind of
day. These are the service's model values for the area, not measurements at your microphone: an aid for reading the
log, never part of the report. Nothing else is sent anywhere.

## Licence

MIT; see [LICENSE](LICENSE). The YAMNet model is downloaded separately and is licensed by Google under Apache-2.0
(see "Dependency licenses" above). Shared as it is, with no promise of support.

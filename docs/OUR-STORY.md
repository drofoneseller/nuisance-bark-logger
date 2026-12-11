# Our story: what we tried, what we found, how it ended

This is the account of building the logger at one house in rural Colorado in November and December 2026. It is
here so you can skip our mistakes and check our reasoning. Every number comes from our own recordings.

## The problem

Dogs next door barked through much of the day, most days. The security cameras already on the house would save a
clip of under a minute when they noticed, and they noticed roughly one bout in four or five. That is no use for a
complaint. The rule where we live (see [CHECK-YOUR-RULES.md](CHECK-YOUR-RULES.md)) forbids "unreasonable noise" and
gives no number of minutes, so the case rests on showing a pattern: how often, how long, on how many days, with
sound behind every entry.

## First attempt: the cameras we already had

The house had two wired Ring floodlight cameras, and replacing working hardware felt wasteful, so we tried to
listen through them. It half worked, and we dropped it. If you have cloud cameras of any brand, expect the same:

- There is no local stream. The sound has to come through the maker's cloud as a "live view", which is built for
  a person glancing at a phone, not for listening all day. Sessions dropped every few minutes and the audio had
  holes. Our best long test heard about 95 percent of the time.
- Every one of those sessions was saved in the camera's event history as if someone had been watching.
- The alternative, downloading the continuous recording to scan it, measured 4 to 5 MB a minute at night and
  about ten times that in daylight: hundreds of gigabytes a month, on a metered satellite connection.
- The camera's own bark alerts were too sparse to count anything.

The lesson: for evidence you need a camera that hands its stream straight to a computer in your house. That means
**RTSP**, and in practice a camera wired with a network cable.

## What worked: one wired camera and a second computer

We bought one inexpensive PoE camera with a microphone (the exact one is in [HARDWARE.md](HARDWARE.md)), mounted it
on the side of the house facing the dogs, and ran one cable to it. A Mac mini that was already in the house pulls
the camera's stream around the clock.

The design, in order:

1. `ffmpeg` reads the stream and writes the sound as lossless one-minute files. Each file gets a timestamp from
   the computer's clock and a SHA-256 fingerprint, and is never rewritten.
2. A small Python program runs Google's open YAMNet sound model over each minute. YAMNet knows several hundred
   kinds of sound, a dog's bark among them.
3. Barks close together are grouped into an **episode**: barking with gaps of up to a minute is one episode.
4. Each episode gets an excerpt you can play and a picture of the sound.
5. The logger also records when it was *not* listening and why, so a quiet hour can be told apart from a
   deaf one. This matters more than it sounds: a log with silent holes invites the question of what was left out.
6. A page in your browser shows each day, and a printable report with a list of file fingerprints goes to
   whoever needs it.

Since the computer moved onto a network cable and a battery backup, it has listened essentially all of every
day. The only gap in the first eight days was forty seconds when the camera hiccupped.

## Things we expected to be hard, and were not

**Telephone-quality sound is enough.** Our camera only offers audio at 8 kHz, the quality of an old phone line.
The model still finds barking well. Do not pay extra for a camera because of its audio specification.

**Wind.** We expected to need a threshold that rises with the wind. Measured on a windy day with no dogs out,
the model's dog score did not follow the wind at all. Recognising the *kind* of sound, not how loud it is, is what
makes this work. Wind did cause single stray blips, about ten an hour, and requiring three in a row removed them.

**Video costs almost nothing extra.** The same connection can copy the camera's picture to disk without
re-encoding it. We keep a minute or two around each episode, for thirty days, so you can see which dog it was.

## Things that were harder than expected

**A Mac on Wi-Fi is not reliable enough.** It lost the network twice in one afternoon. Use a cable.

**macOS can quietly block a background program from your own network.** The logger reached the camera when
started by hand and got "No route to host" when started as a service. That is the Local Network privacy feature.
If you see it, look under System Settings, Privacy & Security, Local Network.

**The camera's microphone volume.** Ours has a slider. Wind overloads the microphone at any setting, so wind
cannot be used to set it. Leave it near the default and judge it on real barks.

## The finding that matters most: length separates barking from everything else

For the first two weeks the owner listened to episodes and marked each one: barking, not barking, or unsure. That
came to 324 decisions by ear (191 barking, 133 not, and 9 unsure). Then we asked what the software could measure
that agreed with his ears.

Sorted by how many seconds of barking the model detected inside the episode:

| Detected barking | Share that was really barking |
|---|---|
| up to 1.6 s | 4% |
| 1.6 to 2 s | 26% |
| 2 to 3 s | 45% |
| 3 to 4 s | 67% |
| 4 to 5 s | 78% |
| 5 to 6 s | 94% |
| over 6 s | 100% |

Short detections are mostly trucks, doors and other single sounds. Long ones are dogs. We tried everything else
the logger measures (how confident the model was, the average score, the estimated number of barks, the number of
detections) and none of it sorted the doubtful middle better than about two times in three. There was no clever
rule to find. The only real choice was where to draw the line:

| Count an episode if it has more than | Agrees with the owner's ears | Real barking time left out |
|---|---|---|
| 3 s | 91% | 2.9% |
| 4 s | 96% | 4.6% |
| 5 s | 99% | 6.3% |
| 6 s | 100% | 8.6% |

We settled on **more than 3 seconds of detected barking, containing at least two separate barks**. At that
setting about 87 of roughly 7,200 counted barks in the sample were false, and 45 short real episodes were left
out. The two-bark condition changed nothing in our sample; it is there so one long single noise cannot count.

Once that rule was in place, the queue of episodes waiting to be reviewed went away. The owner's view was that a
tool with a to-do list that never empties is not finished, and he was right. The rule now decides every episode
within a minute, you can overrule any of them, and the report says plainly how many episodes a person listened to
and how many the rule decided. Do not let any version of this tool blur that line.

**Use our numbers as a starting point only.** They depend on our microphone, its distance from the dogs and what
else makes noise near us. Listen to a week of your own episodes, then run `rbl autoreview --dry-run`, which prints
the same comparison for your yard. The setting is described under "Rule reviewer" in the README.

## What the log showed

Over the first ten days: barking on ten days out of ten, 374 episodes, about 167 minutes in all, the worst day 37
minutes. It was a daytime pattern, clustered around midday and early evening, with almost nothing at night. By
the sixteenth day there were 656 episodes, 369 of them counted as barking by the rule above.

Minutes per day turned out to be a poor way to say this. Thirteen minutes of barking a day sounds trivial and is
not, because it is spread through the day. What described the experience honestly was **how many clock hours of
the day were interrupted** and **how many mornings, afternoons and evenings were free of barking**. The report
uses those. The logger also stores hourly weather, because the owner suspected the dogs barked more on fine days;
after two weeks the data only half agreed, and it would need a season to say.

## How it ended

We built a report, and a small password-protected web page where a deputy could listen to the clips before
deciding anything. Neither was ever used. With a few weeks of record in hand the owner talked to the neighbour
about it, and the dogs went quiet.

We cannot say what part the log played. Knowing exactly how much, when and how often changes how that conversation
goes: it replaces "your dogs bark all the time" with something specific and calm. That is worth having even if
nobody official ever sees it, and we would suggest that order to anyone: measure first, talk second, report last.

The logger is still running at our house in case things change.

## If you build on this

- Barks are also grouped by how they sound, to tell dogs apart. That part does not work well yet: it produced
  hundreds of groups for a handful of dogs.
- Episodes not counted lose their audio after seven days, so a wrong decision by the rule can only be overruled
  in that week.
- The database still has a few columns and code paths from the cloud-camera era (anything named `ring`). They are
  unused. The notes from that period are in [history/](history/).
- The background-service scripts are for macOS. A systemd unit for Linux would be a welcome addition.

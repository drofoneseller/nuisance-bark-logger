# Hardware: the camera, and the computer it talks to

You need two things: a camera with a microphone that will hand its stream to a computer in your house, and a
computer that stays on. This page says exactly what we used, what to look for if you buy something else, and why
we kept the logger off the computer we use every day.

## The camera we bought

We bought it on Amazon in November 2026. The listing was:

> LVQ 4MP PoE Security Camera Wired IP Bullet Camera with Microphone/Audio

sold under the brand LVQ, Amazon item number (ASIN) `B0HJ873C4H`, at <https://www.amazon.com/dp/B0HJ873C4H>.

It is one of the many inexpensive PoE cameras with a built-in microphone. Sellers list this hardware under many
brand names and change their listings often, so that listing may be gone or may describe a different unit when
you read this. Do not rely on the listing's wording either: ours is sold as 4 MP, and the camera we received
streams a larger picture than that. What identifies the camera is what it reports about itself:

| | |
|---|---|
| Brand and listing | LVQ, Amazon ASIN `B0HJ873C4H` |
| Model it reports over ONVIF | `H4-50POD-V2` |
| Phone app it is sold with | HiEasy (we never installed it) |
| Power and network | One Ethernet cable, PoE |
| Stream | RTSP on port 554, main stream at `/live/0/MAIN`, sub stream at `/live/0/SUB` |
| Picture | 2880 x 1620, H.265 on the main stream |
| Sound | G.711 at 8 kHz, one channel. That is the only audio it offers. |
| Sign-in for the stream | User name and password (RTSP Basic) |
| Settings | A web page on the camera itself, port 80, including a microphone input volume |

It worked on the first try once the password was set, and it has run without attention since. Things to know
about this one in particular:

- You do not need the phone app or any account. Set it up from its web page.
- Its clock was set to the factory's time zone out of the box. The logger does not use the camera's clock, only
  the computer's, but the time stamped onto the video picture will be wrong until you fix it on the camera's
  settings page.
- Its settings page signs you out after a few minutes, and saving a change interrupts the stream for a moment.
- Like many cheap cameras it will try to reach its maker's servers. Blocking it from the internet at your router
  is sensible, and it needs nothing from the internet to work with the logger.

We are not recommending this model over any other. It is simply what we had, and it proves that the cheapest end
of the market is good enough.

## What any other camera must have

**Required**

- **RTSP.** The camera must serve its stream directly on your network, with no cloud in between. If the product
  page does not say "RTSP" or "ONVIF", assume it cannot. Battery cameras and most doorbell and floodlight cameras
  from the big consumer brands cannot.
- **A microphone**, and audio included in the RTSP stream. Some cameras have a microphone for their app but
  leave it out of the stream; look for "audio" in the RTSP or ONVIF part of the specification, or in reviews.
- **A wired connection.** PoE is ideal: one cable carries power and data. You will need a PoE switch or a PoE
  injector if your network does not have one. Wi-Fi cameras drop out, and every dropout is a hole in your record.
- **A user name and password you set**, on the camera itself.

**Good to have**

- Outdoor rated, if it will be outside.
- A settings page in a web browser, so you never need the maker's app.
- An adjustable microphone level.
- A sub stream. The logger only needs the sound, and can take it from the smaller stream if the main one is heavy.

**Does not matter**

- Audio quality. Ours is telephone quality, 8 kHz, and the model finds barking well. G.711 (u-law or a-law) and
  AAC are both fine.
- Resolution, night vision, pan and tilt, "AI detection". The picture is only an aid for seeing which dog it was.
- A recorder (NVR or DVR). The computer is the recorder.

**Placement**

- On your own property, facing the source, as close to it as you reasonably can.
- Out of the wind as far as possible: under an eave is better than on a pole. Wind overloads small microphones
  at any volume setting.
- Aimed at your own yard. It will hear what is next door without looking at it.

Before you mount anything permanently, set the camera on a table, connect it, and run `rbl source test <id>`. It
records thirty seconds and tells you the audio format, the level and whether the sound arrived without gaps.

## The computer, and why it is not the one you use every day

We ran the logger on a second computer, a Mac mini that sits on a shelf, and removed every trace of it from the
laptop it was first tried on. The reasons:

- **It has to be on all the time.** A laptop sleeps when you close it, goes with you when you leave and restarts
  for updates when it suits it. Every one of those is a gap in the record, and gaps are what someone doubting the
  log will ask about.
- **It should cost you nothing day to day.** The logger writes to disk continuously, keeps a network stream open,
  and runs a sound model once a minute. None of that is heavy, but you do not want to wonder whether it is why
  your fan is on, or to close it by accident with a browser window.
- **Only one machine should listen.** Two copies recording the same camera means two logs that disagree.
- **A record kept by a machine nobody touches is easier to stand behind** than one kept on a computer that is
  also used for everything else.

### What we used

A Mac mini with Apple silicon, on a network cable, plugged into a small battery backup (UPS), next to the
network switch. Ours happens to be a far more powerful machine than this needs, because it was already there
doing other work. In steady running the logger uses about one percent of one processor core and about 700 MB of
memory.

### What we would suggest

Any small computer that can stay on:

- **Easiest:** a used or base-model Mac mini with Apple silicon. This is the only setup we have tested, and the
  scripts in `deploy/` install the logger as a background service on it.
- **Cheapest:** a small Linux box, such as a used mini PC or a Raspberry Pi 5 with an SSD. The logger itself is
  ordinary Node, Python and ffmpeg and should run, but we have not tested it there and you would have to write
  the service file yourself. An AI assistant can do that with you.
- **Memory:** 4 GB is enough; 8 GB is comfortable.
- **Disk:** sound takes about 0.3 MB a minute and is kept for 24 hours unless it holds barking. Video, if you
  switch it on, is about 18 MB a minute and is kept only around episodes. Our data folder was 33 GB after
  sixteen days, nearly all of it video. Allow 100 GB and you will not think about it again; with video off, a
  tenth of that.
- **Network:** a cable, not Wi-Fi. On Wi-Fi ours lost the network twice in one afternoon. On a cable it has
  listened essentially without a break.
- **Power:** a small UPS for the computer, the switch and the camera's PoE supply means a flicker does not cost
  you an hour. Set the computer to start again by itself after a power cut and, on a Mac, to log in
  automatically, because the service starts at login.
- **Clock:** leave automatic time setting on. Every timestamp in the log comes from this computer's clock.

You look at the log from your everyday computer in a browser, either through an SSH tunnel to the page or by
giving the page a password so it can be reached on your network (`rbl review --hash-password`; see the README).
Nothing needs to be installed on your everyday machine.

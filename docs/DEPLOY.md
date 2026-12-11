# Running the logger on a Mac as a background service

This guide sets the logger up on a Mac that stays on, such as a Mac mini, so it records without anyone
starting it. Everything runs as your own user; nothing needs administrator rights except the two
system settings in step 7. The recordings never leave the machine.

Commands below are run in a Terminal on the Mac. Paths in angle brackets are yours to fill in.

## What you need

- A Mac with Apple silicon and a recent macOS, with Homebrew installed (https://brew.sh).
- A camera with RTSP audio on the same network as the Mac. Check the camera's RTSP address in its
  app or web page; the address has no password in it.
- Node.js 22.13 or newer, `ffmpeg`, and Python 3.10 or newer. `deploy/install.sh` checks for each one.

## 1. Get the code

```bash
git clone <repository-url> ~/src/nuisance-bark-logger
cd ~/src/nuisance-bark-logger
```

## 2. Install the dependencies

```bash
deploy/install.sh
```

If it reports something missing, it prints the Homebrew command for it. Run that command, or run
`deploy/install.sh --install-deps` to let the script run Homebrew for you. The script then:

- runs `npm ci` and creates `.venv` with the Python packages,
- downloads the YAMNet classifier model into `models/` (about 4 MB, only if it is not there yet),
- creates the state folder `~/Library/Application Support/nuisance-bark-logger` (mode 700) with a starter
  `config.json`.

It never reads or writes the `secrets/` folder, and running it again is safe.

## 3. Configure the camera

Open `~/Library/Application Support/nuisance-bark-logger/config.json` in any text editor. Replace the example
address and id with your camera's:

```json
{
  "timezone": "America/Denver",
  "sources": [
    {
      "id": "yard",
      "kind": "rtsp",
      "label": "Yard camera",
      "url": "rtsp://<camera-address>:554/live/0/MAIN",
      "username": "admin",
      "enabled": true
    }
  ]
}
```

Set `timezone` to yours. The `id` is 1 to 32 characters of letters, digits, `-` and `_`. The sub stream
path (often `/live/0/SUB`) is lighter for the camera and works just as well, because only the audio is read.

## 4. Type the camera password

```bash
node bin/rbl.mjs source set-password <id>
```

The password is typed by you, is not shown, and is stored only in `secrets/rtsp-<id>` in the state
folder (mode 600). It is never written to the config, the database, the logs or git. Run this yourself;
it cannot be done from a file.

## 5. Test the stream

```bash
node bin/rbl.mjs source test <id>
```

This records 30 seconds without keeping anything and prints the codec, sample rate, audio level and
whether the audio arrived without gaps. If it fails, fix the address or password and try again before
starting the service.

## 6. Install and start the service

```bash
deploy/service.sh install
deploy/service.sh start
deploy/service.sh status
```

`install` writes a LaunchAgent to `~/Library/LaunchAgents/com.barklogger.daemon.plist` with this
checkout's paths filled in. The agent runs `node bin/rbl.mjs daemon`, starts at login, is restarted if it
exits, runs at a low priority, and waits at least 60 seconds between starts so a crash cannot spin the CPU.
Its output goes to `logs/daemon.out.log` and `logs/daemon.err.log` in the state folder.

Other commands:

```bash
deploy/service.sh logs       # follow the logs (Ctrl-C to stop following)
deploy/service.sh stop       # stop it (it comes back at next login, or after start)
deploy/service.sh restart
deploy/service.sh uninstall  # remove the agent; your recordings and the repo are kept
```

## 7. Keep the Mac awake and running

Open System Settings and go to **Energy** (on older macOS versions it is under Battery or Energy Saver):

- Turn on **Prevent automatic sleeping when the display is off**. Without it the Mac sleeps, and the
  logger records nothing while it sleeps.
- Turn on **Start up automatically after a power failure**, so the Mac comes back after an outage.

A per-user service starts when you log in. After a restart or power failure, the Mac waits at the login
screen until someone logs in, and nothing is recorded until then. To avoid this, turn on automatic login
in **System Settings > Users & Groups > Automatic login** (this option is not offered while FileVault is
on). That is a trade-off: anyone with physical access to the Mac gets straight to your account. Decide
whether that is acceptable for the room the Mac is in.

## Checking that it runs

```bash
deploy/service.sh status
```

It shows whether the agent is running, its process id and its last exit code, and whether the review page
answers with an HTTP code. A healthy service shows `state = running`. If the error log shows
`Refusing to start: lock held`, another copy of the daemon is already running against the same state
folder; stop the other one first.

The classifier does real work for each minute of audio. If the Mac runs hot, open Activity Monitor and
look for `node` and `python`. The service is set to a low priority so other services get the CPU first.

## Viewing the review page from another computer

The review page listens only on the Mac itself, at `http://127.0.0.1:8765/` (by default it is not
reachable from the network). To see it from another computer, use an SSH tunnel.

First, on the Mac, turn on **Remote Login** in **System Settings > General > Sharing** (this is your
choice; it lets the Mac accept SSH connections from your other computers).

Then, on the other computer:

```bash
ssh -L 8765:127.0.0.1:8765 <user>@<mac-address>
```

Leave that window open. In a browser on the other computer, open `http://127.0.0.1:8765/`. Closing the
SSH window closes the tunnel.

## Updating

```bash
cd ~/src/nuisance-bark-logger
git pull
deploy/install.sh
deploy/service.sh restart
```

If `install.sh` reports a new Node location, or you moved the checkout, run `deploy/service.sh install`
before the restart, so the agent picks up the new paths.

## Moving to another Mac

Only one Mac should run the logger against a given state folder. Two running copies would write the same
record, and the second one refuses to start while the first holds the lock. So move, do not copy.

1. On the old Mac, remove the agent: `deploy/service.sh uninstall`.
2. On the new Mac, do steps 1 and 2 above (clone and install).
3. Copy the state folder, leaving out the secrets and the lock:

   ```bash
   rsync -a --exclude secrets/ --exclude run/ "<old-state-folder>/" "<new-state-folder>/"
   ```

   The state folder is `~/Library/Application Support/nuisance-bark-logger` on both Macs. Copy its
   `config.json`, `db/`, `media/` and `excerpts/`, plus `logs/` if you want the history. The `secrets/`
   folder is not copied: type the camera password again on the new Mac (step 4). The `run/` folder holds
   the lock of the old Mac.
4. On the new Mac, run `node bin/rbl.mjs source set-password <id>`, `source test <id>`, then
   `deploy/service.sh install` and `deploy/service.sh start`.

If you keep a copy of the old state folder as a backup, do not start the logger from it again; it would
fork the record.

## Uninstalling

```bash
deploy/service.sh uninstall
```

This stops the service and removes the agent file. The state folder (recordings, database, logs) and the
repository are kept. Delete the state folder only if you really want to discard the record, and delete the
repository by removing its folder.

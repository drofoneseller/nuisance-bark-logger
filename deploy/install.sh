#!/usr/bin/env bash
# Prepare this checkout and the state folder (RBL_HOME) for the logger on macOS.
#
#   deploy/install.sh               check tools, install the repo's dependencies, fetch the model,
#                                   create RBL_HOME and a starter config.json
#   deploy/install.sh --install-deps   the same, and run Homebrew for any missing tool
#
# Safe to run again (for example after git pull). It does not start the service, never reads or
# writes secrets/, and does not run as root.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL_DEPS=0
for arg in "$@"; do
  case "$arg" in
    --install-deps) INSTALL_DEPS=1 ;;
    -h | --help)
      sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || die "this script is for macOS (see docs/DEPLOY.md)"
[ "$(uname -m)" = arm64 ] || warn "this Mac is $(uname -m), not Apple silicon; only Apple silicon has been tested"
[ "$(id -u)" -ne 0 ] || die "do not run this as root; the service is a per-user agent"

if [ -z "${RBL_HOME:-}" ]; then
  RBL_HOME="$HOME/Library/Application Support/nuisance-bark-logger"
  # An installation from before the rename keeps its folder.
  if [ ! -d "$RBL_HOME" ] && [ -d "$HOME/Library/Application Support/ring-bark-logger" ]; then
    RBL_HOME="$HOME/Library/Application Support/ring-bark-logger"
  fi
fi

# --- 1. Tools -------------------------------------------------------------------------------

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)'
}
python_ok() {
  command -v python3 >/dev/null 2>&1 || return 1
  python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'
}
ffmpeg_ok() { command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; }

say "checking tools"
PKGS=()
if node_ok; then
  say "node $(node -p process.versions.node)"
else
  PKGS+=("node@22")
  if command -v node >/dev/null 2>&1; then
    warn "node $(node -p process.versions.node) is too old; Node 22.13 or newer is needed"
  else
    warn "node is missing; Node 22.13 or newer is needed"
  fi
fi
if python_ok; then
  say "python3 $(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
else
  PKGS+=("python")
  warn "python3 3.10 or newer is missing (the macOS system python3 is too old)"
fi
if ffmpeg_ok; then
  say "ffmpeg $(ffmpeg -version 2>/dev/null | head -n 1 | awk '{print $3}')"
else
  PKGS+=("ffmpeg")
  warn "ffmpeg and ffprobe are missing"
fi

if [ "${#PKGS[@]}" -gt 0 ]; then
  BREW_CMD="brew install ${PKGS[*]}"
  if [ "$INSTALL_DEPS" -eq 1 ]; then
    command -v brew >/dev/null 2>&1 || die "Homebrew is not installed; get it from https://brew.sh, then run this again"
    say "running: $BREW_CMD"
    # shellcheck disable=SC2086
    $BREW_CMD
    node_ok || warn "node@22 is keg-only: add \"\$(brew --prefix node@22)/bin\" to the front of PATH, then run this again"
    python_ok || die "python3 is still too old or missing after brew"
    ffmpeg_ok || die "ffmpeg is still missing after brew"
  else
    echo "" >&2
    echo "Install what is missing, then run this script again:" >&2
    echo "" >&2
    echo "    $BREW_CMD" >&2
    echo "" >&2
    echo "node@22 is keg-only: if it is not picked up, put \"\$(brew --prefix node@22)/bin\" first in PATH." >&2
    echo "Or run: $0 --install-deps" >&2
    exit 1
  fi
fi

# --- 2. Node and Python dependencies --------------------------------------------------------

say "npm ci"
(cd "$REPO" && npm ci --no-audit --no-fund)

say "Python environment (.venv)"
if [ ! -x "$REPO/.venv/bin/python" ]; then
  python3 -m venv "$REPO/.venv"
fi
"$REPO/.venv/bin/python" -m pip install --quiet -r "$REPO/requirements-dev.txt"

# --- 3. YAMNet model (same files and commands as README.md "Setup") -------------------------

MODELS="$REPO/models"
mkdir -p "$MODELS"
if [ ! -s "$MODELS/yamnet.tflite" ]; then
  say "downloading the YAMNet model (about 4 MB, Apache-2.0)"
  curl -fL --retry 3 -o "$MODELS/yamnet.tar.gz" \
    "https://www.kaggle.com/api/v1/models/google/yamnet/tfLite/classification-tflite/1/download"
  tar -xzf "$MODELS/yamnet.tar.gz" -C "$MODELS"
  mv "$MODELS/1.tflite" "$MODELS/yamnet.tflite"
  rm -f "$MODELS/yamnet.tar.gz"
else
  say "models/yamnet.tflite present"
fi
if [ ! -s "$MODELS/yamnet_class_map.csv" ]; then
  say "downloading the YAMNet class map"
  curl -fL --retry 3 -o "$MODELS/yamnet_class_map.csv" \
    "https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv"
else
  say "models/yamnet_class_map.csv present"
fi

# --- 4. State folder and starter config (secrets/ is never touched) -------------------------

say "state folder: $RBL_HOME"
mkdir -p "$RBL_HOME"
chmod 700 "$RBL_HOME"
if [ ! -e "$RBL_HOME/config.json" ]; then
  cp "$REPO/config.example.json" "$RBL_HOME/config.json"
  chmod 600 "$RBL_HOME/config.json"
  say "wrote a starter config.json (edit it before you start the service)"
else
  say "config.json already exists; left unchanged"
fi

# --- 5. What the owner still has to do ------------------------------------------------------

cat <<EOF

Done. Still to do, by you:

  1. Edit the camera address in:
       $RBL_HOME/config.json
     Replace the example URL and the id "yard" with your camera's (see docs/DEPLOY.md).

  2. Type the camera password (it is hidden and stored only in RBL_HOME/secrets/):
       cd "$REPO"
       node bin/rbl.mjs source set-password <id>

  3. Check the stream:
       node bin/rbl.mjs source test <id>

  4. Install and start the background service:
       deploy/service.sh install
       deploy/service.sh start
       deploy/service.sh status
EOF

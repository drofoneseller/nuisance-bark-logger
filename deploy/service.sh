#!/usr/bin/env bash
# Run the logger daemon as a per-user LaunchAgent (no root).
#
#   deploy/service.sh install     write ~/Library/LaunchAgents/com.barklogger.daemon.plist for this checkout
#   deploy/service.sh start       load the agent (or kick it if loaded) and start the daemon
#   deploy/service.sh stop        stop the daemon and unload the agent until the next start or login
#   deploy/service.sh restart     stop, then start
#   deploy/service.sh status      state, pid, last exit code, and whether the review page answers
#   deploy/service.sh logs        follow the daemon's stdout and stderr logs (Ctrl-C to quit)
#   deploy/service.sh uninstall   stop and remove the agent; RBL_HOME and the repository are kept
#
# Uses launchctl bootstrap / bootout (not the deprecated load / unload). The plist is generated from
# deploy/com.barklogger.daemon.plist.template, so no personal path ends up in git.
set -euo pipefail

LABEL="com.barklogger.daemon"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TEMPLATE="$REPO/deploy/com.barklogger.daemon.plist.template"
if [ -z "${RBL_HOME:-}" ]; then
  RBL_HOME="$HOME/Library/Application Support/nuisance-bark-logger"
  # An installation from before the rename keeps its folder.
  if [ ! -d "$RBL_HOME" ] && [ -d "$HOME/Library/Application Support/ring-bark-logger" ]; then
    RBL_HOME="$HOME/Library/Application Support/ring-bark-logger"
  fi
fi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
TARGET="$DOMAIN/$LABEL"
OUT_LOG="$RBL_HOME/logs/daemon.out.log"
ERR_LOG="$RBL_HOME/logs/daemon.err.log"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
warn() { printf 'warning: %s\n' "$*" >&2; }

[ "$(uname -s)" = Darwin ] || die "launchd is macOS only"
[ "$(id -u)" -ne 0 ] || die "do not run this as root; the agent belongs to your user"

is_loaded() { launchctl print "$TARGET" >/dev/null 2>&1; }

# Escape a value for XML text, then for the sed replacement used below (delimiter is |).
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
sed_escape() { printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'; }

node_path() {
  local node
  node="$(command -v node 2>/dev/null || true)"
  [ -n "$node" ] || die "node not found; run deploy/install.sh first"
  case "$node" in /*) ;; *) die "node path is not absolute: $node" ;; esac
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)' \
    || die "Node 22.13 or newer is needed (found $(node -p process.versions.node))"
  printf '%s' "$node"
}

# launchd starts with a minimal PATH, so the agent gets the directories of node and ffmpeg
# (Homebrew on Apple silicon is /opt/homebrew/bin) plus the system directories.
agent_path() {
  local ffmpeg_dir=""
  if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg_dir="$(dirname "$(command -v ffmpeg)")"
  else
    warn "ffmpeg not found on PATH; the agent will not find it (brew install ffmpeg, then run install again)"
  fi
  printf '%s' "$(dirname "$1"):${ffmpeg_dir:+$ffmpeg_dir:}/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
}

install_service() {
  [ -f "$TEMPLATE" ] || die "missing template: $TEMPLATE"
  local node path tmp
  node="$(node_path)"
  path="$(agent_path "$node")"
  [ -f "$RBL_HOME/config.json" ] || warn "no $RBL_HOME/config.json yet; the daemon will have nothing to capture"

  mkdir -p "$RBL_HOME/logs" "$HOME/Library/LaunchAgents"
  chmod 700 "$RBL_HOME"

  tmp="$(mktemp)"
  trap "rm -f '$tmp'" EXIT
  sed \
    -e "s|__NODE__|$(sed_escape "$(xml_escape "$node")")|g" \
    -e "s|__REPO__|$(sed_escape "$(xml_escape "$REPO")")|g" \
    -e "s|__RBL_HOME__|$(sed_escape "$(xml_escape "$RBL_HOME")")|g" \
    -e "s|__PATH__|$(sed_escape "$(xml_escape "$path")")|g" \
    "$TEMPLATE" >"$tmp"
  if grep -q '__[A-Z_]*__' "$tmp"; then die "unfilled placeholder left in the generated plist"; fi
  plutil -lint "$tmp" >/dev/null || die "generated plist is not valid"

  if is_loaded; then
    launchctl bootout "$TARGET"
    echo "stopped the running agent to pick up the new settings"
  fi
  cp "$tmp" "$PLIST"
  chmod 644 "$PLIST"
  echo "installed $PLIST"
  echo "  node:  $node"
  echo "  repo:  $REPO"
  echo "  state: $RBL_HOME"
  echo "Start it with: deploy/service.sh start"
}

start_service() {
  [ -f "$PLIST" ] || die "not installed; run deploy/service.sh install"
  if is_loaded; then
    launchctl kickstart "$TARGET"
  else
    launchctl bootstrap "$DOMAIN" "$PLIST"
  fi
  echo "started (check with: deploy/service.sh status)"
}

stop_service() {
  if is_loaded; then
    launchctl bootout "$TARGET"
    # bootout returns before launchd has finished unloading; a start straight after it would fail.
    # The daemon gets ExitTimeOut (30 s in the template) to close its files, so wait a little longer.
    local i
    for i in $(seq 1 80); do
      is_loaded || break
      sleep 0.5
    done
    if is_loaded; then warn "the agent is still unloading; wait a moment before starting it again"; fi
    echo "stopped (it starts again at your next login, or with: deploy/service.sh start)"
  else
    echo "not running"
  fi
}

status_service() {
  if [ ! -f "$PLIST" ]; then
    echo "not installed (run deploy/service.sh install)"
    return 1
  fi
  if ! is_loaded; then
    echo "installed but not running (run deploy/service.sh start)"
    return 1
  fi
  launchctl print "$TARGET" | grep -E '^[[:space:]]*(state|pid|runs|last exit code) = ' || true
  local code
  code="$(curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:8765/ || true)"
  echo "review page on 127.0.0.1:8765: HTTP ${code:-no answer}"
}

logs_service() {
  mkdir -p "$RBL_HOME/logs"
  touch "$OUT_LOG" "$ERR_LOG"
  exec tail -n 100 -F "$OUT_LOG" "$ERR_LOG"
}

uninstall_service() {
  if is_loaded; then
    launchctl bootout "$TARGET"
  fi
  rm -f "$PLIST"
  echo "removed the agent. Kept: $RBL_HOME (recordings and database) and the repository."
}

case "${1:-}" in
  install) install_service ;;
  start) start_service ;;
  stop) stop_service ;;
  restart) stop_service; start_service ;;
  status) status_service ;;
  logs) logs_service ;;
  uninstall) uninstall_service ;;
  *)
    echo "usage: $0 install|start|stop|restart|status|logs|uninstall" >&2
    exit 2
    ;;
esac

#!/usr/bin/env bash
# Run with xvfb-run -a against trusted local Linux package builds.
set -euo pipefail
: "${DISPLAY:?Run with xvfb-run -a}"
appimage=$(realpath "${1:?Expected AppImage and deb paths}")
deb=$(realpath "${2:?Expected deb path}")
[[ $(dpkg-deb -f "$deb" Package) == mlstack-desktop ]]
root=$(mktemp -d)
pid=
cleanup() {
  if [[ -n $pid ]]; then
    kill -TERM "$pid" 2>/dev/null || true
    timeout 5 tail --pid="$pid" -f /dev/null || kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
cd "$root"
unset ELECTRON_RUN_AS_NODE MLSTACK_PROJECT
export HOME=$root XDG_STATE_HOME=$root/state XDG_CONFIG_HOME=$root/config
export XDG_CACHE_HOME=$root/cache XDG_DATA_HOME=$root/data
dpkg-deb -x "$deb" deb
"$appimage" --appimage-extract > /dev/null
sha256sum "$appimage" "$deb"

# Simulate the generated AppRun launcher's failed namespace probe.
mkdir probe
printf '#!/bin/sh\nexit 1\n' > probe/unshare
chmod +x probe/unshare
status=0
PATH="$root/probe:$PATH" timeout -k 3 15 "$appimage" --mock-acp > refusal.log 2>&1 || status=$?
[[ $status == 1 ]] && grep -q 'requires the Chromium sandbox' refusal.log || {
  cat refusal.log >&2
  exit 1
}
echo "AppImage refused an unsandboxed launch"

# Observe the packaged daemon without reading its admin token or changing its
# responses. A successful project list requires the renderer's bootstrap IPC.
cat > observe.mjs <<'JS'
import { subscribe } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
if (process.env.R6_DELAY_START === '1') {
  writeFileSync(process.env.HOME + '/starting', String(process.pid));
  await setTimeout(30000);
}
subscribe('http.server.response.finish', ({ request, response }) => {
  if (request.method === 'GET' && request.url === '/api/projects' && response.statusCode === 200) {
    writeFileSync(process.env.HOME + '/authenticated', String(process.pid));
  }
});
JS
cat > observe-node <<'SH'
#!/bin/sh
case "$1" in
  */mlstackd.js) exec node --import "$(dirname "$0")/observe.mjs" "$@" ;;
  *) exec node "$@" ;;
esac
SH
cat > code <<'SH'
#!/bin/sh
[ "$1" = --version ] || exit 1
echo "$PPID" > "$HOME/editor-probed"
echo 'Visual Studio Code'
SH
chmod +x observe-node code
export PATH="$root:$PATH" MLSTACK_NODE_BIN="$root/observe-node"

stop_desktop() {
  local daemon=$1
  kill -TERM "$pid"
  timeout 12 tail --pid="$pid" -f /dev/null
  wait "$pid"
  pid=
  if kill -0 "$daemon" 2>/dev/null || grep -Eq 'Error occurred in handler|failed to start' desktop.log; then
    cat desktop.log >&2
    exit 1
  fi
  [[ ! -e "$XDG_STATE_HOME/mlstack/desktop-backend-recovery.json" ]]
  [[ ! -e "$XDG_STATE_HOME/mlstack/desktop-backend.lock" ]]
}

check_cancel() {
  local executable=$1 daemon
  R6_DELAY_START=1 "$executable" --mock-acp --project "$PWD/project" > desktop.log 2>&1 &
  pid=$!
  for _ in {1..120}; do
    [[ -s starting ]] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  daemon=$(pgrep -P "$pid" -f '/mlstackd.js')
  [[ $daemon =~ ^[0-9]+$ && $(cat starting) == "$daemon" ]]
  [[ -s "$XDG_STATE_HOME/mlstack/desktop-backend-recovery.json" ]]
  stop_desktop "$daemon"
  if grep -q 'MLStack Desktop ready' desktop.log; then
    echo 'Desktop became ready despite cancellation' >&2
    exit 1
  fi
}

check_launch() {
  local executable=$1 url daemon
  rm -f authenticated editor-probed
  "$executable" --mock-acp --project "$PWD/project" > desktop.log 2>&1 &
  pid=$!
  for _ in {1..120}; do
    kill -0 "$pid" 2>/dev/null || break
    if grep -q 'MLStack Desktop ready' desktop.log &&
       xdotool search --onlyvisible --all --pid "$pid" --name 'MLStack Workbench' > /dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
  cat desktop.log
  xdotool search --onlyvisible --all --pid "$pid" --name 'MLStack Workbench' > /dev/null
  url=$(sed -nE 's/^MLStack Desktop ready \((http:\/\/127\.0\.0\.1:[0-9]+), acp=mock\)$/\1/p' desktop.log)
  [[ -n $url ]]
  [[ $(curl --noproxy '*' --max-time 5 -sS -o /dev/null -w '%{http_code}' "$url/api/health") == 403 ]]
  daemon=$(pgrep -P "$pid" -f '/mlstackd.js')
  [[ $daemon =~ ^[0-9]+$ ]]
  [[ $(curl --noproxy '*' --max-time 5 -sS -o /dev/null -w '%{http_code}' "$url/api/projects") == 403 ]]
  for _ in {1..100}; do
    [[ -s authenticated && -s editor-probed ]] && break
    sleep 0.1
  done
  if [[ $(cat authenticated) != "$daemon" || $(cat editor-probed) != "$pid" ]]; then
    echo 'Missing bootstrap or editor IPC evidence for this launch' >&2
    cat desktop.log >&2
    exit 1
  fi
  stop_desktop "$daemon"
  [[ $(stat -c '%a' "$XDG_STATE_HOME/mlstack/desktop-window.json") == 600 ]]
}

check_package() {
  local name=$1 executable=$2 resources=$3
  mkdir -m 700 "$root/$name"
  cd "$root/$name"
  export HOME=$PWD XDG_STATE_HOME=$PWD/state XDG_CONFIG_HOME=$PWD/config
  export XDG_CACHE_HOME=$PWD/cache XDG_DATA_HOME=$PWD/data
  [[ -s "$resources/LICENSE" && -s "$resources/THIRD_PARTY_NOTICES.md" ]]
  git init -q project
  node "$resources/dist/mlctl.js" integrate antigravity --project "$PWD/project" --dry-run --json > integration.json
  node -e 'const r = require("./integration.json"); if (!r.dry_run || r.written !== false || !r.files.length) process.exit(1)'
  check_cancel "$executable"
  check_launch "$executable"
  check_launch "$executable"
  echo "$name passed notices, integration preview, cancellation, visible window, bootstrap and editor IPC, unauthorized read refusal, shutdown and restart"
}
check_package appimage "$appimage" "$root/squashfs-root/resources/mlstack"
check_package debian "$root/deb/opt/MLStack/mlstack-desktop" "$root/deb/opt/MLStack/resources/mlstack"

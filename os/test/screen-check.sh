#!/bin/sh
# Runs on the device (as root): the Screen app's screen server attaches to
# the compositor and answers on its control socket, started exactly the way
# alfad starts it (hostaccess.WayvncArgs), against an invisible headless
# compositor so the test needs no monitor. Prints the monitors it found.
set -eu
for p in wayvnc wayvncctl labwc; do
  command -v "$p" >/dev/null || { echo "screen-check: $p is missing" >&2; exit 1; }
done
d="$(mktemp -d)"
chmod 700 "$d"
cleanup() { kill "${wp:-}" "${lp:-}" 2>/dev/null || true; rm -rf "$d"; }
trap cleanup EXIT
export XDG_RUNTIME_DIR="$d"
WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_HEADLESS_OUTPUTS=2 WLR_LIBINPUT_NO_DEVICES=1 \
  labwc -s true >"$d/labwc.log" 2>&1 &
lp=$!
i=0
until [ -S "$d/wayland-0" ]; do
  i=$((i + 1)); [ "$i" -lt 60 ] || { cat "$d/labwc.log" >&2; echo "screen-check: the compositor didn't start" >&2; exit 1; }
  sleep 0.5
done
: >"$d/config"
WAYLAND_DISPLAY=wayland-0 wayvnc --config="$d/config" --socket="$d/ctl.sock" --max-fps=60 \
  --unix-socket "$d/vnc.sock" >"$d/wayvnc.log" 2>&1 &
wp=$!
i=0
until [ -S "$d/vnc.sock" ] && [ -S "$d/ctl.sock" ]; do
  i=$((i + 1))
  if [ "$i" -ge 60 ] || ! kill -0 "$wp" 2>/dev/null; then
    cat "$d/wayvnc.log" >&2; echo "screen-check: wayvnc didn't start" >&2; exit 1
  fi
  sleep 0.5
done
out="$(wayvncctl --socket="$d/ctl.sock" output-list)"
echo "$out"
[ "$(echo "$out" | grep -c 'HEADLESS-')" -eq 2 ] || { echo "screen-check: wayvnc doesn't see both monitors" >&2; exit 1; }
wayvncctl --socket="$d/ctl.sock" output-set HEADLESS-2 >/dev/null
wayvncctl --socket="$d/ctl.sock" output-list | grep -q '^\* HEADLESS-2' || { echo "screen-check: switching monitors didn't work" >&2; exit 1; }
echo "screen-check: OK"

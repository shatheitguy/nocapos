#!/usr/bin/env bash
# upgrade-test.sh OLD_ISO MODE TARGET [NEW_VERSION]: a machine installed from
# an older release's installer disc updates to a newer system, the way the
# owner's machine does.
#   OLD_ISO      the older release's installer disc (nocapos-X.Y.Z-amd64.iso)
#   MODE         uefi or bios (see iso-test.sh)
#   TARGET       release:vX.Y.Z  update through Software Update (alfad's API),
#                                from that GitHub release, exactly as the
#                                owner does
#                PATH.rugixb     this build's update bundle (PATH.hash holds
#                                its Rugix bundle hash): installed with the
#                                same command alfad runs, from a local web
#                                server, then "Restart to finish" through
#                                alfad's API
#   NEW_VERSION  the version the update brings (default: from TARGET / VERSION)
# Steps:
#   1. iso-test.sh installs the old disc onto a blank drive (and checks it);
#   2. the installed drive starts; the account signs in;
#   3. the update installs into the spare system, then "Restart to finish";
#   4. the new system boots on trial: its check must keep it (the active
#      system switches and becomes the default, NoCapOS reports the new
#      version and "updated"), NoCapOS answers, the NoCap sign-in comes up
#      and the Screen app's live stream shows the screen;
#   5. whatever happens, the boots' journals, failed units and the update's
#      records are saved to build/upgrade-MODE/ for the logs artifact.
# Needs what iso-test.sh needs, plus Go (for backend/cmd/nocap-vmtest).
set -euo pipefail

old_iso="$(realpath "${1:?old installer disc}")"
mode="${2:?uefi or bios}"
target="${3:?release:vX.Y.Z or a .rugixb bundle}"
OS="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$OS/.." && pwd)"
BUILD="$OS/build"
WORK="$BUILD/upgrade-$mode"
ISOWORK="$BUILD/iso-$mode"
SHOTS="$BUILD/screenshots"
case "$target" in
  release:*) new="${4:-${target#release:v}}" ;;
  *) new="${4:-$(tr -d ' \n' <"$ROOT/VERSION")}" ;;
esac
case "$mode" in
  uefi) fwmode=uefi HTTPS_PORT=9443 ;;
  bios) fwmode=bios HTTPS_PORT=9444 ;;
  *) echo "MODE must be uefi or bios" >&2; exit 2 ;;
esac
BUNDLE_PORT=8010
USER_NAME=tester PASSWORD=Correct-Horse-9
log() { printf '\n==> [upgrade %s] %s\n' "$mode" "$*"; }

rm -rf "$WORK"; mkdir -p "$WORK" "$SHOTS"

# ---- 1. install the old release ---------------------------------------------------------
log "Installing the old release from its disc ($(basename "$old_iso"))"
bash "$OS/test/iso-test.sh" "$old_iso" "$mode"
[ -f "$ISOWORK/target.qcow2" ] || { echo "no installed drive" >&2; exit 1; }

log "Building the test client"
(cd "$ROOT/backend" && go build -o "$WORK/nocap-vmtest" ./cmd/nocap-vmtest)
vm() { "$WORK/nocap-vmtest" -url "https://127.0.0.1:$HTTPS_PORT" -user "$USER_NAME" -pass "$PASSWORD" "$@"; }

if [ "$fwmode" = uefi ]; then
  code=""
  for c in /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_CODE.fd; do [ -f "$c" ] && { code="$c"; break; }; done
fi
accel=(-accel tcg)
[ -w /dev/kvm ] && accel=(-accel kvm -cpu host)

QEMU_PID="" boot=0
start_vm() {
  boot=$((boot + 1))
  local f=()
  [ "$fwmode" = uefi ] && f=(-drive "if=pflash,format=raw,readonly=on,file=$code" -drive "if=pflash,format=raw,file=$ISOWORK/vars-installed.fd")
  rm -f "$WORK/qmp.sock"
  # A hardware watchdog like a real PC's: a hung trial system restarts.
  qemu-system-x86_64 "${accel[@]}" -machine q35 -m 4096 -smp 2 "${f[@]}" \
    -drive "file=$ISOWORK/target.qcow2,format=qcow2,if=none,id=t" -device virtio-blk-pci,drive=t,serial=nocap-target,bootindex=0 \
    -device virtio-net-pci,netdev=n0 \
    -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$HTTPS_PORT-:443" \
    -device virtio-rng-pci -device i6300esb -vga virtio -display none \
    -qmp "unix:$WORK/qmp.sock,server,nowait" \
    -serial "file:$WORK/serial-boot$boot.log" -no-reboot -daemonize -pidfile "$WORK/qemu.pid"
  QEMU_PID="$(cat "$WORK/qemu.pid")"
  echo "boot $boot started (serial: serial-boot$boot.log)"
}
stop_vm() { [ -n "$QEMU_PID" ] && kill "$QEMU_PID" 2>/dev/null || true; QEMU_PID=""; sleep 1; }
running() { [ -n "$QEMU_PID" ] && kill -0 "$QEMU_PID" 2>/dev/null; }
HTTP_PID=""
trap 'stop_vm; [ -n "$HTTP_PID" ] && kill "$HTTP_PID" 2>/dev/null || true' EXIT

shot() {
  running || return 0
  timeout 30 python3 - "$WORK/qmp.sock" "$WORK/s.ppm" <<'PY' >/dev/null 2>&1 || return 0
import json, socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); f = s.makefile('rw'); f.readline()
for c in ({"execute": "qmp_capabilities"}, {"execute": "screendump", "arguments": {"filename": sys.argv[2]}}):
    f.write(json.dumps(c) + "\n"); f.flush()
    while True:
        r = json.loads(f.readline())
        if "return" in r or "error" in r: break
PY
  python3 - "$WORK/s.ppm" "$SHOTS/upgrade-$mode-$1.png" <<'PY' || true
import sys, zlib, struct
d = open(sys.argv[1], 'rb').read()
parts = d.split(b'\n', 3)
w, h = map(int, parts[1].split()); px = parts[3]
raw = b''.join(b'\x00' + px[y * w * 3:(y + 1) * w * 3] for y in range(h))
def chunk(t, b): return struct.pack('>I', len(b)) + t + b + struct.pack('>I', zlib.crc32(t + b) & 0xffffffff)
open(sys.argv[2], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))
PY
}

TOKEN=""
signin() {
  TOKEN="$(curl -fsk --max-time 20 -X POST -H 'Content-Type: application/json' \
    -d "{\"username\":\"$USER_NAME\",\"password\":\"$PASSWORD\"}" \
    "https://127.0.0.1:$HTTPS_PORT/api/v1/auth/login" | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')"
}
api() { curl -fsk --max-time 60 -H "Authorization: Bearer $TOKEN" "$@"; }
os_status() { api "https://127.0.0.1:$HTTPS_PORT/api/v1/system/os$1"; }
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1"; }

# Everything the logs artifact needs, from the running system (best effort).
collect() {
  local tag="$1"
  log "Collecting diagnostics ($tag)"
  vm -timeout 5m run '
    echo "### rugix"; rugix-ctrl system info 2>&1
    echo "### image"; cat /usr/lib/nocapos/image-os 2>&1
    echo "### boots"; journalctl --list-boots --no-pager 2>&1 | tail -n 20
    echo "### update records"; for f in /var/lib/nocapos/os-update.json /var/lib/nocapos/os-boot-check.json /var/lib/nocapos/os-boot-report*.json; do [ -f "$f" ] && { echo "--- $f"; cat "$f"; }; done
    echo "### failed units (this boot)"; systemctl --failed --no-pager 2>&1
    echo "### lsblk"; lsblk -o NAME,SIZE,FSTYPE,LABEL,PARTLABEL,MOUNTPOINTS 2>&1
    echo "### cmdline"; cat /proc/cmdline
    echo "### partitions"; blkid 2>&1; sfdisk -d /dev/vda 2>&1
    echo "### startup partition"; ls -la /run/rugix/mounts/config /run/rugix/mounts/config/rugpi 2>&1
    for f in /run/rugix/mounts/config/rugpi/*.grubenv; do echo "--- $f"; tr -d "#" <"$f" | grep -a "="; done
    for p in 2 3; do
      mkdir -p /run/bootinfo$p; mount -o ro /dev/vda$p /run/bootinfo$p 2>&1 || continue
      echo "### boot partition $p"; ls -la /run/bootinfo$p
      echo "--- grub.cfg"; cat /run/bootinfo$p/grub.cfg
      for f in /run/bootinfo$p/*.grubenv; do echo "--- $f"; tr -d "#" <"$f" | grep -a "="; done
      umount /run/bootinfo$p
    done
    for b in -2 -1 0; do
      echo "### journal boot $b: problems"
      journalctl -b "$b" -p warning --no-pager -o short-monotonic 2>&1 | tail -n 400
      echo "### journal boot $b: health check, NoCapOS, desktop"
      journalctl -b "$b" --no-pager -o short-monotonic -u nocapos-boot-check -u nocapos -u greetd -u display-manager 2>&1 | tail -n 300
    done
    echo "### this start: kernel and initramfs"; journalctl -b 0 -k --no-pager -o short-monotonic 2>&1 | grep -a -i -e nocapos -e "rugix" -e "root" | head -n 60
    echo "### journal previous boot (full, last 3000 lines)"; journalctl -b -1 --no-pager -o short-monotonic 2>&1 | tail -n 3000
  ' >"$WORK/diag-$tag.txt" 2>&1 || echo "(diagnostics incomplete: $?)"
  echo "saved $WORK/diag-$tag.txt ($(wc -l <"$WORK/diag-$tag.txt") lines)"
}

fail() {
  printf '\nFAIL [upgrade %s]: %s\n' "$mode" "$*" >&2
  shot fail || true
  if running && curl -fsk --max-time 5 "https://127.0.0.1:$HTTPS_PORT/healthz" >/dev/null 2>&1; then collect fail || true; fi
  for f in "$WORK"/serial-boot*.log; do [ -f "$f" ] && { echo "--- $f (last 80 lines)" >&2; tail -n 80 "$f" >&2; }; done
  for f in "$WORK"/diag-*.txt; do [ -f "$f" ] && { echo "--- $f (first 200 lines)" >&2; head -n 200 "$f" >&2; }; done
  exit 1
}

wait_up() { # seconds
  local t=0
  until curl -fsk --max-time 5 "https://127.0.0.1:$HTTPS_PORT/healthz" 2>/dev/null | grep -q '"status":"ok"'; do
    running || return 1
    sleep 5; t=$((t + 5))
    [ $((t % 60)) = 0 ] && { echo "  [$t s] $(tail -c 3000 "$WORK/serial-boot$boot.log" 2>/dev/null | tr -d '\r' | grep -a -v '^\s*$' | tail -n 1 | cut -c1-160)"; shot "boot$boot-$t"; }
    [ "$t" -lt "$1" ] || return 2
  done
}

wait_sign_in() {
  local t=0 ha
  while :; do
    ha="$(api "https://127.0.0.1:$HTTPS_PORT/api/v1/system/host-access" || true)"
    echo "$ha" | python3 -c 'import sys,json; d=json.load(sys.stdin)["desktop"]; sys.exit(0 if d.get("active") and d.get("sign_in_screen") else 1)' 2>/dev/null && return 0
    sleep 5; t=$((t + 5))
    [ "$t" -lt "${1:-600}" ] || { echo "$ha"; return 1; }
  done
}

# ---- 2. the old system ------------------------------------------------------------------
log "Starting the installed old system"
start_vm
wait_up 1500 || fail "the old system doesn't answer"
signin || fail "can't sign in on the old system"
wait_sign_in 600 || fail "the old system's sign-in screen didn't come up"
before="$(os_status "")"
old="$(echo "$before" | jget 'd["info"]["version"]')"
old_active="$(echo "$before" | jget 'd["slots"]["active"]')"
old_built="$(echo "$before" | jget 'd["info"].get("built")')"
echo "old system: NoCapOS $old (built $old_built), active system $old_active"
# A test build of an unreleased change has the last release's version: then
# the system's build time tells the two apart.
[ "$old" != "$new" ] || echo "note: the installed system already says $new; checking the build time instead"

# ---- 3. the update ----------------------------------------------------------------------
case "$target" in
  release:*)
    log "Software Update: checking for $new"
    st="$(os_status "?refresh=1")" || fail "Software Update can't check"
    echo "$st" | jget '"latest=%s available=%s error=%s" % ((d.get("latest") or {}).get("version"), d.get("available"), d.get("check_error"))'
    [ "$(echo "$st" | jget '(d.get("latest") or {}).get("version")')" = "$new" ] || fail "Software Update doesn't offer $new"
    log "Software Update: installing $new"
    api -X POST -H 'Content-Type: application/json' -d "{\"version\":\"$new\"}" "https://127.0.0.1:$HTTPS_PORT/api/v1/system/os/install" >/dev/null ||
      fail "the update didn't start"
    t=0
    while :; do
      sleep 15; t=$((t + 15))
      st="$(os_status "")" || { signin || true; continue; }
      phase="$(echo "$st" | jget '(d.get("state") or {}).get("phase")')"
      [ $((t % 60)) = 0 ] && echo "  [$t s] $phase $(echo "$st" | jget '(d.get("state") or {}).get("progress")')%"
      [ "$phase" = ready ] && break
      [ "$phase" = failed ] && fail "the update failed to install: $(echo "$st" | jget '(d.get("state") or {}).get("error")')"
      [ "$t" -lt 3600 ] || fail "the update didn't install within an hour"
    done
    ;;
  *)
    bundle="$(realpath "$target")"
    hash="$(tr -d ' \n' <"${bundle%.rugixb}.hash")"
    log "Installing this build's bundle ($(du -h "$bundle" | cut -f1), $hash)"
    python3 "$OS/test/serve.py" "$(dirname "$bundle")" "$BUNDLE_PORT" >"$WORK/http.log" 2>&1 &
    HTTP_PID=$!
    sleep 1
    # alfad's own install command (osimage.RugixCtrl.Install), then the
    # record alfad keeps for "Restart to finish".
    vm -timeout 60m run "set -e
      rugix-ctrl update install --reboot no --bundle-hash '$hash' 'http://10.0.2.2:$BUNDLE_PORT/$(basename "$bundle")' 2>&1 | grep -v UpdateProgress | tail -n 20
      now=\$(date -u +%Y-%m-%dT%H:%M:%SZ)
      printf '{\"phase\":\"ready\",\"from\":\"$old\",\"to\":\"$new\",\"started\":\"%s\",\"finished\":\"%s\",\"progress\":100}\n' \"\$now\" \"\$now\" >/var/lib/nocapos/os-update.json.tmp
      mv -f /var/lib/nocapos/os-update.json.tmp /var/lib/nocapos/os-update.json" || fail "the bundle didn't install"
    ;;
esac

# The trial boot's kernel messages on the serial port too (test only: the
# spare system's boot entry gets the same console arguments the installer
# gave the installed drive).
vm -timeout 5m run '
  spare=3; [ "$(rugix-ctrl system info --json | tr -d " \n" | sed -n "s/.*\"activeGroup\":\"\([^\"]*\)\".*/\1/p")" = b ] && spare=2
  dev=$(lsblk -nrpo NAME,PARTN | awk -v n=$spare "\$2==n && \$1 ~ /vda/ {print \$1}" | head -n1); [ -n "$dev" ] || dev=/dev/vda$spare
  mkdir -p /run/spareboot && mount "$dev" /run/spareboot &&
  sed -i "/^\s*linux / { /console=ttyS0/! s/\$/ console=tty0 console=ttyS0,115200 loglevel=6 systemd.show_status=1 rugix.init.quiet=false/ }" /run/spareboot/grub.cfg &&
  grep -n "linux " /run/spareboot/grub.cfg; umount /run/spareboot' || echo "(couldn't add the serial console to the trial boot)"

collect before-restart
log "Restart to finish (alfad's API)"
api -X POST "https://127.0.0.1:$HTTPS_PORT/api/v1/system/os/restart" >/dev/null || fail "Restart to finish failed"

# ---- 4. the trial boot and what follows ---------------------------------------------------
t=0; while running; do sleep 2; t=$((t + 2)); [ "$t" -lt 300 ] || fail "the old system didn't restart"; done
QEMU_PID=""
outcome="" restarts=0
while :; do
  start_vm
  if wait_up 1500; then
    signin || fail "can't sign in after the restart"
    # Until the health check decides: the new system is kept (outcome
    # "updated") or the machine restarts (into the old one).
    t=0
    while running; do
      st="$(os_status "")" || { sleep 10; signin || true; continue; }
      outcome="$(echo "$st" | jget 'd.get("outcome") or ""')"
      [ $((t % 60)) = 0 ] && echo "  [$t s] running $(echo "$st" | jget 'd["info"]["version"]'), slots $(echo "$st" | jget 'd.get("slots")'), outcome '$outcome'"
      [ "$outcome" = updated ] || [ "$outcome" = rolled_back ] && break
      sleep 10; t=$((t + 10))
      [ "$t" -lt 1800 ] || fail "the health check didn't decide within 30 minutes"
    done
    [ -n "$outcome" ] && [ "$outcome" != checking ] && running && break
  fi
  # The VM stopped (a restart): start it again, like the machine does.
  running && fail "the system stopped answering but didn't restart"
  QEMU_PID=""
  restarts=$((restarts + 1))
  echo "the machine restarted (restart $restarts)"
  [ "$restarts" -le 3 ] || fail "the machine keeps restarting"
done

st="$(os_status "")"
echo "$st" | python3 -m json.tool | tee "$WORK/os-after.json" | head -n 80
collect after
running_version="$(echo "$st" | jget 'd["info"]["version"]')"
if [ "$outcome" != updated ]; then
  fail "the update to $new was undone: reason '$(echo "$st" | jget 'd.get("reason")')', boot check $(echo "$st" | jget 'd.get("boot_check")'); see diag-after.txt"
fi
[ "$running_version" = "$new" ] || fail "running $running_version, expected $new"
running_built="$(echo "$st" | jget 'd["info"].get("built")')"
[ "$running_built" != "$old_built" ] || fail "still the old system (built $running_built)"
active="$(echo "$st" | jget 'd["slots"]["active"]')"
default="$(echo "$st" | jget 'd["slots"]["default"]')"
[ "$active" != "$old_active" ] || fail "the active system didn't switch ($active)"
[ "$active" = "$default" ] || fail "the new system ($active) isn't the default ($default): not committed"
echo "updated: NoCapOS $old -> $new, system $old_active -> $active, committed"

log "The NoCap sign-in and the Screen app on the new system"
wait_sign_in 600 || { shot no-sign-in; fail "the NoCap sign-in didn't come up on the new system"; }
sleep 10
shot after-sign-in
api "https://127.0.0.1:$HTTPS_PORT/api/v1/screen" | tee "$WORK/screen.json"; echo
ok=0
for i in 1 2 3 4 5 6; do
  if vm -timeout 3m screen; then ok=1; break; fi
  echo "the screen stream isn't ready yet (try $i)"; sleep 15
done
[ "$ok" = 1 ] || fail "the Screen app's live stream doesn't show the screen"

log "Upgrade $old -> $new passed ($mode)"

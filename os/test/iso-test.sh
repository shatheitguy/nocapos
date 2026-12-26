#!/usr/bin/env bash
# iso-test.sh ISO MODE: the installer disc, end to end, in QEMU. MODE is how
# the disc reaches the PC, and the firmware (UEFI: OVMF; BIOS: SeaBIOS):
#   uefi, bios            a DVD
#   uefi-locked           a DVD; installs with "Lock my drive" (a
#                         passphrase), which the test types at the unlock
#                         prompt of the installed drive
#   raw-uefi, raw-bios    a USB stick the ISO was written to byte for byte
#   copy-uefi, copy-bios  a USB stick made the way file-copy USB writers
#                         make one (os/test/make-stick.sh): the ISO's files on
#                         FAT32 under another volume name, with Syslinux boot
#                         code from this machine
#   copy-bios-grub        the same with this machine's GRUB installed onto
#                         the stick instead (its own core and modules)
# Steps:
#   1. the disc starts into the setup, with a
#      blank 40 GB drive and a small drive labelled NOCAPAUTO holding the
#      answers, so the setup installs by itself (cmd/nocap-installer/auto.go)
#      and powers off; a screenshot of the setup screen is kept;
#   2. the installed drive starts on its own (the disc is gone): the NoCap
#      sign-in screen comes up, NoCapOS answers on its ports (HTTP probes
#      through QEMU's port forwarding), the account from the answers signs in,
#      and NoCapOS reports an image install with its A/B system slots;
#   3. after power-off, the drive's layout is checked offline: the A/B
#      partitions, the startup partition's A/B boot selection, and (BIOS)
#      the boot code and partition 7.
# Serial logs: build/iso-MODE/serial-*.log; screenshots: build/screenshots.
set -euo pipefail

iso="$(realpath "${1:?iso}")"
mode="${2:?uefi, bios, uefi-locked, raw-uefi, raw-bios, copy-uefi, copy-bios or copy-bios-grub}"
fwmode=uefi; locked=false; medium="cd"
case "$mode" in
  uefi) ;;
  bios) fwmode=bios ;;
  uefi-locked) locked=true ;;
  raw-uefi) medium=raw ;;
  raw-bios) medium=raw; fwmode=bios ;;
  copy-uefi) medium=copy ;;
  copy-bios) medium=copy; fwmode=bios ;;
  copy-bios-grub) medium=copy-grub; fwmode=bios ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
OS="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$OS/build"
WORK="$BUILD/iso-$mode"
SHOTS="$BUILD/screenshots"
HTTPS_PORT=9443 HTTP_PORT=9080
[ "$mode" = bios ] && { HTTPS_PORT=9444; HTTP_PORT=9081; }
case "$mode" in
  uefi-locked) HTTPS_PORT=9445; HTTP_PORT=9082 ;;
  raw-uefi) HTTPS_PORT=9446; HTTP_PORT=9083 ;;
  raw-bios) HTTPS_PORT=9447; HTTP_PORT=9084 ;;
  copy-uefi) HTTPS_PORT=9448; HTTP_PORT=9085 ;;
  copy-bios) HTTPS_PORT=9449; HTTP_PORT=9086 ;;
  copy-bios-grub) HTTPS_PORT=9450; HTTP_PORT=9087 ;;
esac
INSTALL_TIMEOUT="${INSTALL_TIMEOUT:-3600}"
BOOT_TIMEOUT="${BOOT_TIMEOUT:-1500}"
log() { printf '\n==> [%s] %s\n' "$mode" "$*"; }
fail() {
  printf '\nFAIL [%s]: %s\n' "$mode" "$*" >&2
  for f in "$WORK"/serial-*.log; do [ -f "$f" ] && { echo "--- $f (last 120 lines)" >&2; tail -n 120 "$f" >&2; }; done
  exit 1
}

rm -rf "$WORK"; mkdir -p "$WORK" "$SHOTS"
qemu-img create -q -f qcow2 "$WORK/target.qcow2" 40G

# The answers (a test account; the target named by its serial number). The
# drive has a boot index only so UEFI firmware makes it visible to the
# disc's boot menu, which then sends the messages to the serial port too.
mkdir -p "$WORK/auto"
cat >"$WORK/auto/autoinstall.json" <<'JSON'
{"disk":"/dev/disk/by-id/virtio-nocap-target","encrypt":ENCRYPT,"use_tpm":false,"passphrase":"nocap-test-passphrase",
 "account":{"full_name":"Test Person","username":"tester","password":"Correct-Horse-9"},
 "hostname":"nocap-iso-test","timezone":"Asia/Dubai","keyboard":"us","language":"en","usage":"desktop-web",
 "boot_args":"console=tty0 console=ttyS0,115200 loglevel=6 systemd.show_status=1 rugix.init.quiet=false",
 "then":"poweroff"}
JSON
sed -i "s/ENCRYPT/$locked/" "$WORK/auto/autoinstall.json"
# Locked: the unlock prompt comes before the boot splash, on the system
# console, which is the last console= given; the screen's, so the test can
# type the passphrase there (as a person would).
[ "$locked" = true ] && sed -i 's/console=tty0 console=ttyS0,115200/console=ttyS0,115200 console=tty0/' "$WORK/auto/autoinstall.json"
truncate -s 16M "$WORK/auto.img"
mkfs.vfat -n NOCAPAUTO "$WORK/auto.img" >/dev/null
mcopy -i "$WORK/auto.img" "$WORK/auto/autoinstall.json" ::autoinstall.json


if [ "$fwmode" = uefi ]; then
  code="" vars=""
  for c in /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_CODE.fd; do [ -f "$c" ] && { code="$c"; break; }; done
  for v in /usr/share/OVMF/OVMF_VARS_4M.fd /usr/share/OVMF/OVMF_VARS.fd; do [ -f "$v" ] && { vars="$v"; break; }; done
  [ -n "$code" ] || fail "OVMF isn't installed"
  cp "$vars" "$WORK/vars-install.fd"; cp "$vars" "$WORK/vars-installed.fd"
fi
accel=(-accel tcg)
if [ -w /dev/kvm ]; then accel=(-accel kvm -cpu host); else echo "no KVM: running emulated (slow)"; fi

QEMU_PID=""
qemu() {
  local name="$1"; shift
  local f=()
  [ "$fwmode" = uefi ] && f=(-drive "if=pflash,format=raw,readonly=on,file=$code" -drive "if=pflash,format=raw,file=$WORK/vars-$name.fd")
  rm -f "$WORK/qmp.sock"
  qemu-system-x86_64 "${accel[@]}" -machine q35 -m 4096 -smp 2 "${f[@]}" "$@" \
    -device virtio-net-pci,netdev=n0 \
    -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$HTTPS_PORT-:443,hostfwd=tcp:127.0.0.1:$HTTP_PORT-:80" \
    -device virtio-rng-pci -vga virtio -display none \
    -qmp "unix:$WORK/qmp.sock,server,nowait" \
    -serial "file:$WORK/serial-$name.log" -no-reboot -daemonize -pidfile "$WORK/qemu.pid"
  QEMU_PID="$(cat "$WORK/qemu.pid")"
}
stop_vm() { [ -n "$QEMU_PID" ] && kill "$QEMU_PID" 2>/dev/null || true; QEMU_PID=""; sleep 1; }
trap stop_vm EXIT
running() { [ -n "$QEMU_PID" ] && kill -0 "$QEMU_PID" 2>/dev/null; }

qmp() {
  timeout 30 python3 - "$WORK/qmp.sock" "$@" <<'PY'
import json, socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); f = s.makefile('rw')
f.readline()
def cmd(c, **a):
    f.write(json.dumps({"execute": c, "arguments": a} if a else {"execute": c}) + "\n"); f.flush()
    while True:
        r = json.loads(f.readline())
        if "return" in r or "error" in r: return r
cmd("qmp_capabilities")
op = sys.argv[2]
if op == "shot":
    print(cmd("screendump", filename=sys.argv[3]))
elif op == "powerdown":
    print(cmd("system_powerdown"))
elif op == "type":
    import time
    names = {"-": "minus", "\n": "ret", " ": "spc"}
    for ch in sys.argv[3]:
        cmd("send-key", keys=[{"type": "qcode", "data": names.get(ch, ch)}])
        time.sleep(0.05)
PY
}
# A screenshot as PNG; prints how many distinct colours it has (a blank
# screen has one or two).
shot() {
  running || return 0
  qmp shot "$WORK/s.ppm" >/dev/null 2>&1 || return 0
  python3 - "$WORK/s.ppm" "$SHOTS/$mode-$1.png" <<'PY'
import sys, zlib, struct
d = open(sys.argv[1], 'rb').read()
parts = d.split(b'\n', 3)
w, h = map(int, parts[1].split()); px = parts[3]
raw = b''.join(b'\x00' + px[y * w * 3:(y + 1) * w * 3] for y in range(h))
def chunk(t, b): return struct.pack('>I', len(b)) + t + b + struct.pack('>I', zlib.crc32(t + b) & 0xffffffff)
open(sys.argv[2], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))
colours = len({px[i:i + 3] for i in range(0, min(len(px), w * h * 3), 3 * 97)})
print(colours)
PY
}

# ---- 1. the disc: setup, unattended install --------------------------------------------
log "Starting the installer disc ($(du -h --apparent-size "$iso" | cut -f1), as: $medium)"
case "$medium" in
  cd) boot_disc=(-drive "file=$iso,format=raw,if=none,id=cd,media=cdrom,readonly=on" -device "ide-cd,drive=cd,bootindex=0") ;;
  raw) stick="$iso" ;;
  copy) bash "$OS/test/make-stick.sh" "$iso" "$WORK/stick.img" syslinux || fail "couldn't make the USB stick" ;;
  copy-grub) bash "$OS/test/make-stick.sh" "$iso" "$WORK/stick.img" grub || fail "couldn't make the USB stick" ;;
esac
if [ "$medium" != cd ]; then
  [ "$medium" = raw ] || stick="$WORK/stick.img"
  # Read-only: the setup must neither need to write to it nor install onto it.
  boot_disc=(-device "qemu-xhci,id=xhci" -drive "file=$stick,format=raw,if=none,id=usb,readonly=on"
    -device "usb-storage,bus=xhci.0,drive=usb,removable=on,bootindex=0")
fi
qemu install "${boot_disc[@]}" \
  -drive "file=$WORK/target.qcow2,format=qcow2,if=none,id=t" -device virtio-blk-pci,drive=t,serial=nocap-target,bootindex=5 \
  -drive "file=$WORK/auto.img,format=raw,if=none,id=a" -device virtio-blk-pci,drive=a,serial=nocap-answers,bootindex=9
# Signs the start went wrong: stop at once instead of waiting.
stuck() { grep -a -q -E "Kernel panic|\(initramfs\)|couldn't find its disc|couldn't open its system|couldn't start its system|Emergency mode|emergency shell" "$1" 2>/dev/null; }
progress() { echo "  [$2 s] $(tail -c 4000 "$1" 2>/dev/null | tr -d '\r' | grep -a -v '^\s*$' | tail -n 2 | cut -c1-160 | tr '\n' ' ')"; }
t=0 shot_taken=0
while running; do
  sleep 10; t=$((t + 10))
  [ $((t % 60)) = 0 ] && progress "$WORK/serial-install.log" "$t"
  if stuck "$WORK/serial-install.log"; then shot 01-setup-stuck >/dev/null; stop_vm; fail "the disc's start went wrong"; fi
  if [ "$t" -ge 900 ] && ! grep -a -q "nocap-installer: unattended install onto" "$WORK/serial-install.log"; then
    shot 01-setup-not-started >/dev/null; stop_vm; fail "the unattended install didn't start within 15 minutes"
  fi
  if [ "$shot_taken" = 0 ] && grep -q "nocap-installer: progress: system" "$WORK/serial-install.log" 2>/dev/null; then
    c="$(shot 01-setup-installing)"; echo "setup screen: $c colours"; shot_taken=1
  fi
  grep -q "unattended install FAILED" "$WORK/serial-install.log" 2>/dev/null && { shot 01-setup-failed >/dev/null; fail "the install failed: $(grep -a 'unattended install FAILED' "$WORK/serial-install.log" | tail -1)"; }
  [ "$t" -lt "$INSTALL_TIMEOUT" ] || { shot 01-setup-timeout >/dev/null; fail "the install didn't finish in $INSTALL_TIMEOUT s"; }
done
QEMU_PID=""
grep -a "nocaplive:\|nocap-installer:" "$WORK/serial-install.log" || true
grep -q "nocap-installer: unattended install done" "$WORK/serial-install.log" || fail "the disc stopped before the install finished"
grep -q "nocap-installer: installing from the installer disc\|nocaplive: the installer runs from" "$WORK/serial-install.log" ||
  fail "the setup didn't run from the disc"
if [ "$medium" != cd ]; then
  grep -a -q "nocaplive: the installer runs from /dev/sd" "$WORK/serial-install.log" || fail "the setup didn't run from the USB stick"
fi
log "Installed in about $t s"

# ---- 2. the installed drive on its own ---------------------------------------------------
log "Starting the installed drive"
qemu installed -drive "file=$WORK/target.qcow2,format=qcow2,if=none,id=t" -device virtio-blk-pci,drive=t,serial=nocap-target,bootindex=0
t=0 restarts=0
until curl -fsk --max-time 5 "https://127.0.0.1:$HTTPS_PORT/healthz" 2>/dev/null | grep -q '"status":"ok"'; do
  [ $((t % 60)) = 0 ] && progress "$WORK/serial-installed.log" "$t"
  if stuck "$WORK/serial-installed.log"; then shot 02-installed-stuck >/dev/null; stop_vm; fail "the installed drive's start went wrong"; fi
  if ! running; then
    # The first start may restart once (first-boot steps).
    cp "$WORK/serial-installed.log" "$WORK/serial-installed-$restarts.log" 2>/dev/null || true
    restarts=$((restarts + 1))
    [ "$restarts" -le 1 ] || fail "the installed drive keeps restarting"
    echo "the installed drive restarted by itself; starting it again"
    qemu installed -drive "file=$WORK/target.qcow2,format=qcow2,if=none,id=t" -device virtio-blk-pci,drive=t,serial=nocap-target,bootindex=0
  fi
  # Locked drive: type the passphrase now and then until it opens (the
  # prompt is on the boot splash).
  if [ "$locked" = true ] && [ "$t" -ge 20 ] && [ $((t % 30)) = 0 ] && [ "$t" -le 300 ] && running; then
    shot "02-unlock-$t" >/dev/null || true
    qmp type $'nocap-test-passphrase\n' >/dev/null 2>&1 || true
  fi
  sleep 5; t=$((t + 5))
  [ "$t" -lt "$BOOT_TIMEOUT" ] || { shot 02-installed-timeout >/dev/null; fail "NoCapOS doesn't answer on the installed drive (https)"; }
done
echo "NoCapOS answers over https after about $t s"
# systemd breaks an ordering loop by dropping a job at random (once it was
# udev, and the screen stayed black): there must be none.
if grep -a -q "Found ordering cycle" "$WORK/serial-installed.log"; then
  grep -a "ordering cycle\|Found dependency\|deleted to break" "$WORK/serial-installed.log" | head -n 30
  fail "the installed system has a systemd ordering loop"
fi
code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$HTTP_PORT/")" || true
echo "http (port 80): $code"
[ -n "$code" ] && [ "$code" != 000 ] || fail "NoCapOS doesn't answer on port 80"

tok="$(curl -fsk -X POST -H 'Content-Type: application/json' -d '{"username":"tester","password":"Correct-Horse-9"}' \
  "https://127.0.0.1:$HTTPS_PORT/api/v1/auth/login" | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')" ||
  fail "the account from the setup can't sign in"
api() { curl -fsk --max-time 20 -H "Authorization: Bearer $tok" "https://127.0.0.1:$HTTPS_PORT$1"; }

# The sign-in screen: NoCapOS reports it, and the serial console shows the
# sign-in service starting.
t=0
while :; do
  ha="$(api /api/v1/system/host-access || true)"
  if echo "$ha" | python3 -c 'import sys,json; d=json.load(sys.stdin)["desktop"]; sys.exit(0 if d.get("active") and d.get("sign_in_screen") else 1)' 2>/dev/null; then
    break
  fi
  sleep 5; t=$((t + 5))
  [ "$t" -lt 600 ] || { echo "$ha"; shot 03-no-sign-in >/dev/null; fail "the NoCap sign-in screen didn't come up"; }
done
echo "$ha" | python3 -c 'import sys,json; d=json.load(sys.stdin); print("hostname/usage:", d.get("usage")); print("desktop:", json.dumps(d["desktop"]))'
grep -a -i "greetd\|sign-in\|display manager" "$WORK/serial-installed.log" | tail -n 5 || true
sleep 15
c="$(shot 03-sign-in)"; echo "sign-in screen: $c colours"
[ "${c:-0}" -gt 8 ] || fail "the screen is blank ($c colours)"

os_json="$(api /api/v1/system/os)" || fail "no system status"
echo "$os_json" | python3 -c '
import sys, json
d = json.load(sys.stdin)
assert d.get("image") is True, "not an image install: %s" % d
info = d.get("info") or {}
print("image install:", json.dumps(info))
print("slots:", json.dumps(d.get("slots")))
assert d.get("slots"), "no A/B slot information"
' || fail "NoCapOS doesn't report an image install with A/B slots"

log "Powering off"
qmp powerdown >/dev/null || true
t=0; while running; do sleep 2; t=$((t + 2)); [ "$t" -lt 180 ] || { stop_vm; break; }; done
QEMU_PID=""

# ---- 3. the drive, offline ---------------------------------------------------------------
log "Checking the installed drive's layout"
qemu-img convert -O raw "$WORK/target.qcow2" "$WORK/target.raw"
sfdisk -d "$WORK/target.raw" | tee "$WORK/target.sfdisk"
python3 - "$WORK/target.sfdisk" "$fwmode" <<'PY' || fail "unexpected partition layout"
import re, sys
d = open(sys.argv[1]).read()
parts = {int(m.group(1)): m.group(0) for m in re.finditer(r'(?m)^\S*?(\d+) : .*$', d)}
for n in range(1, 7):
    assert n in parts, "partition %d is missing" % n
size = lambda n: int(re.search(r'size=\s*(\d+)', parts[n]).group(1))
assert size(2) == size(3), "boot A and B differ"
assert size(4) == size(5) and size(4) >= 6 * 1024 * 1024 * 2, "system A and B must both be 6 GiB"
assert "C12A7328" in parts[1].upper(), "partition 1 isn't the EFI startup partition"
if sys.argv[2] == "bios":
    assert 7 in parts, "no partition 7 (BIOS boot)"
    assert re.search(r'start=\s*34,', parts[7]), "the BIOS boot partition isn't at sector 34"
    assert "21686148" in parts[7].upper(), "partition 7 isn't a BIOS boot partition"
print("layout OK: A/B boot and system partitions, data partition")
PY
start1="$(awk -F'[=,]' '/^[^ ]*1 :/ {gsub(/ /,""); print $2}' "$WORK/target.sfdisk")"
mdir -i "$WORK/target.raw@@$((start1 * 512))" ::rugpi | tee "$WORK/rugpi.txt" || fail "no A/B boot selection on the startup partition"
grep -qi "primary" "$WORK/rugpi.txt" || fail "the startup partition has no A/B boot state (rugpi/primary.grubenv)"
mtype -i "$WORK/target.raw@@$((start1 * 512))" ::rugpi/primary.grubenv | tr -d '#' | grep -a = || true
if [ "$locked" = true ]; then
  start6="$(awk -F'[=,]' '/^[^ ]*6 :/ {gsub(/ /,""); print $2}' "$WORK/target.sfdisk")"
  magic="$(dd if="$WORK/target.raw" bs=512 skip="$start6" count=1 status=none | head -c 4)"
  echo "data partition starts with: $magic"
  [ "$magic" = LUKS ] || fail "the data partition isn't locked (LUKS)"
fi
if [ "$fwmode" = bios ]; then
  boot="$(dd if="$WORK/target.raw" bs=1 count=440 status=none | od -An -t x1 | tr -d ' \n' | sed 's/0//g')"
  [ -n "$boot" ] || fail "no BIOS boot code in the first sector"
  echo "BIOS boot code present"
fi
rm -f "$WORK/target.raw"
log "Installer disc checks passed ($mode)"

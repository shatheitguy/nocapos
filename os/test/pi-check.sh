#!/usr/bin/env bash
# pi-check.sh PI_IMAGE: checks the Raspberry Pi image without a Pi:
#   - the partition table (MBR: startup, boot A, boot B, system A);
#   - the startup partition (the firmware's A/B "tryboot" selection) and
#     boot partition A (firmware, Pi 4 and Pi 5 kernels, device trees,
#     config.txt, cmdline.txt);
#   - the system (squashfs): NoCapOS (alfad as /usr/bin/nocapos, cap) for
#     arm64 at this version, NoCap Desktop, the branding (os-release
#     ID=nocapos), the A/B updater (rugix-ctrl) and what persists.
# Booting it needs a real Pi: QEMU's Pi machines don't run the Pi 4/5
# firmware this image starts with.
set -euo pipefail
img="$(realpath "${1:?pi image}")"
OS="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$OS/.." && pwd)"
VERSION="${VERSION:-$(tr -d '[:space:]' <"$ROOT/VERSION")}"
ok() { printf '  ok  %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

tmp="$(mktemp -d)"; loop=""
cleanup() {
  for m in "$tmp"/m*; do sudo umount "$m" 2>/dev/null || true; done
  [ -n "$loop" ] && sudo losetup -d "$loop" 2>/dev/null || true
  sudo rm -rf "$tmp"
}
trap cleanup EXIT

echo "== Partitions"
sfdisk -d "$img" | tee "$tmp/table"
grep -q '^label: dos' "$tmp/table" || fail "not an MBR disk"
loop="$(sudo losetup -f -P -r --show "$img")"
sudo udevadm settle 2>/dev/null || true
sudo blkid "$loop"p* | tee "$tmp/blkid"
[ -b "${loop}p1" ] && [ -b "${loop}p2" ] || fail "no startup/boot partitions"
grep "${loop}p1:" "$tmp/blkid" | grep -q 'TYPE="vfat"' || fail "partition 1 isn't FAT"
grep "${loop}p2:" "$tmp/blkid" | grep -q 'TYPE="vfat"' || fail "partition 2 isn't FAT"
sys="$(grep 'TYPE="squashfs"' "$tmp/blkid" | head -n 1 | cut -d: -f1)"
[ -n "$sys" ] || fail "no system partition (squashfs)"
ok "MBR; startup + boot FAT partitions; system partition $sys (squashfs)"

echo "== Startup partition"
mkdir -p "$tmp/m1" "$tmp/m2" "$tmp/m3"
sudo mount -r "${loop}p1" "$tmp/m1"
ls -la "$tmp/m1"
[ -f "$tmp/m1/autoboot.txt" ] || fail "no autoboot.txt (A/B tryboot selection)"
cat "$tmp/m1/autoboot.txt"
grep -q "tryboot_a_b=1" "$tmp/m1/autoboot.txt" || fail "autoboot.txt doesn't select A/B tryboot"
ok "autoboot.txt with tryboot A/B"

echo "== Boot partition A"
sudo mount -r "${loop}p2" "$tmp/m2"
ls "$tmp/m2" | head -n 60
for f in config.txt cmdline.txt; do [ -f "$tmp/m2/$f" ] || fail "boot partition has no $f"; done
ls "$tmp/m2"/kernel*.img >/dev/null 2>&1 || ls "$tmp/m2"/vmlinuz* >/dev/null 2>&1 || fail "no kernel on the boot partition"
ls "$tmp/m2"/bcm2711-rpi-4-b.dtb >/dev/null 2>&1 || fail "no Pi 4 device tree"
ls "$tmp/m2"/bcm2712-rpi-5-b.dtb >/dev/null 2>&1 || fail "no Pi 5 device tree"
echo "cmdline.txt: $(cat "$tmp/m2/cmdline.txt")"
ok "config.txt, cmdline.txt, kernel, Pi 4 and Pi 5 device trees"

echo "== System"
sudo mount -r -t squashfs "$sys" "$tmp/m3"
R="$tmp/m3"
grep -q '^ID=nocapos' "$R/usr/lib/os-release" || fail "os-release isn't NoCapOS"
grep -q '^ID_LIKE=debian' "$R/usr/lib/os-release" || fail "os-release has no ID_LIKE=debian"
grep -E '^(PRETTY_NAME|VERSION_ID)=' "$R/usr/lib/os-release" || true
ok "os-release: ID=nocapos, ID_LIKE=debian"
for f in usr/bin/nocapos usr/bin/cap; do
  [ -x "$R/$f" ] || fail "$f is missing"
  file -b "$R/$f" | grep -q 'aarch64\|ARM aarch64' || fail "$f isn't an arm64 program: $(file -b "$R/$f")"
done
grep -a -q "$VERSION" "$R/usr/bin/nocapos" || fail "alfad isn't version $VERSION"
ok "alfad (/usr/bin/nocapos) and cap: arm64, version $VERSION"
for p in nocapos-core nocapos-image nocapos-branding nocap-desktop; do
  grep -q "^Package: $p\$" "$R/var/lib/dpkg/status" || fail "package $p isn't installed"
done
ok "packages: nocapos-core, nocapos-image, nocapos-branding, nocap-desktop"
shell="$(sudo find "$R/usr" "$R/opt" -name nocap-shell -type f 2>/dev/null | head -n 1)"
[ -n "$shell" ] || fail "NoCap Shell isn't in the system"
file -b "$shell" | grep -q aarch64 || fail "nocap-shell isn't arm64"
ok "NoCap Shell: ${shell#"$R"}"
[ -d "$R/usr/share/plymouth/themes/nocapos" ] || fail "no NoCap boot splash"
ok "boot splash theme"
command -v rugix-ctrl >/dev/null 2>&1 || true
[ -x "$R/usr/bin/rugix-ctrl" ] || fail "no A/B updater (rugix-ctrl)"
[ -f "$R/etc/rugix/state/nocapos.toml" ] || fail "no persistence list"
[ -f "$R/usr/lib/systemd/system/nocapos.service" ] || [ -f "$R/lib/systemd/system/nocapos.service" ] || fail "no nocapos.service"
ok "rugix-ctrl, persistence list, nocapos.service"
echo "Pi image checks passed"

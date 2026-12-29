#!/usr/bin/env bash
# nocapos-root-test.sh: the initramfs script nocapos-root against a fake
# /sys and /dev: the drive layout of the installer disc (BIOS boot partition
# first), a flashed image, and NVMe names.
set -euo pipefail
S="$(cd "$(dirname "$0")/.." && pwd)/packaging/nocapos-image/root/usr/share/initramfs-tools/scripts/local-premount/nocapos-root"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fake() { # disk part...
  rm -rf "${T:?}"/*; mkdir -p "$T/proc" "$T/conf" "$T/dev/disk/by-partuuid" "$T/sys/block/$1" "$T/sys/class/block"
  local disk="$1"; shift
  for p in "$@"; do
    n="${p##*:}"; name="${p%%:*}"
    mkdir -p "$T/sys/block/$disk/$name"; echo "$n" >"$T/sys/block/$disk/$name/partition"
    ln -s "../../block/$disk/$name" "$T/sys/class/block/$name"
    ln -s "../../$name" "$T/dev/disk/by-partuuid/uuid-$n"
  done
}
run() { # cmdline root
  echo "$1" >"$T/proc/cmdline"; rm -f "$T/conf/param.conf"
  NOCAP_ROOT_TEST="$T" ROOT="$2" sh "$S"
  cat "$T/conf/param.conf" 2>/dev/null || true
}
check() { [ "$1" = "$2" ] || { echo "FAIL: $3: got '$1', want '$2'"; exit 1; }; echo "ok: $3"; }

fake vda vda1:1 vda2:2 vda3:3 vda4:4 vda5:5 vda6:6 vda7:7
check "$(run 'ro nocap.bootpart=3 quiet' PARTUUID=uuid-4 | tail -n1)" "ROOT=/dev/vda5" "update into B names system A: B's system is used"
check "$(run 'ro nocap.bootpart=2' PARTUUID=uuid-5 | tail -n1)" "ROOT=/dev/vda4" "update into A names system B: A's system is used"
check "$(run 'ro nocap.bootpart=3' PARTUUID=uuid-5 | grep -c ROOT= || true)" "0" "right root: nothing changes"
check "$(run 'ro quiet' PARTUUID=uuid-4 | grep -c ROOT= || true)" "0" "no nocap.bootpart (older boot entry): nothing changes"
check "$(run 'ro nocap.bootpart=3' /dev/vda4 | tail -n1)" "ROOT=/dev/vda5" "root= as a device"
fake nvme0n1 nvme0n1p1:1 nvme0n1p2:2 nvme0n1p3:3 nvme0n1p4:4 nvme0n1p5:5 nvme0n1p6:6 nvme0n1p7:7
check "$(run 'nocap.bootpart=3' PARTUUID=uuid-4 | tail -n1)" "ROOT=/dev/nvme0n1p5" "NVMe"
echo "nocapos-root: all checks passed"

#!/usr/bin/env bash
# disc-smoke.sh [WORKDIR]: a quick check of the installer disc's start, without
# building the system image. os/iso/make-disc.sh makes a disc around a
# stand-in start-up (this machine's kernel and a tiny initramfs that reports
# its command line on the serial port), and QEMU starts it every way it can
# reach a PC: as a DVD, as a raw-written USB stick and as a stick made like a
# file-copy USB writer makes one (os/test/make-stick.sh, Syslinux), each with
# UEFI and BIOS. Each start must reach the kernel with this disc's ID.
# Runs on Debian 13 with: grub-common grub-pc-bin grub-efi-amd64-bin isolinux
# syslinux syslinux-common xorriso mtools dosfstools fdisk qemu-system-x86
# ovmf busybox-static cpio linux-image-amd64.
set -euo pipefail
OS="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(realpath -m "${1:-$OS/build/disc-smoke}")"
rm -rf "$WORK"; mkdir -p "$WORK/tree/nocapos" "$WORK/init/bin"

kernel="$(ls /boot/vmlinuz-* | head -n 1)"
[ -f "$kernel" ] || { echo "no kernel in /boot" >&2; exit 1; }
cp "$kernel" "$WORK/tree/nocapos/vmlinuz"
cp /bin/busybox "$WORK/init/bin/busybox"
cat >"$WORK/init/init" <<'EOF'
#!/bin/busybox sh
/bin/busybox mkdir -p /proc /dev
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t devtmpfs dev /dev
echo "NOCAP-SMOKE cmdline: $(/bin/busybox cat /proc/cmdline)" >/dev/ttyS0
/bin/busybox poweroff -f
EOF
chmod 755 "$WORK/init/init"
(cd "$WORK/init" && find . | cpio -o -H newc --quiet | gzip -1 >"$WORK/tree/nocapos/initrd.img")
medium="$(head -c 8 /dev/urandom | od -An -t x1 | tr -d ' \n')"
echo "$medium" >"$WORK/tree/nocapos/medium-id"
echo "0.0.0-smoke" >"$WORK/tree/nocapos/VERSION"
head -c 1048576 /dev/zero >"$WORK/tree/nocapos/system.img"

bash "$OS/iso/make-disc.sh" "$WORK/tree" "$WORK/smoke.iso" NOCAPOS_SMOKE
bash "$OS/test/make-stick.sh" "$WORK/smoke.iso" "$WORK/stick.img" syslinux >"$WORK/stick.log" 2>&1 ||
  { cat "$WORK/stick.log"; exit 1; }

code="" vars=""
for c in /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_CODE.fd; do [ -f "$c" ] && { code="$c"; break; }; done
for v in /usr/share/OVMF/OVMF_VARS_4M.fd /usr/share/OVMF/OVMF_VARS.fd; do [ -f "$v" ] && { vars="$v"; break; }; done
accel=(-accel tcg)
[ -w /dev/kvm ] && accel=(-accel kvm)

failed=0
for medium_kind in cd raw copy; do
  for fw in bios uefi; do
    name="$medium_kind-$fw"
    case "$medium_kind" in
      cd) dev=(-drive "file=$WORK/smoke.iso,format=raw,if=none,id=d,media=cdrom,readonly=on" -device "ide-cd,drive=d,bootindex=0") ;;
      raw) dev=(-device "qemu-xhci,id=x" -drive "file=$WORK/smoke.iso,format=raw,if=none,id=d,readonly=on" -device "usb-storage,bus=x.0,drive=d,removable=on,bootindex=0") ;;
      copy) dev=(-device "qemu-xhci,id=x" -drive "file=$WORK/stick.img,format=raw,if=none,id=d,readonly=on" -device "usb-storage,bus=x.0,drive=d,removable=on,bootindex=0") ;;
    esac
    f=()
    if [ "$fw" = uefi ]; then
      cp "$vars" "$WORK/vars-$name.fd"
      f=(-drive "if=pflash,format=raw,readonly=on,file=$code" -drive "if=pflash,format=raw,file=$WORK/vars-$name.fd")
    fi
    timeout 240 qemu-system-x86_64 "${accel[@]}" -machine q35 -m 1024 "${f[@]}" "${dev[@]}" -display none \
      -serial "file:$WORK/serial-$name.log" -no-reboot >/dev/null 2>&1 || true
    if grep -a -q "NOCAP-SMOKE cmdline:.*nocapos.medium=$medium" "$WORK/serial-$name.log"; then
      echo "ok   $name: $(grep -a 'NOCAP-SMOKE' "$WORK/serial-$name.log" | head -n 1 | cut -c1-160)"
    else
      echo "FAIL $name"; tail -c 2000 "$WORK/serial-$name.log" | tr -d '\r' | tail -n 15; failed=1
    fi
  done
done
exit "$failed"

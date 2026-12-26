#!/usr/bin/env bash
# make-stick.sh ISO STICK syslinux|grub: a USB stick image made the way
# file-copy USB writers make one from the installer disc, for iso-test.sh:
#   - an MBR partition table with one FAT32 partition, marked bootable;
#   - the volume renamed (FAT names are 11 upper-case characters at most);
#   - the ISO's files copied onto it;
#   - boot code that isn't the disc's own:
#       syslinux  this machine's Syslinux (boot sector, ldlinux.sys and
#                 ldlinux.c32) plus a /syslinux.cfg that hands over to the
#                 disc's isolinux/isolinux.cfg, as such writers do;
#       grub      this machine's GRUB, installed onto the stick (its own core
#                 and modules; the disc's boot/grub/grub.cfg is kept).
#   UEFI starts EFI/BOOT/BOOTX64.EFI from the copied files either way.
# Needs: xorriso, sfdisk, mkfs.fat, mtools; syslinux: syslinux; grub: sudo,
# losetup, grub-install (grub-pc-bin).
set -euo pipefail
iso="$(realpath "${1:?iso}")"
stick="$(realpath -m "${2:?stick image}")"
kind="${3:?syslinux or grub}"
LABEL="${STICK_LABEL:-NOCAPOS_015}"
export MTOOLS_SKIP_CHECK=1

tmp="$(mktemp -d)"
loop=""
cleanup() {
  [ -n "$loop" ] && { sudo umount "$tmp/mnt" 2>/dev/null || true; sudo losetup -d "$loop" 2>/dev/null || true; }
  chmod -R u+w "$tmp" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

echo "==> The disc's files"
xorriso -osirrox on -indev "$iso" -extract / "$tmp/files" 2>&1 | tail -n 2
chmod -R u+w "$tmp/files"
[ -f "$tmp/files/nocapos/system.img" ] || { echo "no nocapos/system.img on the disc" >&2; exit 1; }
need=$(( $(du -sm "$tmp/files" | cut -f1) + 512 ))
echo "files: $(du -sh "$tmp/files" | cut -f1); stick: $need MiB"

echo "==> FAT32 stick, volume $LABEL"
rm -f "$stick"
truncate -s "${need}M" "$stick"
printf 'label: dos\nstart=2048, type=c, bootable\n' | sfdisk -q "$stick"
sectors=$(( need * 2048 - 2048 ))
mkfs.fat -F 32 -n "$LABEL" --offset 2048 "$stick" $(( sectors / 2 )) >/dev/null
fat="$stick@@1048576"
# Each top-level entry, so dot files come along too.
for f in "$tmp/files"/* "$tmp/files"/.[!.]*; do
  [ -e "$f" ] || continue
  mcopy -s -i "$fat" "$f" ::/
done
mdir -i "$fat" ::/ | head -n 20
mdir -i "$fat" ::/nocapos

case "$kind" in
  syslinux)
    echo "==> Syslinux boot code ($(syslinux --version 2>&1 | head -n 1))"
    syslinux --offset 1048576 --install "$stick"
    mbr=""
    for m in /usr/lib/syslinux/mbr/mbr.bin /usr/lib/SYSLINUX/mbr.bin /usr/share/syslinux/mbr.bin; do [ -f "$m" ] && { mbr="$m"; break; }; done
    [ -n "$mbr" ] || { echo "no Syslinux mbr.bin" >&2; exit 1; }
    dd if="$mbr" of="$stick" bs=440 count=1 conv=notrunc status=none
    # Hand over to the disc's own Syslinux config.
    printf 'DEFAULT loadconfig\n\nLABEL loadconfig\n  CONFIG /isolinux/isolinux.cfg\n  APPEND /isolinux/\n' >"$tmp/syslinux.cfg"
    mcopy -o -i "$fat" "$tmp/syslinux.cfg" ::/syslinux.cfg
    ;;
  grub)
    echo "==> GRUB boot code ($(grub-install --version))"
    loop="$(sudo losetup -f -P --show "$stick")"
    sudo udevadm settle 2>/dev/null || true
    mkdir -p "$tmp/mnt"
    sudo mount "${loop}p1" "$tmp/mnt"
    sudo grub-install --target=i386-pc --boot-directory="$tmp/mnt/boot" --modules="part_msdos fat" "$loop"
    ls "$tmp/mnt/boot/grub" | head -n 20
    [ -f "$tmp/mnt/boot/grub/grub.cfg" ] || { echo "the disc's grub.cfg is gone" >&2; exit 1; }
    sudo umount "$tmp/mnt"
    sudo losetup -d "$loop"; loop=""
    ;;
  *) echo "unknown boot code $kind" >&2; exit 2 ;;
esac
sfdisk -d "$stick"
echo "stick: $stick"

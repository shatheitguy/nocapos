#!/usr/bin/env bash
# make-disc.sh TREE ISO LABEL: the installer disc's start (UEFI and BIOS)
# around TREE, which already holds nocapos/ (vmlinuz, initrd.img, medium-id,
# VERSION, ...). Called by os/scripts/make-iso.sh; os/test/disc-smoke.sh
# runs it with a stand-in kernel.
#
# The same disc has to start however it reaches the PC:
#   - burnt to a DVD, or written byte for byte to a USB stick (raw writers):
#     the El Torito images and the hybrid first sector below;
#   - its files copied onto a FAT32 stick by a file-copy USB writer, which
#     renames the volume and puts its own boot code on the stick:
#       UEFI  EFI/BOOT/BOOTX64.EFI is our own GRUB with every module it needs
#             built in, so nothing on the stick has to match its version;
#       BIOS  isolinux/ holds a Syslinux start (isolinux.cfg needs no extra
#             modules), the way such writers expect it. There's no
#             boot/grub/i386-pc folder on purpose: a writer that finds one
#             installs its own GRUB core, which then can't load modules of
#             another GRUB version.
#   - an ISO file on a multi-image stick: the start-up looks for it.
# Nothing finds the disc by its volume name: GRUB looks for the marker file
# nocapos/id-MEDIUM and the start-up for nocapos/medium-id (both unique to
# this build).
set -euo pipefail
tree="$(realpath "${1:?tree}")"
iso="$(realpath -m "${2:?iso}")"
label="${3:?volume label}"
OS="$(cd "$(dirname "$0")/.." && pwd)"
medium="$(tr -d '[:space:]' <"$tree/nocapos/medium-id")"
version="$(tr -d '[:space:]' <"$tree/nocapos/VERSION")"
[ -n "$medium" ] && [ -f "$tree/nocapos/vmlinuz" ] && [ -f "$tree/nocapos/initrd.img" ] || {
  echo "make-disc: $tree needs nocapos/medium-id, vmlinuz and initrd.img" >&2; exit 1; }

GRUB_BIOS="${GRUB_BIOS:-/usr/lib/grub/i386-pc}"
GRUB_EFI="${GRUB_EFI:-/usr/lib/grub/x86_64-efi}"
ISOLINUX_BIN="${ISOLINUX_BIN:-/usr/lib/ISOLINUX/isolinux.bin}"
LDLINUX_C32="${LDLINUX_C32:-/usr/lib/syslinux/modules/bios/ldlinux.c32}"
for f in "$GRUB_BIOS/boot_hybrid.img" "$GRUB_BIOS/cdboot.img" "$GRUB_EFI/normal.mod" "$ISOLINUX_BIN" "$LDLINUX_C32"; do
  [ -f "$f" ] || { echo "make-disc: $f is missing (grub-pc-bin, grub-efi-amd64-bin, isolinux, syslinux-common)" >&2; exit 1; }
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
marker="/nocapos/id-$medium"
: >"$tree$marker"

# ---- GRUB: the menu, and the first config built into GRUB itself --------------------
mkdir -p "$tree/boot/grub"
sed -e "s/@MEDIUM@/$medium/g" -e "s/@VERSION@/$version/g" "$OS/iso/grub.cfg" >"$tree/boot/grub/grub.cfg"
cat >"$tmp/early.cfg" <<EOF
search --no-floppy --file --set=root $marker
set prefix=(\$root)/boot/grub
EOF
mods="normal configfile linux search search_fs_file search_label search_fs_uuid part_msdos part_gpt
  iso9660 udf fat exfat ntfs ext2 test echo keystatus all_video gfxterm reboot halt sleep ls cat
  minicmd gzio loadenv regexp true"
# shellcheck disable=SC2086
grub-mkimage -d "$GRUB_EFI" -O x86_64-efi -o "$tmp/BOOTX64.EFI" -p /boot/grub -c "$tmp/early.cfg" \
  $mods efifwsetup
# shellcheck disable=SC2086
grub-mkimage -d "$GRUB_BIOS" -O i386-pc-eltorito -o "$tmp/bios.img" -p /boot/grub -c "$tmp/early.cfg" -C xz \
  $mods biosdisk
mkdir -p "$tree/EFI/BOOT" "$tree/boot/nocapos"
cp "$tmp/BOOTX64.EFI" "$tree/EFI/BOOT/BOOTX64.EFI"
cp "$tmp/bios.img" "$tree/boot/nocapos/bios.img"
# The EFI system image for El Torito and the disc's EFI partition.
efikb=$(( ($(stat -c %s "$tmp/BOOTX64.EFI") / 1024) + 512 ))
mkfs.vfat -C -n NOCAPEFI "$tree/boot/nocapos/efi.img" "$efikb" >/dev/null
mmd -i "$tree/boot/nocapos/efi.img" ::/EFI ::/EFI/BOOT
mcopy -i "$tree/boot/nocapos/efi.img" "$tmp/BOOTX64.EFI" ::/EFI/BOOT/BOOTX64.EFI
echo "GRUB: BOOTX64.EFI $(stat -c %s "$tmp/BOOTX64.EFI") bytes, BIOS $(stat -c %s "$tmp/bios.img") bytes"

# ---- Syslinux, for sticks a file-copy writer makes ------------------------------------
mkdir -p "$tree/isolinux"
cp "$ISOLINUX_BIN" "$LDLINUX_C32" "$tree/isolinux/"
cat >"$tree/isolinux/isolinux.cfg" <<EOF
# NoCapOS $version installer, for USB sticks a file-copy writer made (BIOS).
# Only built-in directives: no other Syslinux modules have to match.
DEFAULT nocapos
PROMPT 0
TIMEOUT 0
LABEL nocapos
  LINUX /nocapos/vmlinuz
  APPEND initrd=/nocapos/initrd.img boot=nocaplive nocapos.medium=$medium quiet splash loglevel=3 vt.global_cursor_default=0
EOF

# ---- the disc ------------------------------------------------------------------------
# A FAT32 stick can't hold a file of 4 GiB or more.
big="$(find "$tree" -type f -size +4194303k)"
[ -z "$big" ] || { echo "make-disc: files too big for a FAT32 stick: $big" >&2; exit 1; }
[ ! -d "$tree/boot/grub/i386-pc" ] || { echo "make-disc: boot/grub/i386-pc must not be on the disc" >&2; exit 1; }
rm -f "$iso"
xorriso -as mkisofs -o "$iso" -V "$label" -r -J -joliet-long -iso-level 3 \
  -b boot/nocapos/bios.img -no-emul-boot -boot-load-size 4 -boot-info-table --grub2-boot-info \
  --grub2-mbr "$GRUB_BIOS/boot_hybrid.img" \
  --efi-boot boot/nocapos/efi.img -efi-boot-part --efi-boot-image --protective-msdos-label \
  "$tree" 2>&1 | tail -n 5

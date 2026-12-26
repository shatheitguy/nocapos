#!/usr/bin/env bash
# make-iso.sh PC_IMAGE ISO: the NoCapOS installer disc (x86_64) from the PC
# system image. One hybrid ISO that starts on UEFI and BIOS PCs, from a
# DVD, a USB stick it was written to, or a stick a tool copied its files to:
#   boot/grub/grub.cfg       starts the setup at once (os/iso/grub.cfg)
#   nocapos/vmlinuz          the system image's kernel
#   nocapos/initrd.img       its start-up, plus finding the disc and running
#                            the system from it (os/iso/initramfs)
#   nocapos/system.img       system partition A (the read-only squashfs): the
#                            disc runs it, and the setup writes it
#   nocapos/config.img.gz    the startup partition (EFI, A/B selection)
#   nocapos/boot.img.gz      boot partition A (kernel, initrd, boot entry)
#   nocapos/layout.sfdisk    the image's partition IDs (the boot entry names
#                            the system partition by its ID)
#   nocapos/bios-mbr.bin     GRUB's BIOS boot code and core image, so the
#   nocapos/bios-core.img    installed drive also starts without UEFI
# The setup (cmd/nocap-installer) writes these onto the chosen drive.
# Needs (Linux, sudo): losetup, sfdisk, unsquashfs, docker, grub-mkimage
# with grub-pc-bin and grub-efi-amd64-bin, xorriso, mtools. The disc's own
# boot loaders come from Debian 13 (made in a container).
set -euo pipefail
src="$(realpath "${1:?pc image}")"
iso="$(realpath -m "${2:?iso}")"
OS="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$OS/.." && pwd)"
VERSION="${VERSION:-$(tr -d '[:space:]' <"$ROOT/VERSION")}"

need=()
command -v grub-mkimage >/dev/null || need+=(grub-common)
[ -d /usr/lib/grub/i386-pc ] || need+=(grub-pc-bin)
[ -d /usr/lib/grub/x86_64-efi ] || need+=(grub-efi-amd64-bin)
command -v xorriso >/dev/null || need+=(xorriso)
command -v mcopy >/dev/null || need+=(mtools)
command -v unsquashfs >/dev/null || need+=(squashfs-tools)
if [ "${#need[@]}" -gt 0 ]; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${need[@]}" >/dev/null
fi

tmp="$(mktemp -d)"
loop=""; bloop=""
cleanup() {
  sudo umount "$tmp/boot" 2>/dev/null || true
  [ -n "$loop" ] && sudo losetup -d "$loop" 2>/dev/null || true
  [ -n "$bloop" ] && sudo losetup -d "$bloop" 2>/dev/null || true
  sudo rm -rf "$tmp"
}
trap cleanup EXIT
tree="$tmp/iso"
mkdir -p "$tree/nocapos" "$tree/boot/grub" "$tmp/boot" "$tmp/initrd"

loop="$(sudo losetup -f -P -r --show "$src")"
sudo udevadm settle 2>/dev/null || true
for n in 1 2 4; do [ -b "${loop}p$n" ] || { echo "no partition $n in $src" >&2; exit 1; }; done

echo "==> Partitions of the system image"
sfdisk -d "$src" | tee "$tree/nocapos/layout.sfdisk"

echo "==> Startup and boot partitions"
sudo dd if="${loop}p1" bs=4M status=none | gzip -9 >"$tree/nocapos/config.img.gz"
sudo dd if="${loop}p2" bs=4M status=none | gzip -9 >"$tree/nocapos/boot.img.gz"

echo "==> System partition (squashfs, trimmed to its own size)"
used="$(sudo dd if="${loop}p4" bs=1 skip=40 count=8 status=none | od -An -t u8 | tr -d ' ')"
magic="$(sudo dd if="${loop}p4" bs=4 count=1 status=none | od -An -t x1 | tr -d ' ')"
[ "$magic" = 68737173 ] || { echo "partition 4 isn't a squashfs (magic $magic)" >&2; exit 1; }
blocks=$(((used + 4095) / 4096))
sudo dd if="${loop}p4" of="$tree/nocapos/system.img" bs=4096 count="$blocks" status=none
sudo chown "$(id -u):$(id -g)" "$tree/nocapos/system.img"
echo "system: $used bytes"

echo "==> Kernel"
sudo mount -r "${loop}p2" "$tmp/boot"
ls -la "$tmp/boot"
echo "--- boot entry (boot partition A):"
sudo cat "$tmp/boot/grub.cfg" 2>/dev/null || true
echo "---"
kernel=""
for k in "$tmp/boot/vmlinuz" "$tmp/boot"/vmlinuz-*; do [ -f "$k" ] && { kernel="$k"; break; }; done
unsquashfs -q -n -d "$tmp/root" "$tree/nocapos/system.img" 'usr/lib/modules' 'boot' >/dev/null 2>&1 ||
  unsquashfs -q -n -d "$tmp/root" "$tree/nocapos/system.img" 'usr/lib/modules' >/dev/null
kver="$(ls "$tmp/root/usr/lib/modules" | head -n 1)"
[ -n "$kver" ] || { echo "no kernel modules in the system image" >&2; exit 1; }
if [ -z "$kernel" ]; then
  for k in "$tmp/root/boot/vmlinuz-$kver" "$tmp/root/boot/vmlinuz"; do [ -f "$k" ] && { kernel="$k"; break; }; done
fi
[ -n "$kernel" ] || { echo "no kernel found" >&2; exit 1; }
mkdir -p "$tmp/bootcfg"
sudo sh -c "cp $tmp/boot/config-* $tmp/bootcfg/ 2>/dev/null" || true
sudo cp "$kernel" "$tree/nocapos/vmlinuz"
sudo chown "$(id -u):$(id -g)" "$tree/nocapos/vmlinuz"
sudo umount "$tmp/boot"
echo "kernel $kver ($(basename "$kernel"))"

echo "--- the system's fstab and Rugix settings (the disc runs without them):"
unsquashfs -cat "$tree/nocapos/system.img" etc/fstab 2>/dev/null || true
unsquashfs -cat "$tree/nocapos/system.img" etc/rugix/system.toml 2>/dev/null | grep -v '^#' || true
ls -la "$tmp/root/usr/lib/modules/$kver" | head -n 5
echo "---"

echo "==> Start-up for the disc (initramfs)"
# The kernel's build configuration, when the image has it (mkinitramfs
# checks the compression against it).
mkdir -p "$tmp/kboot"
for c in "$tmp/root/boot/config-$kver" "$tmp/bootcfg/config-$kver"; do [ -f "$c" ] && cp "$c" "$tmp/kboot/"; done
docker run --rm -v "$tmp/root/usr/lib/modules:/usr/lib/modules:ro" -v "$tmp/kboot:/boot:ro" -v "$OS/iso/initramfs:/cfg:ro" \
  -v "$tmp/initrd:/out" debian:trixie bash /cfg/build-initrd.sh "$kver" /out/initrd.img
sudo cp "$tmp/initrd/initrd.img" "$tree/nocapos/initrd.img"
sudo chown "$(id -u):$(id -g)" "$tree/nocapos/initrd.img"

echo "==> BIOS start for installed drives (GRUB core in partition 7)"
# The first-stage boot entry on the startup partition (rugpi/grub.cfg) is
# the same one UEFI starts; GRUB's BIOS core carries every module it needs.
grub-mkimage -O i386-pc -o "$tmp/core.img" -p '(,gpt1)/rugpi' -C xz \
  biosdisk part_gpt part_msdos fat ext2 normal configfile linux echo test regexp loadenv \
  hashsum gcry_sha1 crypto keystatus sleep reboot halt gzio xzio search search_fs_uuid search_label \
  search_fs_file ls cat minicmd all_video gfxterm terminal
core_size="$(stat -c %s "$tmp/core.img")"
echo "core.img: $core_size bytes"
[ "$core_size" -le $((2014 * 512)) ] || { echo "GRUB's BIOS core is too big for partition 7" >&2; exit 1; }
# Lay it into a disk like the installed one (partition 7 at sectors
# 34-2047), then keep the first sector's boot code and partition 7.
truncate -s 64M "$tmp/bios.img"
printf 'label: gpt\nfirst-lba: 34\nstart=2048, size=65536, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B\nstart=34, size=2014, type=21686148-6449-6E6F-744E-656564454649\n' |
  sfdisk -q "$tmp/bios.img"
sfdisk -d "$tmp/bios.img"
mkdir -p "$tmp/grubdir"
cp /usr/lib/grub/i386-pc/boot.img "$tmp/core.img" "$tmp/grubdir/"
bloop="$(sudo losetup -f --show "$tmp/bios.img")"
sudo grub-bios-setup -d "$tmp/grubdir" -b boot.img -c core.img "$bloop"
sudo losetup -d "$bloop"; bloop=""
dd if="$tmp/bios.img" of="$tree/nocapos/bios-mbr.bin" bs=440 count=1 status=none
dd if="$tmp/bios.img" of="$tree/nocapos/bios-core.img" bs=512 skip=34 count=2014 status=none

echo "==> Disc"
medium="$(head -c 8 /dev/urandom | od -An -t x1 | tr -d ' \n')"
echo "$medium" >"$tree/nocapos/medium-id"
echo "$VERSION" >"$tree/nocapos/VERSION"
label="NOCAPOS_$(echo "$VERSION" | tr -c 'A-Za-z0-9\n' '_' | tr 'a-z' 'A-Z')"
label="${label:0:32}"
# In a Debian 13 container: the disc's GRUB and Syslinux are Debian's, the
# same files Debian's own discs carry.
mkdir -p "$(dirname "$iso")"
docker run --rm -e "OWNER=$(id -u):$(id -g)" -v "$OS/iso:/iso:ro" -v "$tree:/tree" -v "$(dirname "$iso"):/out" debian:trixie bash -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends grub-common grub-pc-bin grub-efi-amd64-bin isolinux syslinux-common \
    xorriso mtools dosfstools >/dev/null
  dpkg-query -W grub-common isolinux
  bash /iso/make-disc.sh /tree "/out/$1" "$2"
  chown -R "$OWNER" /tree "/out/$1"' make-disc "$(basename "$iso")" "$label"
ls -la "$tree/nocapos"
size="$(stat -c %s "$iso")"
echo "ISO: $iso ($((size / 1048576)) MiB)"
if [ "$size" -ge $((2048 * 1048576)) ]; then
  echo "the ISO is over 2048 MiB (GitHub's limit for a release file)" >&2
  exit 1
fi

#!/usr/bin/env bash
# build-initrd.sh KVER OUT: the installer disc's start-up (initramfs), made
# in a Debian 13 container for the system image's own kernel. The image's
# modules are mounted at /usr/lib/modules; this folder at /cfg.
set -euo pipefail
kver="${1:?kernel version}"
out="${2:?output}"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends initramfs-tools busybox udev kmod cpio zstd util-linux >/dev/null
install -m 0644 /cfg/nocaplive /etc/initramfs-tools/scripts/nocaplive
install -m 0644 /cfg/nocaplive /usr/share/initramfs-tools/scripts/nocaplive
grep -v '^#' /cfg/modules >>/etc/initramfs-tools/modules
sed -i 's/^MODULES=.*/MODULES=most/; s/^COMPRESS=.*/COMPRESS=gzip/' /etc/initramfs-tools/initramfs.conf
sed -i 's/^#\?BUSYBOX=.*/BUSYBOX=y/' /etc/initramfs-tools/initramfs.conf
# blkid (util-linux): which drives may hold the disc, and the unattended-install drive.
cat >/etc/initramfs-tools/hooks/nocaplive <<'HOOK'
#!/bin/sh
[ "$1" = prereqs ] && exit 0
. /usr/share/initramfs-tools/hook-functions
copy_exec /usr/sbin/blkid /sbin
HOOK
chmod 755 /etc/initramfs-tools/hooks/nocaplive
mkinitramfs -o "$out" "$kver"
ls -la "$out"
# What went in: the boot script, busybox, blkid, the disc's modules.
lsinitramfs "$out" >/tmp/initrd.list
grep -E 'scripts/nocaplive|bin/busybox|sbin/blkid|/(isofs|squashfs|overlay|loop|sr_mod|virtio_blk|ahci|vfat|exfat|ntfs3|usb-storage|xhci-pci)\.ko' /tmp/initrd.list || true
grep -q 'scripts/nocaplive' /tmp/initrd.list || { echo "the boot script isn't in the initramfs" >&2; exit 1; }

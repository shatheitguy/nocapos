#!/usr/bin/env bash
# release-files.sh TARGET: a target's release files in os/build/release/:
#   nocapos-VERSION-amd64.iso          PC: the installer disc (UEFI and BIOS;
#                                      burn it, or write it to a USB stick)
#   nocapos-VERSION-pi-arm64.img.xz    Raspberry Pi: flash it to the card
#   ... .sha256                        their SHA-256 checksums
#   nocapos-TARGET.rugixb              system update bundle (signed when the
#                                      signing secrets are set; .signed marks it)
#   nocapos-TARGET.rugixb.hash         its Rugix bundle hash (for the manifest)
#   nocapos-TARGET.packages.tsv        what's inside (for the security refresh)
# The PC's installer disc must already be built (os/build/nocapos.iso, by
# scripts/make-iso.sh) and tested.
set -euo pipefail
t="${1:?pc or pi}"
OS="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$OS/.." && pwd)"
VERSION="${VERSION:-$(tr -d '[:space:]' <"$ROOT/VERSION")}"
B="$OS/build"
R="$B/release"
mkdir -p "$R"

bash "$OS/scripts/signing.sh" sign "$B/$t.rugixb"
bash "$OS/scripts/build.sh" bundle-hash "$t"
cp "$B/$t.rugixb" "$R/nocapos-$t.rugixb"
cp "$B/$t.hash" "$R/nocapos-$t.rugixb.hash"
[ -f "$B/$t.rugixb.signed" ] && touch "$R/nocapos-$t.rugixb.signed"
[ -f "$B/$t.packages.tsv" ] || bash "$OS/scripts/image-report.sh" "$B/$t.img" >/dev/null
cp "$B/$t.packages.tsv" "$R/nocapos-$t.packages.tsv"
case "$t" in
  pc)
    [ -f "$B/nocapos.iso" ] || { echo "os/build/nocapos.iso is missing (scripts/make-iso.sh)" >&2; exit 1; }
    img="nocapos-$VERSION-amd64.iso"
    cp "$B/nocapos.iso" "$R/$img"
    ;;
  pi)
    img="nocapos-$VERSION-pi-arm64.img.xz"
    xz -T0 -6 -c "$B/pi.img" >"$R/$img"
    ;;
esac
(cd "$R" && sha256sum "$img" >"$img.sha256")
size="$(stat -c %s "$R/$img")"
if [ "$size" -ge $((2048 * 1048576)) ]; then
  echo "$img is $((size / 1048576)) MiB: over GitHub's 2048 MiB limit for a release file" >&2
  exit 1
fi
ls -la "$R"

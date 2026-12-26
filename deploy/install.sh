#!/usr/bin/env bash
# NoCapOS installer for Linux servers: Debian, Ubuntu, Raspberry Pi OS,
# Fedora, Arch, ... (amd64, arm64, armv7). NoCapOS runs on top of your
# existing Linux and manages it: users, network, storage,
# power, a host terminal and one-click Docker apps.
#
#   curl -fsSL <release-url>/install.sh | sudo bash      download + install
#   sudo bash install.sh                  native install (recommended): runs as root, full control of this server
#   sudo bash install.sh --docker         run NoCapOS itself in Docker (no host control: users, network, power stay off)
#   sudo bash install.sh --uninstall      remove NoCapOS (your files are never deleted; same as uninstall.sh)
#
# Options:
#   --storage DIR       NoCap Drive folder for your files (default /srv/nocapos)
#   --port N            HTTPS port for native installs (default 443)
#   --no-docker         don't install Docker (the App Store stays off until Docker is present)
#   --install-docker    install Docker from get.docker.com without asking
#   --minimal           skip the optional host packages (virtual machines, Samba, remote desktop
#                       engine, Avahi, SMART, ZFS, FFmpeg, restic/rclone); NoCapOS offers
#                       to install each one later, from its app
#   --desktop           NoCap Desktop: a native desktop on this machine's own monitor (NoCapOS
#                       sign-in screen, dock, Files, Settings, Software, terminal, text editor,
#                       a web browser and the App Store's Linux apps; sign in with this
#                       machine's Linux accounts). Always on by default, with or without a
#                       monitor plugged in; this flag is kept for older instructions.
#   --no-desktop        don't set up NoCap Desktop (and turn it off if it was on)
#   --no-branding       leave the console login banner (/etc/issue) and MOTD as they are
#   --mdns-name NAME    local name to announce with Avahi (default nocap -> http://nocap.local).
#                       If Avahi already has a host-name set (by you), that one is kept.
#   --yes               answer yes to prompts
#   --purge             with --uninstall: also delete accounts, settings and TLS keys
set -euo pipefail

NAME=NoCapOS
RELEASE_URL="${NOCAP_RELEASE_URL:-https://github.com/shatheitguy/nocapos/releases/latest/download}"
BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || pwd)"
BIN=/usr/local/bin/nocapos
UNIT=/etc/systemd/system/nocapos.service
ETC=/etc/nocapos
DATA=/var/lib/nocapos
PREFIX=/opt/alfaos # Docker mode keeps its original Compose project (and data volume) name
MODE=native
STORAGE=/srv/nocapos
STORAGE_SET=0
PORT=443
INSTALL_DOCKER=ask
ASSUME_YES=0
UNINSTALL=0
PURGE=0
MINIMAL=0
BRANDING=1
MDNS_NAME=nocap
DESKTOP=auto
ARGS=("$@")

# During a Glow Up update every step also says when it started (seconds into
# the run), so the update log shows which step takes the time.
info() {
  [ -z "${NOCAP_UPDATER:-}" ] || printf '  (%ss)\n' "$SECONDS"
  printf '\033[1;31m==>\033[0m %s\n' "$*"
}
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }
confirm() {
  [ "$ASSUME_YES" -eq 1 ] && return 0
  [ -r /dev/tty ] || return 1 # piped from curl: ask on the terminal
  local a
  read -r -p "$1 [Y/n] " a </dev/tty
  [[ -z "$a" || "$a" =~ ^[Yy] ]]
}

while [ $# -gt 0 ]; do
  case "$1" in
    --native) MODE=native ;;
    --docker) MODE=docker ;;
    --storage) STORAGE="${2:?--storage needs a directory}"; STORAGE_SET=1; shift ;;
    --port) PORT="${2:?--port needs a number}"; shift ;;
    --no-docker) INSTALL_DOCKER=no ;;
    --install-docker) INSTALL_DOCKER=yes ;;
    --minimal) MINIMAL=1 ;;
    --no-branding) BRANDING=0 ;;
    --desktop | --desktop=full) DESKTOP=full ;;
    --desktop=kiosk | --desktop=web) DESKTOP=full; warn "--desktop=kiosk is gone: the screen always gets the native NoCap Desktop" ;;
    --no-desktop | --desktop=off) DESKTOP=no ;;
    --mdns-name) MDNS_NAME="${2:?--mdns-name needs a name}"; shift ;;
    --yes | -y) ASSUME_YES=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h | --help) sed -n '2,30p' "${BASH_SOURCE[0]:-$0}" 2>/dev/null || echo "see https://github.com/shatheitguy/nocapos"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash install.sh (or: curl -fsSL ... | sudo bash)"
case "$STORAGE" in /*) ;; *) die "--storage must be an absolute path" ;; esac
case "$PORT" in '' | *[!0-9]*) die "--port must be a number" ;; esac
[[ "$MDNS_NAME" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] || die "--mdns-name: use letters, numbers and dashes"

case "$(uname -m)" in
  x86_64 | amd64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  armv7l | armv7* | armhf) ARCH=armv7 ;;
  *) die "unsupported CPU architecture: $(uname -m)" ;;
esac

lan_ip() {
  local ip=""
  if has ip; then ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<NF;i++) if ($i=="src") {print $(i+1); exit}}')"; fi
  [ -n "$ip" ] || ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo "${ip:-<this-device-ip>}"
}
port_busy() { has ss && ss -H -ltn "sport = :$1" 2>/dev/null | grep -q .; }

# ---------------------------------------------------------------- one-line install
# Run without a bundle next to it (curl | bash): download the right one, verify
# its checksum and run its installer with the same options.
if [ "$UNINSTALL" -eq 0 ] && [ ! -f "$BUNDLE_DIR/alfad" ]; then
  has tar || die "tar is required"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  file="nocapos-linux-$ARCH.tar.gz"
  info "Downloading $NAME for $ARCH"
  fetch() { if has curl; then curl -fsSL "$1" -o "$2"; elif has wget; then wget -qO "$2" "$1"; else die "curl or wget is required"; fi; }
  fetch "$RELEASE_URL/$file" "$tmp/$file" || die "download failed: $RELEASE_URL/$file"
  if fetch "$RELEASE_URL/SHA256SUMS" "$tmp/SHA256SUMS" 2>/dev/null; then
    want="$(tr -d '\r' <"$tmp/SHA256SUMS" | awk -v f="$file" '$2 == f || $2 == "*" f {print $1}')"
    got="$(sha256sum "$tmp/$file" | awk '{print $1}')"
    [ -n "$want" ] && [ "$want" = "$got" ] || die "checksum mismatch for $file — not installing"
    info "Checksum verified"
  else
    die "could not download SHA256SUMS to verify the bundle"
  fi
  tar -xzf "$tmp/$file" -C "$tmp"
  dir="$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -1)"
  [ -f "$dir/install.sh" ] || die "the downloaded bundle has no installer"
  bash "$dir/install.sh" "${ARGS[@]}"
  exit $?
fi

# ---------------------------------------------------------------- uninstall
# The bundle's uninstall.sh does the full clean-up (also Samba and mounts).
if [ "$UNINSTALL" -eq 1 ] && [ -f "$BUNDLE_DIR/uninstall.sh" ]; then
  un=()
  [ "$PURGE" -eq 1 ] && un+=(--purge)
  [ "$ASSUME_YES" -eq 1 ] && un+=(--yes)
  exec bash "$BUNDLE_DIR/uninstall.sh" "${un[@]}"
fi
if [ "$UNINSTALL" -eq 1 ]; then
  for unit in nocapos alfad; do
    if [ -f "/etc/systemd/system/$unit.service" ]; then
      info "Removing the $unit service"
      systemctl disable --now "$unit" 2>/dev/null || true
      rm -rf "/etc/systemd/system/$unit.service" "/etc/systemd/system/$unit.service.d"
    fi
  done
  systemctl daemon-reload 2>/dev/null || true
  rm -f "$BIN" "$BIN.prev" /usr/local/bin/alfad /usr/local/bin/cap
  if [ -f "$PREFIX/docker-compose.yml" ] && has docker; then
    info "Stopping the Docker stack"
    (cd "$PREFIX" && if [ "$PURGE" -eq 1 ]; then docker compose down -v; else docker compose down; fi) || warn "docker compose down failed"
    rm -rf "$PREFIX"
  fi
  if [ "$PURGE" -eq 1 ]; then
    rm -rf "$ETC" "$DATA" /etc/alfaos /var/lib/alfaos
    id alfa >/dev/null 2>&1 && userdel alfa 2>/dev/null || true
  fi
  info "$NAME removed."
  [ "$PURGE" -eq 1 ] || echo "   Accounts and settings were kept in $DATA (use --purge to delete them)."
  echo "   Apps you installed from the App Store keep running in Docker until you remove them."
  echo "   Your files were NOT touched."
  exit 0
fi

# ---------------------------------------------------------------- checks
BUNDLE_ARCH="$(cat "$BUNDLE_DIR/ARCH" 2>/dev/null || echo unknown)"
VERSION="$(cat "$BUNDLE_DIR/VERSION" 2>/dev/null || echo dev)"
[ "$BUNDLE_ARCH" = "$ARCH" ] || die "this bundle is for '$BUNDLE_ARCH' but this device is '$ARCH' — download nocapos-linux-$ARCH.tar.gz"
has systemctl || die "systemd is required"

info "Installing $NAME $VERSION ($ARCH, $MODE mode)"

prepare_storage() { # $1 = owner
  if [ -d "$STORAGE" ] && [ -n "$(ls -A "$STORAGE" 2>/dev/null)" ]; then
    warn "$STORAGE already has content; it is kept as it is."
  fi
  mkdir -p "$STORAGE"
  chown "$1" "$STORAGE"
  chmod 750 "$STORAGE"
}

since_last_start() { awk '/"msg":"starting alfad"/ {buf=""} {buf = buf $0 "\n"} END {printf "%s", buf}'; }
setup_token() { since_last_start | grep -o '"setup_token":"[^"]*"' | tail -1 | cut -d'"' -f4 || true; }

ensure_docker() { # $1 = required (1) or optional (0)
  if has docker && docker info >/dev/null 2>&1; then return 0; fi
  # Installed but not running (the NoCapOS images carry Debian's docker.io).
  if has dockerd && systemctl enable --now docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then return 0; fi
  local want=0
  case "$INSTALL_DOCKER" in
    yes) want=1 ;;
    no) want=0 ;;
    ask) confirm "Docker is not installed. Install it now (needed for the App Store)?" && want=1 ;;
  esac
  if [ "$want" -eq 1 ]; then
    has curl || die "curl is required to install Docker"
    info "Installing Docker"
    curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
    sh /tmp/get-docker.sh
    rm -f /tmp/get-docker.sh
    systemctl enable --now docker
    return 0
  fi
  [ "$1" -eq 1 ] && die "Docker is required for --docker mode. Re-run with --install-docker, or use the native install."
  warn "Skipping Docker: $NAME runs, the App Store stays off until Docker is installed."
}

# ---------------------------------------------------------------- host packages
# What NoCapOS's features need from the host, per package manager. One line per
# feature: feature|apt|dnf|pacman|zypper ("-" = this distribution doesn't have
# it; "a/b" = whichever of a and b this distribution has). Keep in sync with
# backend/internal/syspkg/features.go (a test checks). None of them is
# required, so the install never fails over one; what didn't install is
# listed at the end, with the reason. --minimal skips all.
PKG_TABLE='
virtualization|qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients ovmf swtpm swtpm-tools|qemu-kvm qemu-img libvirt edk2-ovmf swtpm swtpm-tools|qemu-base libvirt edk2-ovmf swtpm dnsmasq|qemu-kvm qemu-tools libvirt qemu-ovmf-x86_64 swtpm
sharing|samba smbclient cifs-utils nfs-common|samba samba-client cifs-utils nfs-utils|samba smbclient cifs-utils nfs-utils|samba samba-client cifs-utils nfs-client
discovery|wsdd/wsdd2|wsdd|wsdd|wsdd
remote-desktop|guacd libguac-client-rdp0 libguac-client-vnc0|guacd libguac-client-rdp libguac-client-vnc|-|-
mdns|avahi-daemon libnss-mdns|avahi nss-mdns|avahi nss-mdns|avahi nss-mdns
smart|smartmontools|smartmontools|smartmontools|smartmontools
zfs|zfsutils-linux|-|-|-
media|ffmpeg|ffmpeg-free|ffmpeg|ffmpeg
backup|restic rclone|restic rclone|restic rclone|restic rclone
flatpak|flatpak|flatpak|flatpak|flatpak
app-streams|xvfb x11vnc novnc websockify openbox|xorg-x11-server-Xvfb x11vnc novnc python3-websockify openbox|xorg-server-xvfb x11vnc novnc websockify openbox|xorg-x11-server-Xvfb x11vnc novnc python3-websockify openbox
'

# >>> package helpers
# Installing packages. On apt, before anything is installed: wait while
# another package tool holds the lock, refresh the package lists once, and
# repair a broken dpkg/apt state (the same steps as Settings → Glow Up's
# repair: finish what dpkg left half-done, then fix unmet dependencies; a
# package is never removed without being listed first). Each feature's
# packages go in one install; when that fails, one at a time, and every
# package that fails gets the package tool's own error lines. What didn't
# install is collected for pkg_summary at the end; none of it stops the
# install. Tested with a fake apt in backend/internal/deploytest.

APT_LOCK_TIMEOUT="${APT_LOCK_TIMEOUT:-600}" # seconds to wait for another package tool
APT_LOCK_POLL="${APT_LOCK_POLL:-5}"
APT_LOCKS="${APT_LOCKS:-/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock}"
APT_MAX_AUTO_REMOVE=10 # with --yes, a repair removes at most this many packages without asking
APT_OPTS=(-o DPkg::Lock::Timeout=120 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)
APT_REFRESHED=0
APT_REFRESH_RC=0
APT_PREPARED=0
APT_RETRIED=0
APT_BROKEN_PKGS=""
PKG_FAILED=() # "feature|package|why", for pkg_summary
PKG_REMOVED=""
PKG_LOG="$(mktemp 2>/dev/null || echo "/tmp/nocapos-pkg.$$")"
PKG_LOG2="$PKG_LOG.2"
trap 'rm -f "$PKG_LOG" "$PKG_LOG2"' EXIT

pkg_manager() {
  if has apt-get; then echo apt
  elif has dnf; then echo dnf
  elif has pacman; then echo pacman
  elif has zypper; then echo zypper
  else echo none; fi
}

# seconds_text N: "90 seconds", "10 minutes".
seconds_text() { if [ "$1" -ge 120 ] 2>/dev/null; then echo "$(($1 / 60)) minutes"; else echo "$1 seconds"; fi; }

# pkg_error_tail LOG [N]: the package tool's last N (10) meaningful lines,
# indented, for the person to read.
pkg_error_tail() {
  grep -vE '^(Reading package lists|Building dependency tree|Reading state information|WARNING: apt does not have a stable CLI)|^[[:space:]]*$' "$1" 2>/dev/null |
    tail -n "${2:-10}" | sed 's/^/      | /' || true
}

# pkg_reason LOG: one line saying why, for the summary.
pkg_reason() {
  local r
  r="$(grep -m1 -E '^(E: |dpkg: error|Error: |error: )' "$1" 2>/dev/null || true)"
  [ -n "$r" ] || r="$(pkg_error_tail "$1" 1 | sed 's/^      | //')"
  printf '%s' "${r:-no message}"
}

# apt_lock_holder: prints what holds an apt/dpkg lock; fails when nothing does.
# apt_lock_key FILE: the file as /proc/locks names it (MAJ:MIN:INODE, the
# device numbers in hex).
apt_lock_key() {
  local st
  st="$(stat -c '%Hd %Ld %i' "$1" 2>/dev/null)" || return 1
  # shellcheck disable=SC2086 # three numbers
  printf '%02x:%02x:%s' $st
}

# apt_lock_holder: who holds one of apt's locks right now ("name pid N"),
# failing when nobody does. A lock counts only while a process really holds
# it (the kernel's lock table): a file that's merely open isn't one (Debian's
# shutdown helper for automatic updates keeps one open all the time, and
# counting that made every update wait its full ten minutes).
APT_PROC_LOCKS="${APT_PROC_LOCKS:-/proc/locks}"
apt_lock_holder() {
  local f key pid pids="" names
  if [ -r "$APT_PROC_LOCKS" ]; then
    for f in $APT_LOCKS; do
      [ -e "$f" ] || continue
      key="$(apt_lock_key "$f")" || continue
      for pid in $(awk -v k="$key" '{ for (i = 1; i <= NF; i++) if ($i == k) { print $5; next } }' "$APT_PROC_LOCKS" 2>/dev/null); do
        [ "$pid" -gt 0 ] 2>/dev/null && kill -0 "$pid" 2>/dev/null && pids="$pids $pid"
      done
      [ -z "$pids" ] || break
    done
    [ -n "$pids" ] || return 1
    pids="$(echo $pids)"
    names="$(ps -o comm= -p "${pids// /,}" 2>/dev/null | sort -u | tr '\n' ' ' || true)"
    echo "${names}pid $pids"
    return 0
  fi
  # No lock table: the processes that have a lock file open.
  if has fuser; then
    for f in $APT_LOCKS; do
      [ -e "$f" ] || continue
      pids="$(fuser "$f" 2>/dev/null || true)"
      pids="$(echo $pids)" # one line, single spaces
      [ -n "$pids" ] || continue
      names="$(ps -o comm= -p "${pids// /,}" 2>/dev/null | sort -u | tr '\n' ' ' || true)"
      echo "${names}pid $pids"
      return 0
    done
    return 1
  fi
  # Neither: look for the package tools themselves.
  local d c found=""
  for d in /proc/[0-9]*; do
    c="$(cat "$d/comm" 2>/dev/null || true)"
    case "$c" in apt | apt-get | aptitude | dpkg | unattended-upgr) ;; *) continue ;; esac
    [ "$d/root" -ef / ] || continue # inside a container: not this system's apt
    found="$found${found:+, }$c pid ${d#/proc/}"
  done
  [ -n "$found" ] || return 1
  echo "$found"
}

# apt_wait_lock: waits (up to APT_LOCK_TIMEOUT) while another package tool,
# say the automatic updates, holds apt's lock.
apt_wait_lock() {
  local who waited=0 said=0 poll="$APT_LOCK_POLL"
  [ "$poll" -ge 1 ] 2>/dev/null || poll=1
  while who="$(apt_lock_holder)"; do
    if [ "$waited" -ge "$APT_LOCK_TIMEOUT" ]; then
      warn "apt is still busy after $(seconds_text "$APT_LOCK_TIMEOUT") ($who); carrying on, so installs may fail on apt's lock"
      return 1
    fi
    if [ "$said" -eq 0 ]; then
      info "Waiting for another package tool to finish ($who; up to $(seconds_text "$APT_LOCK_TIMEOUT"))"
      said=1
    fi
    sleep "$poll"
    waited=$((waited + poll))
  done
  [ "$said" -eq 0 ] || printf '    apt is free again\n'
  return 0
}

# apt_refresh [force]: apt-get update, once per run unless forced. Says
# what went wrong: a failed update, or sources that couldn't be read.
apt_refresh() {
  if [ "$APT_REFRESHED" -eq 1 ] && [ "${1:-}" != force ]; then return "$APT_REFRESH_RC"; fi
  APT_REFRESHED=1
  apt_wait_lock || true
  if LC_ALL=C apt-get update -q "${APT_OPTS[@]}" >"$PKG_LOG" 2>&1; then
    APT_REFRESH_RC=0
    # apt-get update succeeds even when some sources failed.
    if grep -qE '^(W|E): ' "$PKG_LOG"; then
      warn "Some package sources couldn't be read; packages from them may be missing. apt said:"
      grep -E '^(W|E): ' "$PKG_LOG" | tail -n 5 | sed 's/^/      | /' >&2
    fi
  else
    APT_REFRESH_RC=1
    warn "Couldn't refresh the package lists (apt-get update failed); trying with what's cached. apt said:"
    pkg_error_tail "$PKG_LOG" >&2
  fi
  return "$APT_REFRESH_RC"
}

# apt_health: fails when dpkg/apt are in a broken state, naming the
# packages in APT_BROKEN_PKGS. The same checks as
# backend/internal/syspkg/repair.go: packages dpkg left half-done
# (half-installed, unpacked, half-configured, awaiting triggers) or marked
# for reinstall, `dpkg --audit`, and `apt-get check`.
apt_health() {
  local half audit check rc=0 names
  half="$(LC_ALL=C dpkg-query -W -f='${binary:Package}\t${db:Status-Abbrev}\n' 2>/dev/null |
    awk -F'\t' 'length($2) >= 2 && (index("HUFWt", substr($2, 2, 1)) || substr($2, 3, 1) == "R") {print $1}' || true)"
  audit="$(LC_ALL=C dpkg --audit 2>&1 || true)"
  check="$(LC_ALL=C apt-get check -q 2>&1)" || rc=$?
  case "$check" in *"Could not get lock"* | *"Unable to acquire"*) rc=0 ;; esac # busy, not broken
  [ "$rc" -ne 0 ] || check=""
  names="$(
    {
      printf '%s\n' "$half"
      printf '%s\n' "$audit" | awk '/^ [^ ]/ {print $1}'
      printf '%s\n' "$check" | awk -F' : ' '/^ +[^ ]+ : / {sub(/^ +/, "", $1); print $1}'
    } | grep -E '^[a-z0-9][a-z0-9+.:-]*$' | sort -u | tr '\n' ' ' || true
  )"
  APT_BROKEN_PKGS="${names% }"
  [ -z "$half" ] && [ -z "${audit//[[:space:]]/}" ] && [ -z "$check" ]
}

# apt_confirm_remove PACKAGES: whether a repair may remove these packages.
# With --yes: yes for a few (never the running kernel's); otherwise it asks.
apt_confirm_remove() {
  local n a
  n="$(wc -w <<<"$1")"
  if [ "$ASSUME_YES" -eq 1 ]; then
    if grep -qw -- "linux-image-$(uname -r)" <<<"$1"; then
      warn "Not removing the running kernel's package without asking."
      return 1
    fi
    if [ "$n" -gt "$APT_MAX_AUTO_REMOVE" ]; then
      warn "That's $n packages, too many to remove without asking; run the installer without --yes to decide."
      return 1
    fi
    return 0
  fi
  local tty="${NOCAP_TTY:-/dev/tty}" # the tests answer from a file
  if ! [ -r "$tty" ] || ! (: <"$tty") 2>/dev/null; then
    warn "There's no terminal to ask on, so nothing is removed."
    return 1
  fi
  read -r -p "Remove them so packages can install again? [y/N] " a <"$tty" || return 1
  [[ "$a" =~ ^[Yy] ]]
}

# grub_boot_disk: BIOS PCs boot with grub-pc, which must know which disk to
# write itself to on every update. Installs that never recorded it leave
# the answer empty, and then a grub-pc update stops half way (updates can't
# ask) and blocks every later install. Fill it in with the disk(s) the
# system starts from. Does nothing on UEFI, without grub-pc, or when set.
grub_boot_disk() {
  local src disks d link best devs=""
  [ -d /sys/firmware/efi ] && return 0
  dpkg-query -W -f='${Status}' grub-pc 2>/dev/null | grep -q install || return 0
  command -v debconf-show >/dev/null 2>&1 || return 0
  if debconf-show grub-pc 2>/dev/null | sed -n 's/^[ *]*grub-pc\/install_devices:[[:space:]]*//p' | grep -q .; then return 0; fi
  src="$(findmnt -n -o SOURCE --target /boot 2>/dev/null || findmnt -n -o SOURCE --target / 2>/dev/null)"
  src="${src%%[*}"
  case "$src" in /dev/*) ;; *) return 0 ;; esac
  disks="$(lsblk -s -n -l -o NAME,TYPE "$src" 2>/dev/null | awk '$2 == "disk" {print $1}' | sort -u)"
  [ -n "$disks" ] || return 0
  for d in $disks; do
    best=""
    for link in /dev/disk/by-id/ata-* /dev/disk/by-id/nvme-* /dev/disk/by-id/scsi-* /dev/disk/by-id/virtio-* /dev/disk/by-id/usb-* /dev/disk/by-id/*; do
      [ -e "$link" ] || continue
      case "$link" in *-part*) continue ;; esac
      if [ "$(readlink -f "$link")" = "/dev/$d" ]; then best="$link"; break; fi
    done
    devs="${devs:+$devs, }${best:-/dev/$d}"
  done
  printf 'grub-pc grub-pc/install_devices multiselect %s\n' "$devs" | debconf-set-selections 2>/dev/null &&
    printf '    boot loader disk set to %s\n' "$devs"
}

# apt_repair: finishes what dpkg left half-done and fixes unmet
# dependencies, like the in-app repair. Fails (after saying why) when the
# package system is still broken.
apt_repair() {
  local removes no_remove=(--no-remove)
  info "Repairing the package system first (an earlier install or update didn't finish)"
  [ -z "$APT_BROKEN_PKGS" ] || printf '    broken: %s\n' "$APT_BROKEN_PKGS"
  apt_wait_lock || true
  grub_boot_disk || true
  # A package whose dependency is missing can't be configured yet, so this
  # may fail; --fix-broken below installs what's missing.
  LC_ALL=C DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a >"$PKG_LOG2" 2>&1 || true
  LC_ALL=C apt-get -s --fix-broken install >"$PKG_LOG" 2>&1 || true
  removes="$(awk '$1 == "Remv" || $1 == "Purg" {print $2}' "$PKG_LOG" | sort -u | tr '\n' ' ')"
  removes="${removes% }"
  if [ -n "$removes" ]; then
    warn "Repairing the package system would remove: $removes"
    if apt_confirm_remove "$removes"; then
      no_remove=()
    else
      warn "Nothing was removed; the repair goes as far as it can without that."
    fi
  fi
  if LC_ALL=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get install -y -q ${no_remove[@]+"${no_remove[@]}"} "${APT_OPTS[@]}" --fix-broken >"$PKG_LOG" 2>&1; then
    if [ -n "$removes" ] && [ "${#no_remove[@]}" -eq 0 ]; then
      PKG_REMOVED="${PKG_REMOVED:+$PKG_REMOVED }$removes"
      info "Removed to repair the package system: $removes"
    fi
  fi
  LC_ALL=C DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a >"$PKG_LOG2" 2>&1 || true
  if apt_health; then
    printf '    package system repaired\n'
    return 0
  fi
  warn "The package system is still broken${APT_BROKEN_PKGS:+ ($APT_BROKEN_PKGS)}, so installs may fail. The package tools said:"
  if grep -q . "$PKG_LOG2" 2>/dev/null; then # dpkg's own error, then apt's verdict
    { pkg_error_tail "$PKG_LOG2" 6; grep '^E: ' "$PKG_LOG" | tail -n 2 | sed 's/^/      | /' || true; } >&2
  else
    pkg_error_tail "$PKG_LOG" 6 >&2
  fi
  local why
  why="$(pkg_reason "$PKG_LOG2")"
  [ "$why" != "no message" ] || why="$(pkg_reason "$PKG_LOG")"
  PKG_FAILED+=("package system|${APT_BROKEN_PKGS:-apt}|still broken: $why")
  APT_RETRIED=1 # a second try wouldn't get further
  return 1
}

# apt_prepare: once per run, before the first apt install.
apt_prepare() {
  [ "$APT_PREPARED" -eq 0 ] || return 0
  APT_PREPARED=1
  apt_refresh || true
  apt_health || apt_repair || true
}

pkg_refresh() { # $1 = manager, $2 = force (apt refreshes once per run otherwise)
  case "$1" in
    apt) apt_refresh "${2:-}" ;;
    dnf) dnf -q makecache >/dev/null 2>&1 ;;
    pacman) pacman -Sy >/dev/null 2>&1 ;;
    zypper) zypper --non-interactive -q refresh >/dev/null 2>&1 ;;
  esac
}

# pkg_available MANAGER PACKAGE: this system's repositories have it (on
# apt: it has an install candidate; a purely virtual package hasn't).
pkg_available() {
  case "$1" in
    apt) [ -n "$(LC_ALL=C apt-cache policy "$2" 2>/dev/null | awk '$1 == "Candidate:" && $2 != "(none)" {print $2; exit}')" ] ;;
    dnf) dnf -q info "$2" >/dev/null 2>&1 ;;
    pacman) pacman -Si "$2" >/dev/null 2>&1 ;;
    zypper) zypper --non-interactive -q info "$2" 2>/dev/null | grep -q '^Name' ;;
    *) return 1 ;;
  esac
}

# pkg_installed MANAGER PACKAGE: already installed (the NoCapOS images carry
# every host package), so there's nothing to download.
pkg_installed() {
  case "$1" in
    apt) dpkg-query -W -f='${db:Status-Abbrev}' "$2" 2>/dev/null | grep -q '^ii' ;;
    dnf | zypper) rpm -q "$2" >/dev/null 2>&1 ;;
    pacman) pacman -Q "$2" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# pkg_pick MANAGER ALTERNATIVES: of "a/b", the one that's installed, else
# the first one this system's repositories have; fails when there's none.
pkg_pick() {
  local alt
  for alt in ${2//\// }; do
    if pkg_installed "$1" "$alt"; then echo "$alt"; return 0; fi
  done
  for alt in ${2//\// }; do
    if pkg_available "$1" "$alt"; then echo "$alt"; return 0; fi
  done
  return 1
}

# pkg_run_install MANAGER full|lean PACKAGE...: the install, with the
# package tool's output on stdout (lean: without apt's "recommended" extras).
pkg_run_install() {
  local mgr="$1" lean="$2"
  shift 2
  case "$mgr" in
    apt)
      local extra=()
      [ "$lean" != lean ] || extra=(--no-install-recommends)
      LC_ALL=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get install -y -q ${extra[@]+"${extra[@]}"} "${APT_OPTS[@]}" "$@" 2>&1
      ;;
    dnf) dnf install -y -q "$@" 2>&1 ;;
    pacman) pacman -S --noconfirm --needed "$@" 2>&1 ;;
    zypper) zypper --non-interactive -q install "$@" 2>&1 ;;
    *) return 1 ;;
  esac
}

pkg_install() { # $1 = manager, rest = packages; quiet
  local mgr="$1"
  shift
  [ "$mgr" != apt ] || { apt_prepare; apt_wait_lock || true; }
  pkg_run_install "$mgr" full "$@" >/dev/null 2>&1
}

# apt_broken_output LOG: apt stopped on a broken package state.
apt_broken_output() { grep -qE 'Unmet dependencies|--fix-broken|dpkg was interrupted|dpkg --configure -a' "$1" 2>/dev/null; }

# pkg_install_group MANAGER FEATURE full|lean PACKAGE...: installs the
# packages in one go; when that fails, one at a time, printing the package
# tool's error for each one that fails. Fails when any did.
pkg_install_group() {
  local mgr="$1" feature="$2" lean="$3" p rc=0
  shift 3
  [ "$#" -gt 0 ] || return 0
  [ "$mgr" != apt ] || { apt_prepare; apt_wait_lock || true; }
  pkg_run_install "$mgr" "$lean" "$@" >"$PKG_LOG" 2>&1 && return 0
  # The package system broke partway (or couldn't be repaired at the
  # start): one more repair, then the group again.
  if [ "$mgr" = apt ] && [ "$APT_RETRIED" -eq 0 ] && apt_broken_output "$PKG_LOG"; then
    APT_RETRIED=1
    if ! apt_health && apt_repair; then
      pkg_run_install "$mgr" "$lean" "$@" >"$PKG_LOG" 2>&1 && return 0
    fi
  fi
  # A package that can't be configured (a DKMS build that fails, say) makes
  # every install report an error, even when this group's packages went in
  # fine: only the ones that really aren't installed count.
  local left=()
  for p in "$@"; do pkg_installed "$mgr" "$p" || left+=("$p"); done
  [ "${#left[@]}" -gt 0 ] || return 0
  set -- "${left[@]}"
  # apt refuses every install while the package system is broken: one by
  # one wouldn't get further, so say it once for the whole group.
  if [ "$mgr" = apt ] && apt_broken_output "$PKG_LOG"; then
    local what="$*"
    [ "$#" -le 4 ] || what="$# packages ($1, $2, $3, ...)"
    warn "$feature: nothing could install while the package system is broken${APT_BROKEN_PKGS:+ ($APT_BROKEN_PKGS)}. apt said:"
    pkg_error_tail "$PKG_LOG" 4 >&2
    PKG_FAILED+=("$feature|$what|the package system is broken: $(pkg_reason "$PKG_LOG")")
    return 1
  fi
  for p in "$@"; do
    if [ "$#" -gt 1 ]; then
      [ "$mgr" != apt ] || apt_wait_lock || true
      pkg_run_install "$mgr" "$lean" "$p" >"$PKG_LOG" 2>&1 && continue
      pkg_installed "$mgr" "$p" && continue
    fi
    rc=1
    warn "$feature: $p didn't install. The package tool said:"
    pkg_error_tail "$PKG_LOG" >&2
    PKG_FAILED+=("$feature|$p|install failed: $(pkg_reason "$PKG_LOG")")
  done
  return "$rc"
}

# pkg_not_available FEATURE PACKAGE...: not in this system's repositories.
pkg_not_available() {
  local feature="$1" p
  shift
  [ "$#" -gt 0 ] || return 0
  warn "$feature: not in this system's repositories, skipped: $*"
  for p in "$@"; do PKG_FAILED+=("$feature|$p|not in this system's repositories"); done
}

# GUACD_NOTE: guacd (the Remote Desktop engine) isn't packaged everywhere;
# NoCapOS runs it as a container then, so that isn't a warning.
GUACD_NOTE="guacd isn't packaged for this system; NoCapOS runs it as a container the first time Remote Desktop is used"
GUACD_SAID=0
guacd_note() { # $1 = feature; said once per run
  [ "$GUACD_SAID" -eq 0 ] || return 0
  GUACD_SAID=1
  printf '    %s: %s\n' "$1" "$GUACD_NOTE"
}

# host_feature_packages MANAGER FEATURE LIST: installs one feature's
# packages; the ones already installed are skipped, the ones this system's
# repositories don't have are reported.
host_feature_packages() {
  local mgr="$1" feature="$2" list="$3" p pick avail=() missing=()
  for p in $list; do
    if [[ "$p" == */* ]]; then # alternatives: whichever this system has
      if pick="$(pkg_pick "$mgr" "$p")"; then
        pkg_installed "$mgr" "$pick" || avail+=("$pick")
      else
        missing+=("${p//\// or }")
      fi
      continue
    fi
    pkg_installed "$mgr" "$p" && continue # already here (NoCapOS images): no download
    if pkg_available "$mgr" "$p"; then avail+=("$p"); else missing+=("$p"); fi
  done
  if [ "$feature" = remote-desktop ] && [ "${#missing[@]}" -gt 0 ] && [[ " ${missing[*]} " == *" guacd "* ]]; then
    # Without guacd its plugins are no use; the container has both.
    guacd_note remote-desktop
    return 0
  fi
  pkg_not_available "$feature" ${missing[@]+"${missing[@]}"}
  [ "${#avail[@]}" -gt 0 ] || return 0
  printf '    %s: %s\n' "$feature" "${avail[*]}"
  pkg_install_group "$mgr" "$feature" full "${avail[@]}" || true
}

# pkg_summary: what didn't install, and why; nothing when all went well.
pkg_summary() {
  local e f p why
  [ "${#PKG_FAILED[@]}" -gt 0 ] || [ -n "$PKG_REMOVED" ] || return 0
  echo
  [ -z "$PKG_REMOVED" ] || echo "   Removed to repair the package system: $PKG_REMOVED"
  [ "${#PKG_FAILED[@]}" -gt 0 ] || return 0
  printf '\033[1;33m   Some packages didn'"'"'t install.\033[0m %s runs without them; only their features stay off:\n' "$NAME"
  for e in "${PKG_FAILED[@]}"; do
    IFS='|' read -r f p why <<<"$e"
    printf '     %s: %s (%s)\n' "$f" "$p" "$why"
  done
  echo "   Settings → Glow Up → Update everything repairs the packages; each app then offers to install what it needs."
}
# <<< package helpers

is_ubuntu() { grep -qE '^ID="?ubuntu"?$' /etc/os-release 2>/dev/null; }

# ---------------------------------------------------------------- ZFS on Debian
# Ubuntu's kernels carry ZFS; Debian and Raspberry Pi OS build it for the
# running kernel with DKMS, from Debian's "contrib" component. Same steps as
# backend/internal/syspkg/zfs.go (the Storage app's Install button).
# Anything going wrong here is a warning: the install always carries on.

# awk helpers: is this source Debian's own archive (a mirror, security, or
# Raspbian), not Raspberry Pi's or a third party's repository?
CONTRIB_FUNCS='
function debian(u,   l) {
  l = tolower(u)
  if (l ~ /^cdrom:/ || l ~ /raspberrypi\.com/ || l ~ /raspberrypi\.org\/debian/) return 0
  return (l ~ /debian/ || l ~ /raspbian/)
}'
# One-line sources (sources.list, *.list): add contrib after "main".
CONTRIB_LIST='
{
  t = $0; sub(/^[ \t]+/, "", t)
  if (t !~ /^deb(-src)?[ \t]/) { print; next }
  b = t; sub(/[ \t]*#.*$/, "", b)
  n = split(b, f, /[ \t]+/)
  k = 2
  if (f[k] ~ /^\[/) { while (k <= n && f[k] !~ /\]$/) k++; k++ }
  if (k + 2 > n || !debian(f[k])) { print; next }
  hm = 0; hc = 0
  for (i = k + 2; i <= n; i++) { if (f[i] == "main") hm = 1; if (f[i] == "contrib") hc = 1 }
  line = $0
  if (hm && !hc && match(line, /[ \t]main([ \t#\r]|$)/)) {
    line = substr(line, 1, RSTART + 4) " contrib" substr(line, RSTART + 5); changed = 1
  }
  print line
}
END { exit changed ? 0 : 3 }'
# deb822 sources (*.sources): add contrib to the Components of enabled
# Debian stanzas.
CONTRIB_DEB822='
function val(s) { sub(/\r$/, "", s); sub(/^[^:]*:[ \t]*/, "", s); return s }
function flush(   i, en, deb, ci, n, k, u, c, hm, hc, line, cr, low) {
  en = 1; deb = 0; ci = 0
  for (i = 1; i <= cnt; i++) {
    low = tolower(buf[i])
    if (low ~ /^enabled:/ && tolower(val(buf[i])) == "no") en = 0
    if (low ~ /^uris:/) { n = split(val(buf[i]), u, /[ \t]+/); for (k = 1; k <= n; k++) if (debian(u[k])) deb = 1 }
    if (low ~ /^components:/) ci = i
  }
  if (en && deb && ci) {
    n = split(val(buf[ci]), c, /[ \t]+/); hm = 0; hc = 0
    for (k = 1; k <= n; k++) { if (c[k] == "main") hm = 1; if (c[k] == "contrib") hc = 1 }
    if (hm && !hc) {
      line = buf[ci]; cr = (line ~ /\r$/); sub(/[ \t\r]+$/, "", line)
      buf[ci] = line " contrib" (cr ? "\r" : ""); changed = 1
    }
  }
  for (i = 1; i <= cnt; i++) print buf[i]
  cnt = 0
}
/^[ \t\r]*$/ { flush(); print; next }
{ buf[++cnt] = $0 }
END { flush(); exit changed ? 0 : 3 }'

# Turns on contrib where it's missing. The original of each changed file is
# kept beside it as <file>.nocapos.bak (apt quietly ignores *.bak).
enable_contrib() {
  local f tmp prog
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    [ -f "$f" ] || continue
    case "$f" in *.sources) prog="$CONTRIB_DEB822" ;; *) prog="$CONTRIB_LIST" ;; esac
    tmp="$(mktemp)"
    if awk "$CONTRIB_FUNCS $prog" "$f" >"$tmp" 2>/dev/null; then
      [ -e "$f.nocapos.bak" ] || cp -p "$f" "$f.nocapos.bak"
      cat "$tmp" >"$f" # keeps the file's owner and mode
      printf '    zfs: turned on contrib in %s\n' "$f"
    fi
    rm -f "$tmp"
  done
}

# Prints the kernel headers package for the running kernel: the exact
# version first, then Raspberry Pi's flavour packages, then Debian's
# per-architecture one.
zfs_headers() {
  local rel cands c pi=0
  rel="$(uname -r)"
  grep -qs 'Raspberry Pi' /proc/device-tree/model && pi=1
  cands="linux-headers-$rel"
  if [ "$pi" -eq 1 ] || [[ "$rel" == *rpi* || "$rel" == *+rpt* || "$rel" == *-v8+ || "$rel" == *-v7l+ ]]; then
    case "$rel" in
      *2712*) cands="$cands linux-headers-rpi-2712 linux-headers-rpi-v8" ;;
      *v7l*) cands="$cands linux-headers-rpi-v7l linux-headers-rpi-v7" ;;
      *v7*) cands="$cands linux-headers-rpi-v7" ;;
      *) cands="$cands linux-headers-rpi-v8 linux-headers-rpi-2712" ;;
    esac
    cands="$cands raspberrypi-kernel-headers"
  else
    case "$ARCH" in
      amd64) cands="$cands linux-headers-amd64" ;;
      arm64) cands="$cands linux-headers-arm64" ;;
      armv7) cands="$cands linux-headers-armmp" ;;
    esac
  fi
  for c in $cands; do
    if pkg_available apt "$c"; then echo "$c"; return 0; fi
  done
  return 1
}

install_zfs_debian() {
  if has zfs && { [ -e /sys/module/zfs ] || modprobe zfs 2>/dev/null; }; then printf '    zfs: already installed\n'; return 0; fi
  printf '    zfs: building OpenZFS for kernel %s with DKMS (a few minutes; longer on small boards)\n' "$(uname -r)"
  enable_contrib
  pkg_refresh apt force || true # contrib may have just been turned on
  local hdr had=0
  if hdr="$(zfs_headers)"; then
    printf '    zfs: %s\n' "$hdr"
    pkg_installed apt "$hdr" || pkg_install_group apt zfs full "$hdr" || warn "zfs: trying the build without $hdr"
  else
    warn "zfs: no kernel headers for kernel $(uname -r) in your apt sources; trying the build anyway"
  fi
  if ! pkg_available apt zfs-dkms; then
    pkg_not_available zfs zfs-dkms
    warn "zfs: zfs-dkms comes from Debian's contrib component; install it later from the Storage app"
    return 0
  fi
  if pkg_installed apt zfs-dkms || pkg_installed apt zfsutils-linux; then had=1; fi
  printf '    zfs: zfs-dkms zfsutils-linux\n'
  if ! pkg_install_group apt zfs full zfs-dkms zfsutils-linux; then
    warn "zfs: the ZFS build failed, usually no kernel headers for $(uname -r); update, reboot, then hit Install in the Storage app"
    [ "$had" -eq 1 ] || zfs_undo_failed_build
    return 0
  fi
  modprobe zfs 2>/dev/null || warn "zfs: installed, but the kernel module didn't load; reboot, then open the Storage app"
}

# zfs_undo_failed_build: a DKMS build that failed leaves zfs-dkms half
# configured, and every later apt install would stop on it. This run put it
# there, so it comes back out (the Storage app installs it again later).
zfs_undo_failed_build() {
  local st
  st="$(dpkg-query -W -f='${db:Status-Abbrev}' zfs-dkms 2>/dev/null || true)"
  case "$st" in '' | ii* | un* | pn* | rc*) return 0 ;; esac
  printf '    zfs: taking the half-installed zfs-dkms back out, so the other packages still install\n'
  LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get purge -y -q "${APT_OPTS[@]}" zfs-dkms >"$PKG_LOG" 2>&1 ||
    pkg_error_tail "$PKG_LOG" 6 >&2
  LC_ALL=C DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a >/dev/null 2>&1 || true
}

install_host_packages() {
  local mgr col line feature list
  mgr="$(pkg_manager)"
  case "$mgr" in
    apt) col=2 ;; dnf) col=3 ;; pacman) col=4 ;; zypper) col=5 ;;
    *) warn "No supported package manager: skipping the host packages (NoCapOS offers them later)."; return 0 ;;
  esac
  info "Installing host packages for virtual machines, sharing, remote desktop, mDNS, disks, media and Linux apps (skip with --minimal)"
  if [ "$mgr" = apt ]; then
    apt_prepare
  else
    pkg_refresh "$mgr" || warn "Couldn't refresh the package lists; trying with what's cached."
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    feature="${line%%|*}"
    list="$(cut -d'|' -f"$col" <<<"$line")"
    if [ "$list" = "-" ]; then
      if [ "$feature" = remote-desktop ]; then guacd_note remote-desktop; else printf '    %s: no packages for this distribution; skipped\n' "$feature"; fi
      continue
    fi
    if [ "$feature" = zfs ] && [ "$mgr" = apt ] && ! is_ubuntu; then
      install_zfs_debian # Debian, Raspberry Pi OS: built with DKMS; never fails the install
      continue
    fi
    host_feature_packages "$mgr" "$feature" "$list"
  done <<<"$PKG_TABLE"
  enable_host_services
  setup_flathub
  setup_apps_account
}

# Streamed Linux apps run as the person's own Linux account; people without
# one (or signed in as root) use this unprivileged, login-less account, with
# a home per person under /var/lib/nocap-apps/homes. Never fatal: NoCapOS
# makes it on the first launch too.
APPS_USER=nocap-apps
setup_apps_account() {
  if ! id "$APPS_USER" >/dev/null 2>&1; then
    useradd --system --user-group --create-home --home-dir /var/lib/nocap-apps \
      --shell /usr/sbin/nologin --comment "NoCapOS apps" "$APPS_USER" >/dev/null 2>&1 ||
      { warn "Couldn't create the $APPS_USER account; NoCapOS makes it on the first Linux app launch."; return 0; }
  fi
  mkdir -p /var/lib/nocap-apps/homes 2>/dev/null || true
  chown "$APPS_USER:$APPS_USER" /var/lib/nocap-apps /var/lib/nocap-apps/homes 2>/dev/null || true
  chmod 0755 /var/lib/nocap-apps 2>/dev/null || true
  chmod 0711 /var/lib/nocap-apps/homes 2>/dev/null || true
}

# Linux apps: the App Store installs desktop apps from Flathub, system-wide.
# Never fatal: NoCapOS adds the remote again on the first app install.
FLATHUB_REPO=https://dl.flathub.org/repo/flathub.flatpakrepo
setup_flathub() {
  has flatpak || { warn "flatpak isn't installed: Linux apps in the App Store stay off until it is"; return 0; }
  flatpak remote-add --if-not-exists --system flathub "$FLATHUB_REPO" >/dev/null 2>&1 ||
    warn "Couldn't add Flathub right now; NoCapOS adds it on the first Linux app install."
}

enable_host_services() {
  if has virsh; then
    systemctl enable --now libvirtd >/dev/null 2>&1 ||
      systemctl enable --now virtqemud.socket virtnetworkd.socket virtstoraged.socket >/dev/null 2>&1 ||
      warn "libvirt is installed but its service didn't start"
    virsh net-autostart default >/dev/null 2>&1 || true
    virsh net-start default >/dev/null 2>&1 || true
  fi
  if has avahi-daemon || [ -x /usr/sbin/avahi-daemon ]; then
    systemctl enable --now avahi-daemon >/dev/null 2>&1 || warn "avahi-daemon didn't start"
  fi
}

# ---------------------------------------------------------------- NoCap Desktop
# NoCap Desktop is NoCap OS itself on this machine's own monitor, running
# natively: NoCap's sign-in screen (greetd) with the machine's Linux
# accounts, then the session (labwc for the windows, NoCap Shell showing the
# same NoCap OS as in the browser, its apps in their own windows). Turned on
# and off from Settings → General → NoCap Desktop.
# The helpers ship in the bundle's desktop/ folder.

display_connected() { grep -qsx connected /sys/class/drm/*/status; }

# A system container (LXC and the like, with its own systemd) has no screen
# and boots with its host: no NoCap Desktop, boot splash or boot menu there.
system_container() {
  case "$(cat /run/systemd/container 2>/dev/null)" in
    lxc | lxc-libvirt | systemd-nspawn | incus | openvz) return 0 ;;
  esac
  return 1
}

# Someone logged in on tty1 right now (maybe running this installer there):
# starting the desktop would take that console away from them.
tty1_in_use() { has who && who 2>/dev/null | awk '$2 == "tty1" {found=1} END {exit !found}'; }

DESKTOP_FULL_OK=0
if [ -f "$BUNDLE_DIR/desktop/lib.sh" ] && [ -f "$BUNDLE_DIR/desktop/setup.sh" ]; then
  # shellcheck source=/dev/null
  . "$BUNDLE_DIR/desktop/lib.sh"
  # shellcheck source=/dev/null
  . "$BUNDLE_DIR/desktop/setup.sh"
  DESKTOP_FULL_OK=1
fi

# NoCap Desktop is on or off; the last choice is kept in $ETC/desktop-mode
# and updates keep it. Updates also move machines off what earlier versions
# put on the screen (NoCapOS full screen in a browser, NoCap Hub) and off a
# distribution's own desktop (Raspberry Pi OS's, say) onto NoCap Desktop.
setup_desktop() {
  local want="" chosen
  [ "$DESKTOP_FULL_OK" -eq 1 ] || { warn "this bundle has no NoCap Desktop files; skipped"; return 0; }
  if system_container; then
    [ "$DESKTOP" != full ] || warn "NoCap Desktop needs a screen, and this system container has none; skipped"
    return 0
  fi
  desk_remove_kiosk
  case "$DESKTOP" in
    full) want=full ;;
    no)
      if [ -f "$ETC/desktop.conf" ]; then apply_desktop_mode off; fi
      echo user-off >"$ETC/desktop-mode"
      return 0
      ;;
    auto)
      # NoCap Desktop is part of NoCapOS: every install and update sets it up,
      # monitor or not. Only an explicit "off" (Settings or --no-desktop) is kept.
      chosen="$(cat "$ETC/desktop-mode" 2>/dev/null || true)"
      case "$chosen" in
        user-off) return 0 ;;
        *) want=full ;;
      esac
      ;;
  esac
  if install_full_desktop; then
    apply_desktop_mode full
    echo full >"$ETC/desktop-mode"
  fi
  return 0
}

# ---------------------------------------------------------------- console
# The text console shows a NoCapOS banner with the addresses to open. Every
# file changed here is backed up to $BRAND_DIR and put back by uninstall.sh.
BRAND_DIR="$DATA/console-backup"

nocap_logo() {
  cat <<'LOGO'
  _   _        ____             ___  ____
 | \ | | ___  / ___|__ _ _ __  / _ \/ ___|
 |  \| |/ _ \| |   / _` | '_ \| | | \___ \
 | |\  | (_) | |__| (_| | |_) | |_| |___) |
 |_| \_|\___/ \____\__,_| .__/ \___/|____/
                        |_|
LOGO
}

# Network cards worth listing (not Docker, VM or VPN bridges).
lan_ifaces() {
  has ip || return 0
  ip -o -4 addr show scope global 2>/dev/null | awk '{print $2}' | sort -u |
    grep -Ev '^(lo|docker|br-|veth|virbr|cni|podman|flannel|cali|vxlan|tun|tap|wg|tailscale|zt)' || true
}

backup_once() { # $1 = file, $2 = backup name; keeps the very first original
  if [ -e "$BRAND_DIR/$2" ] || [ -e "$BRAND_DIR/$2.absent" ]; then return 0; fi
  if [ -e "$1" ]; then cp -p "$1" "$BRAND_DIR/$2"; else touch "$BRAND_DIR/$2.absent"; fi
}

brand_console() {
  mkdir -p "$BRAND_DIR"
  chmod 700 "$BRAND_DIR"
  local suffix="" ifaces i
  [ "$PORT" = 443 ] || suffix=":$PORT"
  ifaces="$(lan_ifaces)"

  # /etc/issue: agetty fills in \4{eth0} with the card's current address, so
  # the banner stays right when DHCP hands out a new one. Backslashes in the
  # logo are doubled because agetty reads them as escapes.
  backup_once /etc/issue issue
  {
    nocap_logo | sed 's/\\/\\\\/g'
    echo
    echo "  Powered By Sha The IT Guy"
    echo
    echo "  Open NoCapOS in a browser on your network:"
    echo "    http://$MDNS_NAME.local"
    if [ -n "$ifaces" ]; then
      for i in $ifaces; do echo "    https://\\4{$i}$suffix"; done
    else
      echo "    https://\\4$suffix"
    fi
    echo
    echo "  \\S{PRETTY_NAME}  \\n  \\l"
    echo
  } >/etc/issue

  # MOTD after SSH/console login. Debian/Ubuntu build it from the scripts in
  # /etc/update-motd.d: switch the stock ones off (chmod -x, listed so
  # uninstall.sh switches them back on) and add ours, which reads the
  # addresses at login time. Elsewhere /etc/motd is a static file.
  backup_once /etc/motd motd
  if [ -d /etc/update-motd.d ]; then
    local f
    for f in /etc/update-motd.d/*; do
      [ -f "$f" ] && [ -x "$f" ] && [ "$(basename "$f")" != 05-nocapos ] || continue
      chmod -x "$f"
      basename "$f" >>"$BRAND_DIR/motd-disabled.list"
    done
    {
      echo '#!/bin/sh'
      echo '# NoCapOS login banner (removed by uninstall.sh)'
      echo "cat <<'LOGO'"
      nocap_logo
      echo 'LOGO'
      echo 'echo'
      echo 'echo "  Powered By Sha The IT Guy"'
      echo 'echo'
      echo "echo \"  http://$MDNS_NAME.local\""
      echo "for ip in \$(hostname -I 2>/dev/null); do case \"\$ip\" in *:*|172.1[7-9].*|172.2[0-9].*|172.3[01].*) continue ;; esac; echo \"  https://\$ip$suffix\"; done"
      echo 'echo'
    } >/etc/update-motd.d/05-nocapos
    chmod 755 /etc/update-motd.d/05-nocapos
    : >/etc/motd
  else
    {
      nocap_logo
      echo
      echo "  Powered By Sha The IT Guy"
      echo
      echo "  http://$MDNS_NAME.local"
      for i in $(hostname -I 2>/dev/null); do case "$i" in *:*) ;; *) echo "  https://$i$suffix" ;; esac; done
      echo
    } >/etc/motd
  fi
}

# ---------------------------------------------------------------- boot splash
# The "nocapos" Plymouth theme: the logo on near-black with loading dots and
# a progress bar while the machine boots. The previous theme and every
# kernel command line token added here are recorded in $SPLASH_DIR, so
# uninstall.sh puts them back.
SPLASH_DIR="$DATA/bootsplash-backup"
SPLASH_THEME=/usr/share/plymouth/themes/nocapos
PLYMOUTH_CONF=/etc/plymouth/plymouthd.conf

# >>> cmdline helpers (pure; tested by backend/internal/deploytest)
# cmdline_with TOKEN...: reads a kernel command line (Raspberry Pi
# cmdline.txt) on stdin and prints it as one line with each token added
# once; what was there stays as it was.
cmdline_with() (
  set -f
  local out="" w tok
  for w in $(tr '\r\n' '  '); do out="$out $w"; done
  for tok in "$@"; do
    case " $out " in *" $tok "*) ;; *) out="$out $tok" ;; esac
  done
  printf '%s\n' "${out# }"
)

# cmdline_without TOKEN...: the opposite, for uninstalling.
cmdline_without() (
  set -f
  local out="" w tok keep
  for w in $(tr '\r\n' '  '); do
    keep=1
    for tok in "$@"; do [ "$w" = "$tok" ] && keep=0; done
    [ "$keep" -eq 0 ] || out="$out $w"
  done
  printf '%s\n' "${out# }"
)

# grub_default_with TOKEN...: reads /etc/default/grub on stdin and prints it
# with the tokens added to GRUB_CMDLINE_LINUX_DEFAULT (adding that line if
# it's missing). Everything else is left exactly as it was.
grub_default_with() {
  awk -v toks="$*" '
    function addtoks(v,   n, t, i, have) {
      n = split(toks, t, " ")
      for (i = 1; i <= n; i++) {
        have = (" " v " ") ~ (" " t[i] " ")
        if (!have) v = (v == "" ? t[i] : v " " t[i])
      }
      return v
    }
    /^GRUB_CMDLINE_LINUX_DEFAULT=/ && !done {
      v = substr($0, length("GRUB_CMDLINE_LINUX_DEFAULT=") + 1)
      q = substr(v, 1, 1)
      if (q == "\"" || q == "\047") { v = substr(v, 2); sub(q "[[:space:]]*$", "", v) }
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", v)
      print "GRUB_CMDLINE_LINUX_DEFAULT=\"" addtoks(v) "\""
      done = 1
      next
    }
    { print }
    END { if (!done) print "GRUB_CMDLINE_LINUX_DEFAULT=\"" addtoks("") "\"" }
  '
}

# grub_default_without TOKEN...: removes the tokens from GRUB_CMDLINE_LINUX_DEFAULT.
grub_default_without() {
  awk -v toks="$*" '
    /^GRUB_CMDLINE_LINUX_DEFAULT=/ {
      v = substr($0, length("GRUB_CMDLINE_LINUX_DEFAULT=") + 1)
      q = substr(v, 1, 1)
      if (q == "\"" || q == "\047") { v = substr(v, 2); sub(q "[[:space:]]*$", "", v) }
      n = split(v, w, " "); m = split(toks, t, " "); out = ""
      for (i = 1; i <= n; i++) {
        drop = 0
        for (j = 1; j <= m; j++) if (w[i] == t[j]) drop = 1
        if (!drop && w[i] != "") out = (out == "" ? w[i] : out " " w[i])
      }
      print "GRUB_CMDLINE_LINUX_DEFAULT=\"" out "\""
      next
    }
    { print }
  '
}

# tokens_missing LINE TOKEN...: prints the tokens LINE doesn't have yet.
tokens_missing() (
  set -f
  local line=" $1 " tok out=""
  shift
  for tok in "$@"; do case "$line" in *" $tok "*) ;; *) out="$out $tok" ;; esac; done
  printf '%s\n' "${out# }"
)

# plymouth_conf_with_scale: reads plymouthd.conf on stdin and prints it with
# DeviceScale=1 in its [Daemon] section (the section added if missing).
plymouth_conf_with_scale() {
  awk '
    { print }
    /^[[:space:]]*\[Daemon\][[:space:]]*$/ && !done { print "DeviceScale=1"; done = 1 }
    END { if (!done) { print "[Daemon]"; print "DeviceScale=1" } }
  '
}

# plymouth_conf_without_scale: the opposite, for uninstalling.
plymouth_conf_without_scale() {
  awk '!/^DeviceScale=1$/'
}
# <<< cmdline helpers

# pi_cmdline: the Raspberry Pi's kernel command line file, if this is one.
pi_cmdline() {
  local f
  for f in /boot/firmware/cmdline.txt /boot/cmdline.txt; do
    if [ -f "$f" ]; then echo "$f"; return 0; fi
  done
  return 1
}

# setup_splash_theme: the NoCapOS Plymouth theme in place and chosen (the
# one there before is kept for uninstall), the initramfs rebuilt with it.
setup_splash_theme() {
  mkdir -p "$SPLASH_DIR"
  chmod 700 "$SPLASH_DIR"
  local current changed=0
  current="$(plymouth-set-default-theme 2>/dev/null || true)"
  if [ ! -f "$SPLASH_DIR/theme" ] && [ "$current" != nocapos ]; then echo "${current:-text}" >"$SPLASH_DIR/theme"; fi
  if ! diff -rq "$BUNDLE_DIR/plymouth" "$SPLASH_THEME" >/dev/null 2>&1; then
    rm -rf "$SPLASH_THEME"
    mkdir -p "$SPLASH_THEME"
    cp -R "$BUNDLE_DIR/plymouth/." "$SPLASH_THEME/"
    chmod -R a+rX "$SPLASH_THEME"
    changed=1
  fi
  # The splash draws at the screen's own pixels (it sizes itself to the
  # screen): with Plymouth's 2x scaling on sharp screens the logo and text
  # came out soft and blocky. A DeviceScale someone set stays as it is.
  if ! grep -qs '^[[:space:]]*DeviceScale[[:space:]]*=' "$PLYMOUTH_CONF"; then
    mkdir -p "$(dirname "$PLYMOUTH_CONF")"
    [ -f "$PLYMOUTH_CONF" ] || : >"$PLYMOUTH_CONF"
    plymouth_conf_with_scale <"$PLYMOUTH_CONF" >"$PLYMOUTH_CONF.nocap.tmp" &&
      cat "$PLYMOUTH_CONF.nocap.tmp" >"$PLYMOUTH_CONF" && touch "$SPLASH_DIR/device-scale-added"
    rm -f "$PLYMOUTH_CONF.nocap.tmp"
    changed=1
  fi
  if [ "$current" != nocapos ] || [ "$changed" -eq 1 ]; then
    info "Setting up the NoCapOS boot splash"
    # -R rebuilds the initramfs so the splash shows from the very start.
    if ! plymouth-set-default-theme -R nocapos >/dev/null 2>&1; then
      plymouth-set-default-theme nocapos >/dev/null 2>&1 || { warn "couldn't set the boot splash theme"; return 0; }
      warn "boot splash set, but the initramfs couldn't be rebuilt; it shows a little later in the boot"
    fi
  fi
}

setup_bootsplash() {
  [ -f "$BUNDLE_DIR/plymouth/nocapos.script" ] || return 0 # an older bundle
  if ! has plymouth-set-default-theme && [ "$MINIMAL" -eq 0 ]; then
    local mgr
    mgr="$(pkg_manager)"
    case "$mgr" in
      # plymouth: the splash itself (start, shutdown, restart, the disk
      # password); plymouth-themes: its graphics plugins; plymouth-label:
      # the splash's text (status line, the password question).
      apt) pkg_available apt plymouth && pkg_install apt plymouth plymouth-themes || true
        pkg_available apt plymouth-label && pkg_install apt plymouth-label || true ;;
      dnf) pkg_install dnf plymouth plymouth-scripts || true ;;
    esac
  fi
  if has plymouth-set-default-theme; then
    setup_splash_theme
  else
    warn "Plymouth isn't available, so the NoCapOS boot splash was skipped (the boot is still silent)"
  fi

  # The kernel needs "quiet splash" for Plymouth to draw instead of boot
  # text; the rest of the tokens hide firmware logos and boot messages.
  local f add BOOT_TOKENS="${SPLASH_TOKENS:-quiet splash} ${EXTRA_BOOT_TOKENS:-}" dropins=0
  BOOT_GRUB_CHANGED=0
  # Boot menus, kernel lines and firmware: nocap-boot (via brand_boot) on
  # every boot method it knows. The edits below are only for what it can't
  # do: an older bundle, or a GRUB that doesn't read /etc/default/grub.d.
  if [ "$DESKTOP_FULL_OK" -eq 1 ]; then
    brand_boot || warn "some boot menus couldn't be branded"
    if grub_reads_dropins ""; then dropins=1; fi
  fi
  mkdir -p "$SPLASH_DIR"
  chmod 700 "$SPLASH_DIR"
  if [ "$DESKTOP_FULL_OK" -eq 1 ] && pi_cmdline >/dev/null; then
    : # nocap-boot did the Raspberry Pi's cmdline.txt
  elif f="$(pi_cmdline)"; then
    # A serial console (enabled on many Pi images) makes Plymouth fall back to text.
    add="$(tokens_missing "$(tr '\r\n' '  ' <"$f")" $BOOT_TOKENS plymouth.ignore-serial-consoles)"
    if [ -n "$add" ]; then
      [ -f "$SPLASH_DIR/cmdline.txt" ] || cp -p "$f" "$SPLASH_DIR/cmdline.txt"
      # shellcheck disable=SC2086 # add is a list of tokens
      # shellcheck disable=SC2086 # add is a list of tokens
      cmdline_with $add <"$f" >"$f.nocap.tmp" && cat "$f.nocap.tmp" >"$f" && rm -f "$f.nocap.tmp"
      echo "$add" >>"$SPLASH_DIR/cmdline-added"
    fi
  elif [ -f /etc/default/grub ] && [ "$dropins" -eq 0 ]; then
    local cur
    cur="$(sed -n 's/^GRUB_CMDLINE_LINUX_DEFAULT=//p' /etc/default/grub | head -1 | tr -d "\"'")"
    add="$(tokens_missing "$cur" $BOOT_TOKENS)"
    if [ -n "$add" ]; then
      [ -f "$SPLASH_DIR/grub" ] || cp -p /etc/default/grub "$SPLASH_DIR/grub"
      # shellcheck disable=SC2086
      grub_default_with $add </etc/default/grub >/etc/default/grub.nocap.tmp && cat /etc/default/grub.nocap.tmp >/etc/default/grub
      rm -f /etc/default/grub.nocap.tmp
      echo "$add" >>"$SPLASH_DIR/grub-added"
      BOOT_GRUB_CHANGED=1
    fi
  fi
  if [ "$BOOT_GRUB_CHANGED" -eq 1 ]; then
    if has update-grub; then update-grub >/dev/null 2>&1 || warn "update-grub failed; the splash shows after the next GRUB update"
    elif has grub2-mkconfig && [ -f /boot/grub2/grub.cfg ]; then grub2-mkconfig -o /boot/grub2/grub.cfg >/dev/null 2>&1 || true
    elif has grub-mkconfig && [ -f /boot/grub/grub.cfg ]; then grub-mkconfig -o /boot/grub/grub.cfg >/dev/null 2>&1 || true
    fi
  fi
}

# mDNS: announce this server as <name>.local (default nocap.local) and
# publish NoCapOS as a web service. The system hostname is left alone; if
# Avahi already has a host-name of its own (set by you), it is kept.
setup_mdns() {
  if [ ! -d /etc/avahi ]; then
    warn "Avahi isn't installed, so $MDNS_NAME.local won't resolve (install avahi-daemon, then re-run the installer)"
    return 0
  fi
  mkdir -p "$BRAND_DIR" /etc/avahi/services
  local conf=/etc/avahi/avahi-daemon.conf current=""
  [ -f "$conf" ] && current="$(sed -n 's/^[[:space:]]*host-name[[:space:]]*=[[:space:]]*//p' "$conf" | head -1 | tr -d '[:space:]')"
  if [ -z "$current" ]; then
    backup_once "$conf" avahi-daemon.conf
    if [ -f "$conf" ] && grep -q '^\[server\]' "$conf"; then
      sed -i "/^\[server\]/a host-name=$MDNS_NAME" "$conf"
    else
      printf '[server]\nhost-name=%s\n' "$MDNS_NAME" >>"$conf"
    fi
  elif [ "$current" != "$MDNS_NAME" ]; then
    info "Avahi already announces this server as $current.local; keeping that name"
    MDNS_NAME="$current"
  fi
  cat >/etc/avahi/services/nocapos.service <<EOF
<?xml version="1.0" standalone='no'?>
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<!-- NoCapOS web desktop (removed by uninstall.sh) -->
<service-group>
  <name replace-wildcards="yes">NoCapOS on %h</name>
  <service>
    <type>_https._tcp</type>
    <port>$PORT</port>
  </service>
  <service>
    <type>_http._tcp</type>
    <port>80</port>
  </service>
</service-group>
EOF
  systemctl enable avahi-daemon >/dev/null 2>&1 || true
  systemctl restart avahi-daemon >/dev/null 2>&1 || warn "avahi-daemon didn't restart; $MDNS_NAME.local may not resolve yet"
}

finish() { # $1 = URL, $2 = token
  local ip; ip="$(lan_ip)"
  echo
  info "$NAME is running."
  echo "   Open:  ${1//HOST/$ip}"
  echo "   Your browser warns about the self-signed certificate once; that's expected on a local network."
  if [ -n "$2" ]; then echo "   First start: create your admin from a device on this network (from anywhere else, use the setup token:  $2)"; else echo "   Sign in with your existing account."; fi
  echo "   Files: NoCap Drive is $STORAGE"
  if has ufw && ufw status 2>/dev/null | grep -q "Status: active"; then
    echo "   ufw is active — allow access with:  sudo ufw allow $PORT/tcp && sudo ufw allow 80/tcp && sudo ufw allow 5353/udp"
  fi
}

# ---------------------------------------------------------------- docker mode
install_docker_mode() {
  ensure_docker 1
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing (Debian/Ubuntu: apt install docker-compose-plugin)"
  local running_here=0
  [ -f "$PREFIX/docker-compose.yml" ] && (cd "$PREFIX" && docker compose ps -q traefik 2>/dev/null | grep -q .) && running_here=1
  if [ "$running_here" -eq 0 ]; then
    for p in 80 443; do port_busy "$p" && die "port $p is already in use (stop that program, or use the native install with --port)"; done
  fi
  info "Copying files to $PREFIX"
  mkdir -p "$PREFIX/rootfs/data"
  install -m 0755 "$BUNDLE_DIR/alfad" "$PREFIX/alfad"
  install -m 0644 "$BUNDLE_DIR/docker-compose.yml" "$BUNDLE_DIR/docker-compose.nvidia.yml" "$BUNDLE_DIR/Dockerfile.bundle" "$PREFIX/"
  local sock=/var/run/docker.sock gid compose_files=docker-compose.yml
  [ -S "$sock" ] || die "Docker socket not found at $sock"
  gid="$(stat -c %g "$sock")"
  if has nvidia-smi && docker info 2>/dev/null | grep -qi 'nvidia'; then
    info "NVIDIA runtime found: enabling GPU metrics"
    compose_files="docker-compose.yml:docker-compose.nvidia.yml"
  fi
  local env="$PREFIX/.env"
  touch "$env"; chmod 600 "$env"
  set_env() { if grep -q "^$1=" "$env"; then sed -i "s|^$1=.*|$1=$2|" "$env"; else echo "$1=$2" >>"$env"; fi; }
  set_env COMPOSE_FILE "$compose_files"
  set_env DOCKER_GID "$gid"
  set_env ALFA_VERSION "$VERSION"
  set_env ALFA_BUILD_CONTEXT "."
  set_env ALFA_DOCKERFILE "Dockerfile.bundle"
  set_env ALFA_STORAGE_DIR "$STORAGE"
  prepare_storage 65532:65532
  info "Starting containers (first start pulls Traefik and builds the image)"
  (cd "$PREFIX" && docker compose up -d --build --remove-orphans)
  info "Waiting for $NAME"
  local token="" ready=0 logs
  for _ in $(seq 1 60); do
    logs="$(cd "$PREFIX" && docker compose logs --no-color --no-log-prefix alfad 2>/dev/null || true)"
    if since_last_start <<<"$logs" | grep '"alfad ready"' >/dev/null; then ready=1; token="$(setup_token <<<"$logs")"; break; fi
    sleep 1
  done
  [ "$ready" -eq 1 ] || die "$NAME did not start; check: cd $PREFIX && docker compose logs alfad"
  finish "https://HOST/" "$token"
  echo "   Docker mode: NoCapOS manages apps, but not this server's users, network or power."
  echo "   Manage:  cd $PREFIX && docker compose ps | logs -f alfad | restart"
}

# ---------------------------------------------------------------- native mode
# Moves an older "Alfa OS" native install (alfad.service, /var/lib/alfaos) over.
migrate_alfaos() {
  [ -f /etc/systemd/system/alfad.service ] || return 0
  info "Upgrading the previous Alfa OS install to $NAME"
  systemctl disable --now alfad 2>/dev/null || true
  if [ -f /etc/alfaos/alfad.env ] && [ "$STORAGE_SET" -eq 0 ]; then
    local old
    old="$(sed -n 's/^ALFA_FILE_ROOTS=//p' /etc/alfaos/alfad.env | tr -d '"' | cut -d, -f1 | cut -d= -f2-)"
    [ -n "$old" ] && STORAGE="$old"
  fi
  if [ -d /var/lib/alfaos ] && [ ! -e "$DATA" ]; then mv /var/lib/alfaos "$DATA"; fi
  rm -rf /etc/systemd/system/alfad.service /etc/systemd/system/alfad.service.d /usr/local/bin/alfad
  systemctl daemon-reload
}

# Updates keep the previous binary and a copy of the database, so an update
# that doesn't start can be put back the way it was.
PREV_BIN="$BIN.prev"
DB_BACKUP="$DATA/pre-update"

# install_atomic MODE SRC DEST: DEST is either the old file or the complete
# new one, even if the power goes out halfway (plain install(1) deletes
# DEST first and then copies into it, so a cut there leaves a broken
# binary that can't start, update or roll back).
install_atomic() {
  local tmp="$3.nocap-new"
  install -m "$1" "$2" "$tmp" || { rm -f "$tmp"; return 1; }
  sync -f "$tmp" 2>/dev/null || sync
  mv -f "$tmp" "$3" || { rm -f "$tmp"; return 1; }
  sync -f "$(dirname "$3")" 2>/dev/null || true
}

backup_for_rollback() {
  [ -f "$BIN" ] || return 1
  cp -p "$BIN" "$PREV_BIN" || return 1
  rm -rf "$DB_BACKUP"
  if [ -f "$DATA/alfa.db" ]; then
    mkdir -p "$DB_BACKUP"
    chmod 700 "$DB_BACKUP"
    local f
    for f in alfa.db alfa.db-wal alfa.db-shm; do
      if [ -f "$DATA/$f" ]; then cp -p "$DATA/$f" "$DB_BACKUP/$f"; fi
    done
  fi
  return 0
}

wait_native() { # sets READY and TOKEN
  local logs deadline
  READY=0 TOKEN=""
  # Up to 2 minutes: a Raspberry Pi on an SD card can take a while to start,
  # and giving up too early would roll back an update that was fine.
  deadline=$((SECONDS + 120))
  while [ "$SECONDS" -lt "$deadline" ]; do
    logs="$(journalctl -u nocapos --no-pager -o cat -n 400 2>/dev/null || true)"
    if since_last_start <<<"$logs" | grep '"alfad ready"' >/dev/null; then READY=1; TOKEN="$(setup_token <<<"$logs")"; break; fi
    systemctl is-failed --quiet nocapos && break
    sleep 1
  done
}

rollback_native() {
  local prev
  prev="$("$PREV_BIN" version 2>/dev/null || echo "the previous version")"
  warn "$NAME $VERSION did not start; putting back $prev"
  systemctl stop nocapos 2>/dev/null || true
  install_atomic 0755 "$PREV_BIN" "$BIN"
  if [ -f "$DB_BACKUP/alfa.db" ]; then
    rm -f "$DATA/alfa.db-wal" "$DATA/alfa.db-shm"
    local f
    for f in alfa.db alfa.db-wal alfa.db-shm; do
      if [ -f "$DB_BACKUP/$f" ]; then cp -p "$DB_BACKUP/$f" "$DATA/$f"; fi
    done
  fi
  systemctl restart nocapos
  wait_native
  if [ "$READY" -eq 1 ]; then
    die "the update to $VERSION failed and was rolled back: $prev is running again with its database as it was. Details: journalctl -u nocapos -e"
  fi
  die "the update to $VERSION failed and $prev didn't start either. Check: journalctl -u nocapos -e (database copy: $DB_BACKUP)"
}

# Started from inside NoCapOS itself (Update now in an older version, or its
# host terminal), this installer runs in nocapos.service's cgroup, and
# stopping the service below would kill it halfway through. So it moves to a
# transient unit of its own first and follows that one from here.
detach_from_service() {
  [ -z "${NOCAP_DETACHED:-}" ] || return 0
  grep -qs 'nocapos\.service' /proc/self/cgroup || return 0
  has systemd-run || return 0
  local work="$DATA/update-bundle" unit out log tailpid="" rc
  unit="nocapos-install-$(date +%s)"
  rm -rf "$work"
  mkdir -p "$work"
  chmod 700 "$work"
  cp -a "$BUNDLE_DIR/." "$work/" # the bundle may sit in the service's private /tmp
  out="$(readlink -f "/proc/$$/fd/1" 2>/dev/null || true)"
  if [ -n "$out" ] && [ -f "$out" ]; then log="$out"; else log="$work/install.log"; : >"$log"; fi
  info "Continuing in its own service ($unit), so restarting $NAME doesn't stop it"
  # An older NoCapOS's lock (a bare timestamp) is never removed by the updater
  # that wrote it, since that one stops with the service: clear it at the end.
  if ! systemd-run --unit="$unit" --collect --quiet --setenv=NOCAP_DETACHED=1 /bin/bash -c '
      bash "$1/install.sh" "${@:4}" >>"$2" 2>&1; rc=$?
      echo "$rc" >"$1/rc"
      if [ -f "$3/update.running" ] && ! grep -q "^{" "$3/update.running"; then rm -f "$3/update.running"; fi
      sleep 10; rm -rf "$1"; exit "$rc"' _ "$work" "$log" "$DATA" "${ARGS[@]}"; then
    warn "Couldn't start a separate service for the update; carrying on here"
    rm -rf "$work"
    return 0
  fi
  [ "$log" = "$out" ] || { tail -n +1 -f "$log" & tailpid=$!; }
  while [ ! -f "$work/rc" ] && systemctl is-active --quiet "$unit"; do sleep 1; done
  sleep 1
  [ -z "$tailpid" ] || kill "$tailpid" 2>/dev/null || true
  rc="$(cat "$work/rc" 2>/dev/null || echo 1)"
  exit "$rc"
}

# Run by hand (not by Update now), clear an update lock whose updater is gone:
# an older NoCapOS's bare-timestamp lock (its updater stopped with the
# service), or one naming a unit that no longer runs. Left behind, it makes
# Settings think an update is still going (and then that it failed).
clear_stale_update_lock() {
  local lock="$DATA/update.running" unit
  [ -f "$lock" ] || return 0
  [ -z "${NOCAP_UPDATER:-}" ] && [ -z "${NOCAP_DETACHED:-}" ] || return 0
  if ! grep -q '^{' "$lock"; then rm -f "$lock"; return 0; fi
  unit="$(sed -n 's/.*"unit":"\([A-Za-z0-9_.@-]*\)".*/\1/p' "$lock")"
  if [ -z "$unit" ] || ! systemctl is-active --quiet "$unit" 2>/dev/null; then rm -f "$lock"; fi
}

# ---------------------------------------------------------------- boot safety
# boot_safety: on every install and update (never in a container), so a PC
# that stops partway through starting heals itself or offers a way out:
#   - the boot loader knows its disk (grub_boot_disk), so its updates finish;
#   - a disk check at start repairs what it finds instead of stopping at an
#     emergency prompt (fsck.repair=yes, read by the initramfs and systemd);
#   - when a start doesn't finish, the next one shows the boot menu for ten
#     seconds (the previous kernel is under Advanced options), and it hides
#     again once a start finishes (nocapos-boot-ok.service).
BOOT_SAFE_CFG=/etc/default/grub.d/nocapos-safe.cfg
BOOT_FAILSAFE=/etc/grub.d/09_nocapos_failsafe
BOOT_OK_UNIT=/etc/systemd/system/nocapos-boot-ok.service

render_boot_safe_cfg() {
  cat <<'EOF'
# NoCapOS (written by NoCapOS): a disk check at start repairs what it finds
# instead of stopping at an emergency prompt. update-grub reads this file.
case " ${GRUB_CMDLINE_LINUX:-} " in
  *" fsck.repair="*) ;;
  *) GRUB_CMDLINE_LINUX="${GRUB_CMDLINE_LINUX:+$GRUB_CMDLINE_LINUX }fsck.repair=yes" ;;
esac
EOF
}

# The menu part only where GRUB can write its environment block: /boot/grub
# on a plain ext2/3/4 partition (not LVM, RAID, encrypted or ZFS).
render_boot_failsafe() {
  cat <<'EOF'
#!/bin/sh
# NoCapOS (written by NoCapOS): after a start that didn't finish, the boot
# menu shows for ten seconds; nocapos-boot-ok.service marks a finished start.
fs="$(grub-probe --target=fs /boot/grub 2>/dev/null || true)"
abstraction="$(grub-probe --target=abstraction /boot/grub 2>/dev/null || true)"
[ "$fs" = ext2 ] && [ -z "$abstraction" ] || exit 0
cat <<'GRUB'
if [ -s $prefix/grubenv ]; then load_env nocap_ok; fi
if [ "${nocap_ok}" = "0" ]; then
  set timeout_style=menu
  set timeout=10
fi
if [ "${nocap_ok}" = "1" ]; then
  set nocap_ok=0
  save_env nocap_ok
fi
GRUB
EOF
}

render_boot_ok_unit() {
  cat <<'EOF'
# NoCapOS (written by NoCapOS): this start finished, so the boot menu stays
# hidden next time (see /etc/grub.d/09_nocapos_failsafe).
[Unit]
Description=NoCapOS: mark this start as finished
After=multi-user.target
ConditionPathExists=/boot/grub/grubenv

[Service]
Type=oneshot
ExecStart=/usr/bin/grub-editenv /boot/grub/grubenv set nocap_ok=1

[Install]
WantedBy=multi-user.target
EOF
}

# write_if_changed FILE MODE: stdin to FILE when it differs; true if written.
write_if_changed() {
  local tmp
  tmp="$(mktemp)"
  cat >"$tmp"
  if [ -f "$1" ] && cmp -s "$tmp" "$1"; then rm -f "$tmp"; return 1; fi
  mkdir -p "$(dirname "$1")"
  install -m "$2" "$tmp" "$1"
  rm -f "$tmp"
}

boot_safety() {
  system_container && return 0
  grub_boot_disk || true
  local f add changed=0
  if f="$(pi_cmdline)"; then
    add="$(tokens_missing "$(tr '\r\n' '  ' <"$f")" fsck.repair=yes)"
    if [ -n "$add" ]; then
      # shellcheck disable=SC2086 # add is a list of tokens
      cmdline_with $add <"$f" >"$f.nocap.tmp" && cat "$f.nocap.tmp" >"$f"
      rm -f "$f.nocap.tmp"
    fi
    return 0
  fi
  has update-grub && [ -d /etc/default/grub.d ] || return 0
  render_boot_safe_cfg | write_if_changed "$BOOT_SAFE_CFG" 0644 && changed=1
  render_boot_failsafe | write_if_changed "$BOOT_FAILSAFE" 0755 && changed=1
  if render_boot_ok_unit | write_if_changed "$BOOT_OK_UNIT" 0644; then
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  systemctl enable nocapos-boot-ok.service >/dev/null 2>&1 || true
  if [ "$changed" -eq 1 ]; then
    if update-grub >/dev/null 2>&1; then
      printf '    boot safety on (disk checks repair themselves; the menu shows after a failed start)\n'
    else
      warn "update-grub failed; boot safety takes effect after the next boot loader update"
    fi
  fi
}

install_native_mode() {
  detach_from_service
  clear_stale_update_lock
  migrate_alfaos
  local fresh=1
  [ -f "$UNIT" ] && fresh=0
  if [ "$fresh" -eq 1 ] && port_busy "$PORT"; then die "port $PORT is already in use (choose another with --port N)"; fi

  ensure_docker 0
  if [ "$MINIMAL" -eq 1 ]; then
    info "Minimal install: skipping the optional host packages (Packages in NoCapOS installs them later)"
  else
    install_host_packages
  fi

  info "Installing $BIN"
  systemctl stop nocapos 2>/dev/null || true
  local can_rollback=0
  if backup_for_rollback; then
    can_rollback=1
    info "Kept the previous version and a copy of the database for rollback"
  fi
  install_atomic 0755 "$BUNDLE_DIR/alfad" "$BIN"
  [ -f "$BUNDLE_DIR/cap" ] && install_atomic 0755 "$BUNDLE_DIR/cap" /usr/local/bin/cap

  mkdir -p "$ETC" "$DATA"
  chmod 700 "$DATA"
  chown -R root:root "$DATA"
  if [ ! -f "$ETC/nocapos.env" ]; then
    cat >"$ETC/nocapos.env" <<EOF
# NoCapOS settings — see README for all ALFA_* options. Restart after edits:
#   systemctl restart nocapos
ALFA_LISTEN_ADDR=:$PORT
ALFA_TLS=auto
ALFA_DATA_DIR=$DATA
ALFA_FILE_ROOTS="NoCap Drive=$STORAGE"
# Whole filesystem in Files as "System" (core OS folders are protected).
ALFA_SYSTEM_ROOT=true
EOF
  fi
  chmod 600 "$ETC/nocapos.env"
  prepare_storage root:root

  install_atomic 0644 "$BUNDLE_DIR/nocapos.service" "$UNIT"
  systemctl daemon-reload
  systemctl enable nocapos >/dev/null
  systemctl restart nocapos

  info "Waiting for $NAME"
  wait_native
  if [ "$READY" -ne 1 ]; then
    [ "$can_rollback" -eq 1 ] && rollback_native
    die "$NAME did not start; check: journalctl -u nocapos -e"
  fi
  setup_desktop
  setup_mdns
  boot_safety || warn "boot safety couldn't be set up; NoCapOS itself is fine"
  if [ "$BRANDING" -eq 1 ]; then
    brand_console
    if ! system_container; then
      setup_bootsplash || warn "the boot splash couldn't be set up; NoCapOS itself is fine"
    fi
  fi
  local url="https://HOST/"
  [ "$PORT" = 443 ] || url="https://HOST:$PORT/"
  finish "$url" "$TOKEN"
  if [ -d /etc/avahi ]; then echo "   Or:    http://$MDNS_NAME.local (redirects to HTTPS)"; fi
  echo "   $NAME runs as root and can manage this server: Linux users (sign in with them), network, power,"
  echo "   storage and a host terminal — all admin-only and recorded in the audit log."
  echo "   Turn on two-factor sign-in under Settings → Security."
  echo "   Manage:  systemctl status|restart nocapos · cap update · cap logs -f · settings in $ETC/nocapos.env"
  pkg_summary
}

if [ "$MODE" = docker ]; then install_docker_mode; else install_native_mode; fi

#!/usr/bin/env bash
# OBS MASTER V5.0 — Read-Only Native Linux / Xubuntu 24.04 LTS Station Readiness Verifier
# Checkpoint 08.2 / 08.13 / 08.26
#
# STRICTLY READ-ONLY:
# - Never installs packages, never modifies OBS/PipeWire/SonoBus/GRUB/AppArmor/drivers.
# - Safe to run as an unprivileged user on a disposable Xubuntu 24.04 lab (or pre-deployment audit).
set -euo pipefail

echo "=== OBS MASTER V5.0 — LINUX READINESS AUDIT (READ-ONLY) ==="
echo "Timestamp: $(date -Is)"
echo "Host: $(hostname) | Kernel: $(uname -r) | Arch: $(uname -m)"
if [ -f /etc/os-release ]; then
  grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release || true
fi

echo ""
echo "=== 1. DISPLAY & DESKTOP SESSION ==="
echo "XDG_CURRENT_DESKTOP=${XDG_CURRENT_DESKTOP:-unset} | XDG_SESSION_TYPE=${XDG_SESSION_TYPE:-unset} | DISPLAY=${DISPLAY:-unset}"

echo ""
echo "=== 2. GPU / DRI / VAAPI (READ-ONLY) ==="
command -v lspci >/dev/null 2>&1 && lspci -nnk | grep -A3 -iE 'vga|3d|display' || echo "lspci not installed"
ls -l /dev/dri/ 2>/dev/null || echo "/dev/dri not present"
ls -l /dev/dri/by-path/ 2>/dev/null || true
command -v vainfo >/dev/null 2>&1 && vainfo 2>&1 | head -n 30 || echo "vainfo not installed"
command -v glxinfo >/dev/null 2>&1 && glxinfo -B 2>&1 | head -n 20 || echo "glxinfo not installed"

echo ""
echo "=== 3. APPARMOR & UNPRIVILEGED USERNS ==="
cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo "sysctl not present"
if [ -f /opt/obs-master/chrome-sandbox ]; then
  stat -c '%a %U:%G %n' /opt/obs-master/chrome-sandbox
else
  echo "obs-master not installed at /opt/obs-master"
fi

echo ""
echo "=== 4. SECRET SERVICE / D-BUS ==="
echo "DBUS_SESSION_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:+present}"
if command -v busctl >/dev/null 2>&1; then
  busctl --user list 2>/dev/null | grep -iE 'secrets|keyring|kwallet' || echo "No Secret Service bus detected"
fi

echo ""
echo "=== 5. SYSTEMD --USER & PORT 3000 OWNERSHIP ==="
systemctl --user is-system-running 2>/dev/null || true
ss -ltnp 'sport = :3000' 2>/dev/null || echo "ss unavailable"

echo ""
echo "=== 6. OFFLINE FONTS (LIBERATION / DEJAVU) ==="
if command -v fc-list >/dev/null 2>&1; then
  fc-list : family | grep -iE 'Liberation|DejaVu' | sort -u | head -n 12
fi

echo ""
echo "=== 7. OBS STUDIO & PIPEWIRE (READ-ONLY) ==="
command -v obs >/dev/null 2>&1 && obs --version 2>/dev/null || echo "obs binary not found"
command -v wpctl >/dev/null 2>&1 && wpctl status 2>/dev/null | head -n 25 || true
echo "=== AUDIT COMPLETE (ZERO MUTATIONS PERFORMED) ==="

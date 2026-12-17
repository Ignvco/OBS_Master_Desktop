#!/usr/bin/env bash
# Reversible laboratory installer for OBS MASTER systemd --user Graphics Engine unit.
# Does NOT run as root and does NOT enable linger automatically.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SRC="${SCRIPT_DIR}/obs-master-graphics.service"
USER_UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"

if [ "$(id -u)" -eq 0 ]; then
  echo "ERROR: Do not run as root. This service must run under an unprivileged user session." >&2
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "ERROR: systemctl not found on this host." >&2
  exit 1
fi

mkdir -p "${USER_UNIT_DIR}"
cp -p "${UNIT_SRC}" "${USER_UNIT_DIR}/obs-master-graphics.service"
chmod 0644 "${USER_UNIT_DIR}/obs-master-graphics.service"
systemctl --user daemon-reload
echo "Installed user unit to ${USER_UNIT_DIR}/obs-master-graphics.service (not enabled automatically)."
echo "Start manually for lab testing: systemctl --user start obs-master-graphics.service"

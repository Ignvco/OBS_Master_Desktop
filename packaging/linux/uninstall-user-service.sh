#!/usr/bin/env bash
# Reversible laboratory uninstaller for OBS MASTER systemd --user Graphics Engine unit.
# Preserves all user data in ~/.config/STDQ OBS Master/.
set -euo pipefail

USER_UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
UNIT_FILE="${USER_UNIT_DIR}/obs-master-graphics.service"

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user stop obs-master-graphics.service 2>/dev/null || true
  systemctl --user disable obs-master-graphics.service 2>/dev/null || true
fi

rm -f "${UNIT_FILE}"

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload 2>/dev/null || true
fi

echo "Removed obs-master-graphics.service user unit. User data in ~/.config/STDQ OBS Master/ was preserved."

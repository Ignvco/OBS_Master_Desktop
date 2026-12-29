#!/usr/bin/env bash
# OBS MASTER — Native Debian/Ubuntu (.deb) builder for Xubuntu 24.04 amd64 (01C).
# Zero npm packaging dependencies. Zero privileged maintainer scripts.
# User data remains outside /opt/obs-master in ~/.config/STDQ OBS Master/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
if [[ -f "$ROOT_DIR/packaging/stable/build.sh" ]]; then
  echo "Legacy RC builder disabled. Use packaging/stable/build.sh for obs-master-stdq." >&2
  exit 1
fi
DESKTOP_DIR="${ROOT_DIR}/desktop-app"
DEFAULT_SRC="${DESKTOP_DIR}/release/STDQ OBS MASTER-linux-x64"
if [ ! -d "${DEFAULT_SRC}" ] && [ -d "${ROOT_DIR}/STDQ OBS MASTER-linux-x64" ]; then
  DEFAULT_SRC="${ROOT_DIR}/STDQ OBS MASTER-linux-x64"
fi
SRC_DIR="${1:-${DEFAULT_SRC}}"
DEFAULT_OUT="${DESKTOP_DIR}/release"
if [ ! -d "${DESKTOP_DIR}" ]; then
  DEFAULT_OUT="$(cd "$(dirname "${SRC_DIR}")" && pwd)"
fi
OUT_DIR="${2:-${DEFAULT_OUT}}"

ICON_SRC=""
for cand in \
  "${SRC_DIR}/icon.png" \
  "${ROOT_DIR}/assets/icon.png" \
  "${DESKTOP_DIR}/assets/icon.png"; do
  if [ -f "${cand}" ]; then
    ICON_SRC="${cand}"
    break
  fi
done

PKG_NAME="obs-master"
DEB_VERSION="4.2.0~rc8"
ARCH="amd64"
DEB_FILE="${OUT_DIR}/${PKG_NAME}_${DEB_VERSION}_${ARCH}.deb"

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "ERROR: dpkg-deb is required to build native .deb packages on Debian/Ubuntu Linux." >&2
  exit 1
fi

if [ ! -f "${SRC_DIR}/obs-master" ] || [ ! -f "${SRC_DIR}/resources/app.asar" ]; then
  echo "ERROR: Packaged Linux x64 directory not found at ${SRC_DIR}. Run npm --prefix desktop-app run package:linux first." >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/obs-master-deb.XXXXXX")"
trap 'rm -rf "${STAGE_DIR}"' EXIT
# R1 (09D.8): mktemp -d creates 0700; Debian package root MUST be 0755 so / is never restricted.
chmod 0755 "${STAGE_DIR}"

mkdir -p \
  "${STAGE_DIR}/DEBIAN" \
  "${STAGE_DIR}/opt/${PKG_NAME}" \
  "${STAGE_DIR}/usr/bin" \
  "${STAGE_DIR}/usr/share/applications" \
  "${STAGE_DIR}/usr/share/icons/hicolor/512x512/apps"

if [ -z "${ICON_SRC}" ] || [ ! -f "${ICON_SRC}" ]; then
  echo "ERROR: Application icon.png not found alongside certification artifact or desktop-app/assets." >&2
  exit 1
fi

cp -a "${SRC_DIR}/." "${STAGE_DIR}/opt/${PKG_NAME}/"
cp -p "${ICON_SRC}" "${STAGE_DIR}/usr/share/icons/hicolor/512x512/apps/${PKG_NAME}.png"
ln -s "/opt/${PKG_NAME}/obs-master" "${STAGE_DIR}/usr/bin/${PKG_NAME}"

# Enforce strict FHS permissions (R1 + 09D.8):
# - Package root & all opt/usr directories 0755 (non-root read/exec, zero world-writable dirs)
# - All payload files strip group/other write; app.asar strictly 0644
# - chrome-sandbox requires 4755 root:root for Ubuntu 24.04 SUID sandbox without --no-sandbox
find "${STAGE_DIR}/opt" "${STAGE_DIR}/usr" -type d -exec chmod 0755 {} +
find "${STAGE_DIR}/opt/${PKG_NAME}" -type f -exec chmod go-w {} +
chmod 0755 "${STAGE_DIR}/opt/${PKG_NAME}/obs-master"
if [ -f "${STAGE_DIR}/opt/${PKG_NAME}/resources/app.asar" ]; then
  chmod 0644 "${STAGE_DIR}/opt/${PKG_NAME}/resources/app.asar"
fi
if [ -f "${STAGE_DIR}/opt/${PKG_NAME}/chrome-sandbox" ]; then
  chmod 4755 "${STAGE_DIR}/opt/${PKG_NAME}/chrome-sandbox"
fi
chmod 0644 "${STAGE_DIR}/usr/share/icons/hicolor/512x512/apps/${PKG_NAME}.png"

# R2 (09D.8): Valid freedesktop.org registered categories only (removed non-standard Broadcasting).
cat > "${STAGE_DIR}/usr/share/applications/${PKG_NAME}.desktop" <<'DESKTOP'
[Desktop Entry]
Name=OBS MASTER
Comment=Broadcast Production Graphics & Control Station for OBS Studio
Exec=/opt/obs-master/obs-master %U
Icon=obs-master
Terminal=false
Type=Application
Categories=AudioVideo;Video;
StartupWMClass=STDQ OBS MASTER
DESKTOP
chmod 0644 "${STAGE_DIR}/usr/share/applications/${PKG_NAME}.desktop"
if command -v desktop-file-validate >/dev/null 2>&1; then
  desktop-file-validate "${STAGE_DIR}/usr/share/applications/${PKG_NAME}.desktop"
fi

INSTALLED_KB="$(du -sk "${STAGE_DIR}/opt" "${STAGE_DIR}/usr" | awk '{sum+=$1} END {print sum}')"

cat > "${STAGE_DIR}/DEBIAN/control" <<CONTROL
Package: ${PKG_NAME}
Version: ${DEB_VERSION}
Section: video
Priority: optional
Architecture: ${ARCH}
Installed-Size: ${INSTALLED_KB}
Depends: libgtk-3-0t64 | libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0t64 | libatspi2.0-0, libuuid1, libsecret-1-0, libasound2t64 | libasound2
Maintainer: Equipo Si Te Dijera Que <obs-master@sitedijeraque.cl>
Description: OBS MASTER V5.0 - Broadcast Production Edition
 Visual graphics, rundown, and control station for OBS Studio via WebSocket v5.
 Built cleanly without bundled npm build tools or privileged maintainer scripts.
CONTROL
chmod 0644 "${STAGE_DIR}/DEBIAN/control"

(cd "${STAGE_DIR}" && find opt usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums)
chmod 0644 "${STAGE_DIR}/DEBIAN/md5sums"

mkdir -p "${OUT_DIR}"
dpkg-deb --build --root-owner-group -Zxz "${STAGE_DIR}" "${DEB_FILE}"
sha256sum "${DEB_FILE}"

#!/usr/bin/env bash
# OBS MASTER V5.0 — Read-Only Station Preflight Audit for BROADCAST-01 (Checkpoint 09A.6)
# STRICTLY READ-ONLY:
# - Never requires root/sudo
# - Never accesses passwords, stream keys, or private OBS profiles
# - Never installs packages, alters services, modifies AppArmor, or runs speedtests/load tests
# - Classifies every probe explicitly as: AVAILABLE | UNAVAILABLE | UNSUPPORTED | PERMISSION_DENIED | NOT RUN
set -euo pipefail

OUT_DIR="${1:-./broadcast-01-preflight-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "${OUT_DIR}"

SUMMARY="${OUT_DIR}/summary.txt"
CHECKS="${OUT_DIR}/checks.tsv"
DETAILS="${OUT_DIR}/details.log"

printf "CHECK_ID\tSTATUS\tVALUE\n" > "${CHECKS}"
: > "${DETAILS}"

record() {
  local id="$1" status="$2" val="$3"
  val="$(printf '%s' "${val}" | tr '\n\t' '  ' | sed 's/  */ /g' | cut -c1-240)"
  printf "%s\t%s\t%s\n" "${id}" "${status}" "${val}" >> "${CHECKS}"
}

section() {
  printf "\n===== %s =====\n" "$1" >> "${DETAILS}"
}

safe_read() {
  local path="$1"
  if [ ! -e "${path}" ]; then
    echo "__UNAVAILABLE__"
  elif [ ! -r "${path}" ]; then
    echo "__PERMISSION_DENIED__"
  else
    cat "${path}" 2>/dev/null || echo "__PERMISSION_DENIED__"
  fi
}

section "METADATA"
echo "timestamp_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "${DETAILS}"
echo "script=broadcast-01-preflight.sh (Fase 09A — strictly read-only)" >> "${DETAILS}"
echo "uid=$(id -u) (non-root expected)" >> "${DETAILS}"

# 1. OS / Kernel / Architecture
section "OS_KERNEL_ARCH"
if [ -r /etc/os-release ]; then
  OS_PRETTY="$(grep -E '^PRETTY_NAME=' /etc/os-release | head -n1 | cut -d= -f2- | tr -d '"')"
  record "os" "AVAILABLE" "${OS_PRETTY}"
  echo "os=${OS_PRETTY}" >> "${DETAILS}"
else
  record "os" "UNAVAILABLE" "/etc/os-release missing"
fi
record "kernel" "AVAILABLE" "$(uname -r)"
record "architecture" "AVAILABLE" "$(uname -m)"

# 2. CPU / RAM / Available Memory / Swap
section "CPU_MEMORY"
CPU_MODEL=""
CPU_SOURCE=""
if command -v lscpu >/dev/null 2>&1; then
  LSCPU_OUT=""
  if LSCPU_OUT="$(lscpu 2>/dev/null)"; then
    CPU_MODEL="$(printf '%s\n' "${LSCPU_OUT}" | awk -F: '/Model name/ {gsub(/^ +/, "", $2); print $2; exit}')"
    [ -n "${CPU_MODEL}" ] && CPU_SOURCE="lscpu"
  else
    echo "lscpu_warning=command present but returned non-zero (e.g. missing /sys/devices/system/cpu/possible); falling back" >> "${DETAILS}"
  fi
fi
if [ -z "${CPU_MODEL}" ] && [ -r /proc/cpuinfo ]; then
  CPU_MODEL="$(awk -F: '/model name/ {gsub(/^ +/, "", $2); print $2; exit}' /proc/cpuinfo || true)"
  [ -n "${CPU_MODEL}" ] && CPU_SOURCE="/proc/cpuinfo"
fi
if [ -n "${CPU_MODEL}" ]; then
  CPU_CORES="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo unknown)"
  record "cpu" "AVAILABLE" "${CPU_MODEL} (threads=${CPU_CORES}, source=${CPU_SOURCE})"
else
  record "cpu" "UNSUPPORTED" "lscpu failed or unavailable and /proc/cpuinfo unreadable"
fi

if [ -r /proc/meminfo ]; then
  MEM_TOTAL="$(awk '/^MemTotal:/ {print $2 " " $3}' /proc/meminfo)"
  MEM_AVAIL="$(awk '/^MemAvailable:/ {print $2 " " $3}' /proc/meminfo)"
  SWAP_TOTAL="$(awk '/^SwapTotal:/ {print $2 " " $3}' /proc/meminfo)"
  SWAP_FREE="$(awk '/^SwapFree:/ {print $2 " " $3}' /proc/meminfo)"
  record "ram_total" "AVAILABLE" "${MEM_TOTAL}"
  record "ram_available" "AVAILABLE" "${MEM_AVAIL}"
  record "swap" "AVAILABLE" "total=${SWAP_TOTAL}, free=${SWAP_FREE}"
  grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo >> "${DETAILS}"
else
  record "ram_total" "UNSUPPORTED" "/proc/meminfo unavailable"
  record "ram_available" "UNSUPPORTED" "/proc/meminfo unavailable"
  record "swap" "UNSUPPORTED" "/proc/meminfo unavailable"
fi

# 3. Storage Capacity / Filesystem / Available Disk Space
section "STORAGE"
if command -v df >/dev/null 2>&1; then
  DF_ROOT="$( (df -hT / 2>/dev/null || df -h /) | tail -n1 )"
  DF_HOME="$( (df -hT "${HOME}" 2>/dev/null || df -h "${HOME}") | tail -n1 )"
  record "storage_root" "AVAILABLE" "${DF_ROOT}"
  record "storage_home" "AVAILABLE" "${DF_HOME}"
  (df -hT / "${HOME}" 2>/dev/null || df -h / "${HOME}") >> "${DETAILS}"
else
  record "storage_root" "UNAVAILABLE" "df missing"
fi

# 4. GPU Devices / Drivers / DRM Render Nodes / VAAPI
section "GPU_DRM_VAAPI"
if command -v lspci >/dev/null 2>&1; then
  GPU_INFO="$(lspci -nnk 2>/dev/null | grep -A3 -E 'VGA|3D|Display' || true)"
  record "gpu_devices" "AVAILABLE" "$(printf '%s' "${GPU_INFO}" | tr '\n' ' ' | cut -c1-200)"
  printf "%s\n" "${GPU_INFO}" >> "${DETAILS}"
else
  record "gpu_devices" "UNAVAILABLE" "lspci not installed"
fi

if [ -d /dev/dri ]; then
  DRM_NODES="$(ls -l /dev/dri/ /dev/dri/by-path/ 2>/dev/null || true)"
  record "drm_render_nodes" "AVAILABLE" "$(ls /dev/dri/renderD* 2>/dev/null | tr '\n' ' ' || echo 'none')"
  printf "%s\n" "${DRM_NODES}" >> "${DETAILS}"
else
  record "drm_render_nodes" "UNAVAILABLE" "/dev/dri missing"
fi

if command -v vainfo >/dev/null 2>&1; then
  VA_OUT="$(vainfo 2>&1 || true)"
  if printf '%s' "${VA_OUT}" | grep -q 'VAProfileH264'; then
    VA_DRV="$(printf '%s' "${VA_OUT}" | grep -m1 'Driver version' || echo 'iHD detected')"
    record "vaapi_capabilities" "AVAILABLE" "${VA_DRV}"
  else
    record "vaapi_capabilities" "UNSUPPORTED" "vainfo ran without H264 encode profile"
  fi
  printf "%s\n" "${VA_OUT}" | head -n 40 >> "${DETAILS}"
else
  record "vaapi_capabilities" "UNAVAILABLE" "vainfo not installed"
fi

if command -v glxinfo >/dev/null 2>&1; then
  GLX_OUT="$(glxinfo -B 2>&1 || true)"
  record "graphics_drivers_glx" "AVAILABLE" "$(printf '%s' "${GLX_OUT}" | grep -m1 'OpenGL renderer' || echo 'checked')"
  printf "%s\n" "${GLX_OUT}" >> "${DETAILS}"
else
  record "graphics_drivers_glx" "UNAVAILABLE" "glxinfo not installed"
fi

# 5. OBS Studio Version & Process Status (NEVER accesses private profiles/keys)
section "OBS_STUDIO"
if command -v obs >/dev/null 2>&1; then
  OBS_VER="$(obs --version 2>&1 | head -n1 || echo 'unknown')"
  record "obs_version" "AVAILABLE" "${OBS_VER}"
else
  record "obs_version" "UNAVAILABLE" "obs binary not in PATH"
fi
if pgrep -x obs >/dev/null 2>&1; then
  record "obs_process_status" "AVAILABLE" "running (pid=$(pgrep -x obs | tr '\n' ',' | sed 's/,$//'))"
else
  record "obs_process_status" "AVAILABLE" "not_running"
fi

# 6. XFCE Session / Display Server / D-Bus / AppArmor / Secret Service
section "DESKTOP_SECURITY"
record "display_server" "AVAILABLE" "XDG_SESSION_TYPE=${XDG_SESSION_TYPE:-unknown} DISPLAY=${DISPLAY:-unset}"
record "xfce_session" "AVAILABLE" "XDG_CURRENT_DESKTOP=${XDG_CURRENT_DESKTOP:-unknown} DESKTOP_SESSION=${DESKTOP_SESSION:-unknown}"

if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
  record "dbus_session" "AVAILABLE" "DBUS_SESSION_BUS_ADDRESS present"
else
  record "dbus_session" "UNAVAILABLE" "DBUS_SESSION_BUS_ADDRESS unset"
fi

AA_USERNS="$(safe_read /proc/sys/kernel/apparmor_restrict_unprivileged_userns)"
if [ "${AA_USERNS}" = "__UNAVAILABLE__" ]; then
  record "apparmor_userns" "UNSUPPORTED" "kernel sysctl not present"
elif [ "${AA_USERNS}" = "__PERMISSION_DENIED__" ]; then
  record "apparmor_userns" "PERMISSION_DENIED" "cannot read apparmor_restrict_unprivileged_userns"
else
  record "apparmor_userns" "AVAILABLE" "apparmor_restrict_unprivileged_userns=${AA_USERNS}"
fi

if command -v aa-enabled >/dev/null 2>&1; then
  record "apparmor_status" "AVAILABLE" "$(aa-enabled 2>&1 || true)"
elif [ -r /sys/module/apparmor/parameters/enabled ]; then
  record "apparmor_status" "AVAILABLE" "enabled=$(cat /sys/module/apparmor/parameters/enabled)"
else
  record "apparmor_status" "UNSUPPORTED" "apparmor status unreadable"
fi

if command -v busctl >/dev/null 2>&1 && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
  if busctl --user list 2>/dev/null | grep -q 'org.freedesktop.secrets'; then
    record "secret_service" "AVAILABLE" "org.freedesktop.secrets active on session bus"
  else
    record "secret_service" "UNAVAILABLE" "org.freedesktop.secrets not active on session bus"
  fi
elif pgrep -x gnome-keyring-daemon >/dev/null 2>&1; then
  record "secret_service" "AVAILABLE" "gnome-keyring-daemon running"
else
  record "secret_service" "UNAVAILABLE" "unable to confirm Secret Service daemon"
fi

# 7. Audio Stack (Strictly Read-Only: PipeWire, SonoBus, SONOBUS_RX)
section "AUDIO_READONLY"
if command -v pactl >/dev/null 2>&1; then
  PW_INFO="$(pactl info 2>/dev/null | grep -E 'Server Name|Default Sink|Default Sample' || true)"
  record "pipewire_status" "AVAILABLE" "$(printf '%s' "${PW_INFO}" | tr '\n' ' ')"
  if pactl list short sinks 2>/dev/null | grep -q 'SONOBUS_RX'; then
    record "sonobus_rx_sink" "AVAILABLE" "SONOBUS_RX present"
  else
    record "sonobus_rx_sink" "UNAVAILABLE" "SONOBUS_RX not currently listed"
  fi
else
  record "pipewire_status" "UNAVAILABLE" "pactl not installed"
  record "sonobus_rx_sink" "NOT RUN" "pactl unavailable"
fi

if pgrep -fi sonobus >/dev/null 2>&1; then
  record "sonobus_process" "AVAILABLE" "running"
else
  record "sonobus_process" "AVAILABLE" "not_running"
fi

# 8. Network Interface & Negotiated Ethernet Link (NO speedtest!)
section "NETWORK_READONLY"
if [ -d /sys/class/net ]; then
  NIC_SUMMARY=""
  for dev in /sys/class/net/*; do
    name="$(basename "${dev}")"
    [ "${name}" = "lo" ] && continue
    state="$(cat "${dev}/operstate" 2>/dev/null || echo unknown)"
    speed="$(cat "${dev}/speed" 2>/dev/null || echo unknown)"
    duplex="$(cat "${dev}/duplex" 2>/dev/null || echo unknown)"
    NIC_SUMMARY="${NIC_SUMMARY}${name}(state=${state},lan_mbps=${speed},duplex=${duplex}) "
  done
  record "network_interfaces" "AVAILABLE" "${NIC_SUMMARY:-none}"
else
  record "network_interfaces" "UNSUPPORTED" "/sys/class/net unavailable"
fi

# 9. Thermals / AC Power / Battery
section "THERMAL_POWER"
if ls /sys/class/thermal/thermal_zone*/temp >/dev/null 2>&1; then
  TEMPS=""
  for tz in /sys/class/thermal/thermal_zone*; do
    tname="$(cat "${tz}/type" 2>/dev/null || basename "${tz}")"
    tval="$(cat "${tz}/temp" 2>/dev/null || echo na)"
    TEMPS="${TEMPS}${tname}=${tval}mC "
  done
  record "temperature_sensors" "AVAILABLE" "${TEMPS}"
else
  record "temperature_sensors" "UNSUPPORTED" "no readable /sys/class/thermal sensors"
fi

AC_FOUND="none"
BAT_FOUND="none"
if [ -d /sys/class/power_supply ]; then
  for ps in /sys/class/power_supply/*; do
    ptype="$(cat "${ps}/type" 2>/dev/null || echo '')"
    if [ "${ptype}" = "Mains" ]; then
      AC_FOUND="$(basename "${ps}"):online=$(cat "${ps}/online" 2>/dev/null || echo unknown)"
    elif [ "${ptype}" = "Battery" ]; then
      BAT_FOUND="$(basename "${ps}"):capacity=$(cat "${ps}/capacity" 2>/dev/null || echo unknown)%:status=$(cat "${ps}/status" 2>/dev/null || echo unknown)"
    fi
  done
  record "ac_power" "AVAILABLE" "${AC_FOUND}"
  record "battery_status" "AVAILABLE" "${BAT_FOUND}"
else
  record "ac_power" "UNSUPPORTED" "/sys/class/power_supply missing"
  record "battery_status" "UNSUPPORTED" "/sys/class/power_supply missing"
fi

# 10. Required Debian Package Availability (Read-Only dpkg-query)
section "REQUIRED_PACKAGES"
REQ_LIBS=("libgtk-3-0t64|libgtk-3-0" "libnotify4" "libnss3" "libxss1" "libxtst6" "xdg-utils" "libatspi2.0-0t64|libatspi2.0-0" "libuuid1" "libsecret-1-0" "libasound2t64|libasound2")
if command -v dpkg-query >/dev/null 2>&1; then
  MISSING_LIBS=""
  for spec in "${REQ_LIBS[@]}"; do
    found=0
    IFS='|' read -ra alts <<< "${spec}"
    for pkg in "${alts[@]}"; do
      if dpkg-query -W -f='${Status}' "${pkg}" 2>/dev/null | grep -q 'install ok installed'; then
        found=1
        break
      fi
    done
    if [ "${found}" -eq 0 ]; then
      MISSING_LIBS="${MISSING_LIBS}${spec} "
    fi
  done
  if [ -z "${MISSING_LIBS}" ]; then
    record "required_deb_depends" "AVAILABLE" "all required runtime libraries installed"
  else
    record "required_deb_depends" "UNAVAILABLE" "missing: ${MISSING_LIBS}"
  fi
else
  record "required_deb_depends" "NOT RUN" "dpkg-query unavailable (non-Debian host)"
fi

# 11. Local Port Ownership (3000 & 4455)
section "PORT_OWNERSHIP"
if command -v ss >/dev/null 2>&1; then
  P3000="$(ss -tlnp 2>/dev/null | grep -E ':3000\b' || true)"
  P4455="$(ss -tlnp 2>/dev/null | grep -E ':4455\b' || true)"
  record "port_3000_ownership" "AVAILABLE" "${P3000:-FREE}"
  record "port_4455_obs_ws" "AVAILABLE" "${P4455:-NOT_LISTENING}"
else
  record "port_3000_ownership" "UNAVAILABLE" "ss not installed"
  record "port_4455_obs_ws" "UNAVAILABLE" "ss not installed"
fi

# 12. Failed System / User systemd Services
section "SYSTEMD_FAILED"
if command -v systemctl >/dev/null 2>&1; then
  SYS_FAIL="$(systemctl --failed --no-legend --plain 2>/dev/null || echo 'UNAVAILABLE')"
  USR_FAIL="$(systemctl --user --failed --no-legend --plain 2>/dev/null || echo 'UNAVAILABLE')"
  record "failed_system_services" "AVAILABLE" "${SYS_FAIL:-NONE}"
  record "failed_user_services" "AVAILABLE" "${USR_FAIL:-NONE}"
else
  record "failed_system_services" "UNSUPPORTED" "systemctl not installed"
  record "failed_user_services" "UNSUPPORTED" "systemctl not installed"
fi

{
  echo "OBS MASTER V5.0 — BROADCAST-01 Read-Only Preflight Summary"
  echo "Output directory: ${OUT_DIR}"
  echo "Total checks recorded: $(( $(wc -l < "${CHECKS}") - 1 ))"
  echo "---"
  cat "${CHECKS}"
} > "${SUMMARY}"

echo "PREFLIGHT_COMPLETE: ${SUMMARY}"

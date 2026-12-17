#!/usr/bin/env bash
# OBS MASTER V5.0 — Read-Only Physical Telemetry Collector for Phase 09B (Checkpoint 09A.14)
# STRICTLY READ-ONLY:
# - Never requires root/sudo
# - Never modifies system permissions, OBS config, audio, or network settings
# - Never accepts passwords or secrets in CLI arguments or writes secrets to logs
# - Computes CPU and network deltas cleanly (handles COUNTER_RESET without negative values)
set -euo pipefail

INTERVAL_SEC=5
DURATION_SEC=60
OUT_DIR="./broadcast-01-cert-telemetry-$(date -u +%Y%m%dT%H%M%SZ)"
ENGINE_PORT=3000
OBS_STATS_JSON=""

usage() {
  cat <<'USAGE'
Usage: broadcast-01-certification-monitor.sh [options]
  --interval <sec>       Sampling interval in seconds (default: 5, min: 1)
  --duration <sec>       Total run duration in seconds (default: 60)
  --out <dir>            Output directory for CSV/JSONL evidence
  --port <port>          Loopback Graphics Engine port (default: 3000)
  --obs-stats-file <f>   Optional read-only JSON snapshot file exported by authenticated OBS telemetry bridge
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --interval) INTERVAL_SEC="$2"; shift 2 ;;
    --duration) DURATION_SEC="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --port) ENGINE_PORT="$2"; shift 2 ;;
    --obs-stats-file) OBS_STATS_JSON="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "${INTERVAL_SEC}" -lt 1 ] || [ "${DURATION_SEC}" -lt 1 ]; then
  echo "ERROR: --interval and --duration must be >= 1 second." >&2
  exit 2
fi

mkdir -p "${OUT_DIR}"
CSV="${OUT_DIR}/telemetry.csv"
JSONL="${OUT_DIR}/telemetry.jsonl"
META="${OUT_DIR}/session_meta.txt"

cat > "${META}" <<META_EOF
started_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
interval_sec=${INTERVAL_SEC}
duration_sec=${DURATION_SEC}
engine_port=${ENGINE_PORT}
host_arch=$(uname -m)
host_kernel=$(uname -r)
uid=$(id -u)
read_only=true
secrets_logged=false
META_EOF

printf "timestamp_utc,elapsed_sec,cpu_total_pct,obs_cpu_pct,obs_rss_kb,obs_pss_kb,electron_rss_kb,electron_pss_kb,engine_rss_kb,engine_pss_kb,renderer_rss_kb,mem_available_kb,swap_used_kb,cpu_temp_c,gpu_temp_c,ssd_temp_c,fan_rpm,ac_online,battery_pct,net_iface,net_rx_bps,net_tx_bps,net_err,net_drop,engine_status,engine_http_ms,obs_fps,obs_render_ms,obs_render_lag,obs_encode_lag,obs_net_drops,obs_output_state\n" > "${CSV}"
: > "${JSONL}"

# Previous counters for monotonic delta calculations
PREV_CPU_TOTAL=0
PREV_CPU_IDLE=0
PREV_NET_RX=""
PREV_NET_TX=""
PREV_NET_IFACE=""

read_proc_mem() {
  local pattern="$1"
  local rss_sum=0 pss_sum=0 found=0 pss_avail=0
  local pids
  pids="$(pgrep -f "${pattern}" 2>/dev/null || true)"
  for pid in ${pids}; do
    [ "${pid}" = "$$" ] && continue
    if [ -r "/proc/${pid}/status" ]; then
      found=1
      local r
      r="$(awk '/^VmRSS:/ {print $2}' "/proc/${pid}/status" 2>/dev/null || echo 0)"
      rss_sum=$((rss_sum + ${r:-0}))
    fi
    if [ -r "/proc/${pid}/smaps_rollup" ]; then
      local p
      p="$(awk '/^Pss:/ {print $2}' "/proc/${pid}/smaps_rollup" 2>/dev/null || echo '')"
      if [ -n "${p}" ]; then
        pss_avail=1
        pss_sum=$((pss_sum + p))
      fi
    fi
  done
  if [ "${found}" -eq 0 ]; then
    echo "UNAVAILABLE UNAVAILABLE"
  elif [ "${pss_avail}" -eq 1 ]; then
    echo "${rss_sum} ${pss_sum}"
  else
    echo "${rss_sum} UNSUPPORTED"
  fi
}

read_hwmon_temp() {
  local match="$1"
  if ! ls /sys/class/hwmon/hwmon*/name >/dev/null 2>&1; then
    echo "UNSUPPORTED"
    return
  fi
  for h in /sys/class/hwmon/hwmon*; do
    local n
    n="$(cat "${h}/name" 2>/dev/null || echo '')"
    if printf '%s' "${n}" | grep -qiE "${match}"; then
      for tf in "${h}"/temp*_input; do
        if [ -r "${tf}" ]; then
          local mc
          mc="$(cat "${tf}" 2>/dev/null || echo '')"
          if [ -n "${mc}" ]; then
            awk -v v="${mc}" 'BEGIN { printf "%.1f", v / 1000.0 }'
            return
          fi
        fi
      done
    fi
  done
  echo "UNSUPPORTED"
}

read_fan_rpm() {
  for f in /sys/class/hwmon/hwmon*/fan*_input; do
    if [ -r "${f}" ]; then
      cat "${f}" 2>/dev/null && return
    fi
  done
  echo "UNSUPPORTED"
}

START_EPOCH="$(date +%s)"
END_EPOCH=$((START_EPOCH + DURATION_SEC))

while true; do
  NOW_EPOCH="$(date +%s)"
  ELAPSED=$((NOW_EPOCH - START_EPOCH))
  TS_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  # 1. CPU total delta from /proc/stat
  CPU_PCT="UNSUPPORTED"
  if [ -r /proc/stat ]; then
    read -r _ u n s i io irq sirq st _ < /proc/stat
    CUR_IDLE=$((i + io))
    CUR_TOTAL=$((u + n + s + i + io + irq + sirq + st))
    if [ "${PREV_CPU_TOTAL}" -gt 0 ] && [ "${CUR_TOTAL}" -gt "${PREV_CPU_TOTAL}" ]; then
      DT=$((CUR_TOTAL - PREV_CPU_TOTAL))
      DI=$((CUR_IDLE - PREV_CPU_IDLE))
      CPU_PCT="$(awk -v dt="${DT}" -v di="${DI}" 'BEGIN { printf "%.1f", (100.0 * (dt - di)) / dt }')"
    else
      CPU_PCT="WARMING_UP"
    fi
    PREV_CPU_TOTAL="${CUR_TOTAL}"
    PREV_CPU_IDLE="${CUR_IDLE}"
  fi

  # 2. OBS CPU % (read-only ps snapshot)
  OBS_CPU="UNAVAILABLE"
  if pgrep -x obs >/dev/null 2>&1; then
    OBS_CPU="$(ps -p "$(pgrep -x obs | head -n1)" -o %cpu= 2>/dev/null | tr -d ' ' || echo UNAVAILABLE)"
  fi

  read -r OBS_RSS OBS_PSS <<< "$(read_proc_mem '(^|/)obs($| )')"
  read -r ELEC_RSS ELEC_PSS <<< "$(read_proc_mem 'obs-master')"
  read -r ENG_RSS ENG_PSS <<< "$(read_proc_mem 'graphicsEngine\.js')"
  read -r REND_RSS _ <<< "$(read_proc_mem 'type=renderer')"

  # 3. Memory & Swap (/proc/meminfo)
  MEM_AVAIL="UNSUPPORTED"
  SWAP_USED="UNSUPPORTED"
  if [ -r /proc/meminfo ]; then
    MEM_AVAIL="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
    SWAP_T="$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)"
    SWAP_F="$(awk '/^SwapFree:/ {print $2}' /proc/meminfo)"
    SWAP_USED=$((SWAP_T - SWAP_F))
  fi

  # 4. Temperatures & Fan
  CPU_TEMP="$(read_hwmon_temp 'coretemp|k10temp|acpitz|x86_pkg_temp')"
  GPU_TEMP="$(read_hwmon_temp 'i915|nouveau|nvidia|amdgpu')"
  SSD_TEMP="$(read_hwmon_temp 'nvme|drivetemp')"
  FAN_RPM="$(read_fan_rpm)"

  # 5. AC & Battery
  AC_ONLINE="UNSUPPORTED"
  BAT_PCT="UNSUPPORTED"
  if [ -d /sys/class/power_supply ]; then
    for psdir in /sys/class/power_supply/*; do
      pt="$(cat "${psdir}/type" 2>/dev/null || echo '')"
      [ "${pt}" = "Mains" ] && AC_ONLINE="$(cat "${psdir}/online" 2>/dev/null || echo UNSUPPORTED)"
      [ "${pt}" = "Battery" ] && BAT_PCT="$(cat "${psdir}/capacity" 2>/dev/null || echo UNSUPPORTED)"
    done
  fi

  # 6. Active Physical Network Interface Delta (/proc/net/dev — counter-reset safe)
  NET_IFACE="UNAVAILABLE"
  NET_RX_BPS="UNAVAILABLE"
  NET_TX_BPS="UNAVAILABLE"
  NET_ERR="UNAVAILABLE"
  NET_DROP="UNAVAILABLE"
  if [ -r /proc/net/dev ]; then
    CAND_IFACE="$(awk -F: 'NR>2 {gsub(/^ +| +$/, "", $1); if ($1 ~ /^(enx|enp|eno|ens|eth|wl)/) { print $1; exit }}' /proc/net/dev || true)"
    if [ -n "${CAND_IFACE}" ]; then
      NET_IFACE="${CAND_IFACE}"
      read -r RXB _ RXE RXD _ _ _ _ TXB _ TXE TXD _ < <(awk -v dev="${CAND_IFACE}:" '$1==dev { $1=""; print $0 }' /proc/net/dev)
      NET_ERR=$(( ${RXE:-0} + ${TXE:-0} ))
      NET_DROP=$(( ${RXD:-0} + ${TXD:-0} ))
      if [ "${PREV_NET_IFACE}" = "${CAND_IFACE}" ] && [ -n "${PREV_NET_RX}" ]; then
        if [ "${RXB}" -lt "${PREV_NET_RX}" ] || [ "${TXB}" -lt "${PREV_NET_TX}" ]; then
          NET_RX_BPS="COUNTER_RESET"
          NET_TX_BPS="COUNTER_RESET"
        else
          NET_RX_BPS=$(( (RXB - PREV_NET_RX) / INTERVAL_SEC ))
          NET_TX_BPS=$(( (TXB - PREV_NET_TX) / INTERVAL_SEC ))
        fi
      else
        NET_RX_BPS="WARMING_UP"
        NET_TX_BPS="WARMING_UP"
      fi
      PREV_NET_IFACE="${CAND_IFACE}"
      PREV_NET_RX="${RXB}"
      PREV_NET_TX="${TXB}"
    fi
  fi

  # 7. Graphics Engine Loopback Health & Latency
  ENG_STATUS="UNAVAILABLE"
  ENG_HTTP_MS="UNAVAILABLE"
  if command -v curl >/dev/null 2>&1; then
    T_OUT="$(curl -sS --max-time 2 -w ' %{http_code} %{time_total}' "http://127.0.0.1:${ENGINE_PORT}/api/station/health" 2>/dev/null || echo 'FAIL 000 0')"
    HTTP_CODE="$(printf '%s' "${T_OUT}" | awk '{print $(NF-1)}')"
    HTTP_SEC="$(printf '%s' "${T_OUT}" | awk '{print $NF}')"
    if [ "${HTTP_CODE}" = "200" ]; then
      ENG_STATUS="READY"
      ENG_HTTP_MS="$(awk -v s="${HTTP_SEC}" 'BEGIN { printf "%.2f", s * 1000.0 }')"
    else
      ENG_STATUS="HTTP_${HTTP_CODE}"
    fi
  fi

  # 8. Optional Authenticated OBS Stats File (Never passes credentials on CLI; never invents metrics)
  OBS_FPS="NOT_RUN"
  OBS_RENDER_MS="NOT_RUN"
  OBS_RENDER_LAG="NOT_RUN"
  OBS_ENCODE_LAG="NOT_RUN"
  OBS_NET_DROPS="NOT_RUN"
  OBS_OUTPUT_STATE="NOT_RUN"
  if [ -n "${OBS_STATS_JSON}" ] && [ -r "${OBS_STATS_JSON}" ] && command -v python3 >/dev/null 2>&1; then
    read -r OBS_FPS OBS_RENDER_MS OBS_RENDER_LAG OBS_ENCODE_LAG OBS_NET_DROPS OBS_OUTPUT_STATE < <(
      python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print(
        d.get("activeFps", "UNKNOWN"),
        d.get("averageFrameRenderTime", "UNKNOWN"),
        d.get("renderSkippedFrames", "UNKNOWN"),
        d.get("outputSkippedFrames", "UNKNOWN"),
        d.get("networkDroppedFrames", "UNKNOWN"),
        d.get("outputState", "UNKNOWN"),
    )
except Exception:
    print("ERROR ERROR ERROR ERROR ERROR ERROR")
' "${OBS_STATS_JSON}"
    )
  fi

  printf "%s,%d,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s\n" \
    "${TS_UTC}" "${ELAPSED}" "${CPU_PCT}" "${OBS_CPU}" "${OBS_RSS}" "${OBS_PSS}" "${ELEC_RSS}" "${ELEC_PSS}" "${ENG_RSS}" "${ENG_PSS}" "${REND_RSS}" \
    "${MEM_AVAIL}" "${SWAP_USED}" "${CPU_TEMP}" "${GPU_TEMP}" "${SSD_TEMP}" "${FAN_RPM}" "${AC_ONLINE}" "${BAT_PCT}" \
    "${NET_IFACE}" "${NET_RX_BPS}" "${NET_TX_BPS}" "${NET_ERR}" "${NET_DROP}" "${ENG_STATUS}" "${ENG_HTTP_MS}" \
    "${OBS_FPS}" "${OBS_RENDER_MS}" "${OBS_RENDER_LAG}" "${OBS_ENCODE_LAG}" "${OBS_NET_DROPS}" "${OBS_OUTPUT_STATE}" >> "${CSV}"

  printf '{"ts":"%s","elapsedSec":%d,"cpuTotalPct":"%s","memAvailableKb":"%s","cpuTempC":"%s","gpuTempC":"%s","netIface":"%s","netRxBps":"%s","netTxBps":"%s","engineStatus":"%s","engineHttpMs":"%s","obsFps":"%s"}\n' \
    "${TS_UTC}" "${ELAPSED}" "${CPU_PCT}" "${MEM_AVAIL}" "${CPU_TEMP}" "${GPU_TEMP}" "${NET_IFACE}" "${NET_RX_BPS}" "${NET_TX_BPS}" "${ENG_STATUS}" "${ENG_HTTP_MS}" "${OBS_FPS}" >> "${JSONL}"

  if [ "$(date +%s)" -ge "${END_EPOCH}" ]; then
    break
  fi
  sleep "${INTERVAL_SEC}"
done

echo "MONITOR_COMPLETE: ${CSV}"

#!/bin/bash
set -eu
a="$(realpath "$1")"
q="$(realpath "$(dirname "$0")")"
electron="$q/../../../desktop-app/node_modules/electron/dist/electron"
export STDQ_DATA_DIR="$(mktemp -d)" STDQ_STATIC_DIR="$a/resources/app.asar/dist" OBS_MASTER_ENGINE_PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
ELECTRON_RUN_AS_NODE=1 "$a/obs-master" "$a/resources/app.asar/compiled/desktop-app/graphicsEngine.js" >"$STDQ_DATA_DIR/engine.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true; rm -rf -- "$STDQ_DATA_DIR"' EXIT
sleep 1;kill -0 "$pid"
case "$2" in verify15|renders13) ;; *) exit 1 ;; esac
timeout 100 "$electron" --ozone-platform=headless --disable-gpu --user-data-dir="$STDQ_DATA_DIR/profile" "$q/$2.cjs"

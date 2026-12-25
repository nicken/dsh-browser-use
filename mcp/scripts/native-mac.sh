#!/bin/sh
# Run in this macOS login session only. No LaunchAgent installation.
set -eu
cd "$(dirname "$0")/.."
label=cn.nicken.browser-pods.native
url=http://127.0.0.1:8787/healthz
log="$PWD/data/native/server.log"

case "${1:-}" in
  start)
    if launchctl list "$label" >/dev/null 2>&1; then
      echo "原生任务已注册，请检查 $url 或 $log" >&2
      exit 1
    fi
    if lsof -nP -iTCP:8787 -sTCP:LISTEN >/dev/null 2>&1; then
      echo '8787 端口已在使用。可用 LISTEN_PORT=8788 npm run start:native 启动另一个实例。' >&2
      exit 1
    fi
    mkdir -p "$PWD/data/native"
    launchctl submit -l "$label" -o "$log" -e "$log" -- "$(command -v node)" --optimize-for-size "$PWD/src/server.mjs" --native
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      if curl -fs --noproxy '*' --max-time 1 "$url" | grep -q '"runtime": "native"'; then
        echo 'MCP http://127.0.0.1:8787/mcp'
        exit 0
      fi
      sleep 0.5
    done
    launchctl remove "$label" 2>/dev/null || true
    echo "启动失败，请查看 $log" >&2
    exit 1
    ;;
  stop)
    launchctl remove "$label"
    ;;
  *) echo 'usage: sh scripts/native-mac.sh start|stop' >&2; exit 2 ;;
esac

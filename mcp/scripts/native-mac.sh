#!/bin/sh
# One per-user launchd job. No daemon wrapper and no system-wide installation.
set -eu
umask 077
cd -P "$(dirname "$0")/.."
label=cn.nicken.browser-pods.native
domain="gui/$(id -u)"
target="$domain/$label"
agents="$HOME/Library/LaunchAgents"
plist="$agents/$label.plist"
server="$PWD/src/server.mjs"
data="$PWD/data/native"
log="$data/server.log"
url=http://127.0.0.1:8787
cmd=${1:-help}
option=${2:-}

fail() { echo "$*" >&2; exit 1; }
usage() {
  echo 'npm run native -- install | uninstall | start | stop | restart | status | logs [-f] | doctor'
  echo 'install 开启登录自启并启动，uninstall 停止并取消自启。stop 只停止本次运行。'
  echo 'stop / restart 可显式加 --force，中断现有会话。'
}
case "$cmd:$option" in
  help:|-h:|--help:) usage; exit 0 ;;
  start:|stop:|restart:|status:|doctor:|logs:|logs:-f|install:|uninstall:|stop:--force|restart:--force) ;;
  *) usage >&2; exit 2 ;;
esac
[ "$#" -le 2 ] || exit 2
[ "$(uname -s)" = Darwin ] && [ "$(id -u)" != 0 ] || fail '请在 macOS 当前登录用户下运行，不要使用 sudo。'

registered() { job=$(launchctl print "$target" 2>/dev/null); }
job_pid() { printf '%s\n' "$job" | awk '$1=="pid" && $2=="=" {print $3; exit}'; }
owns_job() { printf '%s\n' "$job" | sed 's/^[[:space:]]*//' | grep -Fxq "$server"; }
listener() { lsof -nP -iTCP:8787 -sTCP:LISTEN -t 2>/dev/null; }
plist_value() { plutil -extract "$1" raw "$plist" 2>/dev/null; }
check_plist() {
  [ ! -L "$plist" ] || fail "拒绝操作符号链接 $plist"
  [ ! -e "$plist" ] && return 0
  [ "$(plist_value Label)" = "$label" ] && [ "$(plist_value ProgramArguments.2)" = "$server" ] ||
    fail "已有同名启动项不属于当前目录，请先核对 $plist"
}
check_agent_node() {
  [ -f "$plist" ] || return 0
  agent_node=$(plist_value ProgramArguments.0) || fail '无法读取启动项的 Node 路径，请重新 install。'
  [ -f "$agent_node" ] && [ -x "$agent_node" ] || fail '启动项的 Node 路径已失效，请重新 install。'
}
check_node() {
  node_bin=$(command -v node) || fail '未找到 Node.js，请安装 Node.js 22 或更高版本。'
  "$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
    fail '需要 Node.js 22 或更高版本。'
  [ -r "$server" ] || fail "缺少 $server"
  "$node_bin" -e 'for (const p of ["playwright","zod","@modelcontextprotocol/sdk/server/mcp.js"]) require.resolve(p)' ||
    fail 'MCP 依赖不完整，请在 mcp 目录运行 npm ci。'
}
health() {
  info=$(curl --noproxy '*' -fsS --max-time 2 "$url/healthz" 2>/dev/null) || return 1
  field() { printf '%s' "$info" | plutil -extract "$1" raw - 2>/dev/null; }
  [ "$(field runtime)" = native ] && [ "$(field ok)" = true ] || return 1
  count=$(field pods) && max=$(field max) || return 1
  case "$count" in ''|*[!0-9]*) return 1 ;; esac
}
healthy() {
  registered && owns_job && pid=$(job_pid) && [ -n "$pid" ] &&
    [ "$(listener)" = "$pid" ] && health
}
status() {
  auto=未安装
  if [ -f "$plist" ]; then
    check_plist
    auto=已安装
    if launchctl print-disabled "$domain" | grep -F "\"$label\"" | grep -q disabled; then auto=已禁用; fi
  fi
  echo "登录自启 $auto  |  日志 $log"
  if healthy; then
    echo "运行正常  PID $pid  |  浏览器 $count/$max  |  MCP $url/mcp"
  elif registered; then
    owns_job || fail '同名任务不属于当前目录。'
    echo "任务已注册但服务未就绪，请检查端口和日志。" >&2; return 1
  elif listener >/dev/null; then
    echo '8787 正由其他进程监听，当前任务未运行。' >&2; return 1
  else
    echo '服务已停止。'; return 3
  fi
}

stop_job() {
  registered || return 0
  owns_job || fail '同名任务不属于当前目录，已保留。'
  old_pid=$(job_pid)
  if [ "$option" != --force ] && { [ -n "$old_pid" ] || listener >/dev/null; }; then
    healthy || fail '无法确认会话状态，请先检查 doctor 和 logs。'
    [ "$count" = 0 ] || fail "仍有 $count 个会话，请先在 $url/ 结束任务。"
  fi
  launchctl bootout "$target" || fail '卸载后台任务失败。'
  # bootout can return before Node has released the port.
  for i in $(seq 1 100); do
    if ! registered && { [ -z "$old_pid" ] || ! kill -0 "$old_pid" 2>/dev/null; }; then return 0; fi
    sleep 0.2
  done
  fail '等待旧任务退出超时，未启动第二个实例。'
}

prepare() {
  check_node
  check_plist
  # install replaces stale paths. A restart must validate them before bootout.
  if [ "$cmd" != install ]; then check_agent_node; fi
  mkdir -p "$data"
  [ ! -L "$log" ] || fail "日志不能是符号链接 $log"
  touch "$log"
  chmod 600 "$log"
}
start_job() {
  if registered; then status; return; fi
  if listener >/dev/null; then fail '8787 端口已被占用，未启动或终止其他进程。'; fi
  if [ -f "$plist" ]; then
    launchctl bootstrap "$domain" "$plist" || fail '加载失败，请检查启动项、登录项授权与日志。'
  else
    launchctl submit -l "$label" -o "$log" -e "$log" -- "$node_bin" --optimize-for-size "$server" --native
  fi
  for i in $(seq 1 40); do
    if healthy; then status; return; fi
    sleep 0.25
  done
  if registered && owns_job; then launchctl bootout "$target" || true; fi
  fail "服务未就绪，请查看 $log"
}

install_agent() {
  prepare
  mkdir -p "$agents"
  tmp=$(mktemp "$agents/.$label.XXXXXXXX")
  trap 'unlink "$tmp" 2>/dev/null || true' EXIT
  # JSON + plutil escapes spaces, ampersands and Unicode without a shell at login.
  "$node_bin" -e '
    const [Label, node, script, log] = process.argv.slice(1);
    console.log(JSON.stringify({
      Label, ProgramArguments: [node, "--optimize-for-size", script, "--native"],
      WorkingDirectory: process.cwd(), RunAtLoad: true, KeepAlive: true,
      ThrottleInterval: 10, ExitTimeOut: 30, Umask: 63,
      StandardOutPath: log, StandardErrorPath: log
    }))' "$label" "$node_bin" "$server" "$log" | plutil -convert xml1 -o "$tmp" -
  plutil -lint -s "$tmp"
  chmod 600 "$tmp"
  if cmp -s "$tmp" "$plist" && healthy && printf '%s\n' "$job" | grep -Fq "path = $plist"; then
    launchctl enable "$target"
    status
    return
  fi
  if ! registered && listener >/dev/null; then fail '8787 已被占用，未修改登录启动项。'; fi
  stop_job
  launchctl enable "$target"
  mv -f "$tmp" "$plist"
  start_job
}

doctor() {
  check_node
  echo "Node $("$node_bin" -v)  $node_bin  |  MCP 依赖正常"
  check_plist
  if [ -f "$plist" ]; then
    plutil -lint "$plist"
    check_agent_node
    echo "登录启动使用 $agent_node"
  fi
  chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if [ -x "$chrome" ]; then echo "Chrome $chrome"; else echo "未找到 $chrome" >&2; fi
  echo '磁盘空间与原生数据占用'
  df -h "$PWD" | tail -1
  if [ -d "$data" ]; then du -sh "$data"; fi
  echo '服务与调试端口（空闲时调试端口通常无监听）'
  lsof -nP -iTCP:8787 -iTCP:9223-9225 -sTCP:LISTEN || true
  status
  [ -x "$chrome" ] || exit 1
  if [ "$count" = 0 ] && lsof -nP -iTCP:9223-9225 -sTCP:LISTEN -t >/dev/null; then
    fail '当前会话为零，但调试端口被占用。请核对占用进程后再启动浏览器。'
  fi
}

case "$cmd" in
  install) install_agent ;;
  uninstall)
    check_plist
    stop_job
    if [ -f "$plist" ]; then unlink "$plist"; fi
    echo '已停止并取消登录自启，保留浏览器数据和日志。' ;;
  start) prepare; start_job ;;
  stop) stop_job; echo '后台任务已停止，登录自启设置不变。' ;;
  restart) prepare; stop_job; start_job ;;
  status) status ;;
  logs)
    [ -f "$log" ] || fail "还没有日志 $log"
    if [ "$option" = -f ]; then exec tail -n 60 -F "$log"; fi
    tail -n 60 "$log" ;;
  doctor) doctor ;;
esac

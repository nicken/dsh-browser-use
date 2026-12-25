# browser-pods 本地运维手册（macOS）

在仓库的 `mcp/` 目录执行下列命令，使用当前 macOS 图形登录用户，无需 sudo。安装后由系统的 launchd 直接运行 Node。关闭终端或退出 Agent 不影响服务，注销时服务结束，下次登录后自动启动。重启 Mac 后需先登录，登录前不会运行。

[管理看板](http://127.0.0.1:8787/) · [健康检查](http://127.0.0.1:8787/healthz) · [运行配置](http://127.0.0.1:8787/api/config) · [实时接管操作](../README.md#实时观看与人工接管)

MCP 客户端地址为 `http://127.0.0.1:8787/mcp`，使用 Streamable HTTP。浏览器打开该地址时发出 GET，可能返回 405。用健康检查判断服务可用性。

## 在本机 Codex 中使用

登录自启只管理服务进程。要让 Codex 发现工具，在运行服务的 Mac 上执行一次注册命令。已有同地址配置时复用原名称。

```sh
codex mcp add browser_pods --url http://127.0.0.1:8787/mcp
codex mcp get browser_pods
```

在新会话中要求「只用 browser_pods 调用 browser_list，报告会话数量，不打开浏览器」。这一步能验证客户端实际连通。内部系统验证可在项目的 `AGENTS.md` 中约定优先使用 `browser_pods`，工具不可用时报告原因，禁止自动改用用户的桌面或日常浏览器。无需为此关闭其他 MCP。

详见 [Codex MCP 配置](https://developers.openai.com/codex/mcp/)。`codex mcp remove browser_pods` 只移除客户端配置，本地服务仍按原设置运行。

## 日常操作

| 目的 | 命令 | 可观察结果 |
|---|---|---|
| 检查运行状态 | `npm run native -- status` | 自启安装状态、日志位置、服务 PID、浏览器数量和上限 |
| 排查问题 | `npm run native -- doctor` | 检查 Node、项目依赖、Chrome、启动项、磁盘、监听端口和健康响应 |
| 查看日志 | `npm run native -- logs` | 最近 60 行，日志时间使用 UTC |
| 持续看日志 | `npm run native -- logs -f` | 按 Ctrl+C 停止查看，服务继续运行 |
| 启动 | `npm run native -- start` | 已启动时复用现有进程。未安装自启时只运行到本次注销 |
| 暂时停止 | `npm run native -- stop` | 释放 8787，保留已安装的登录自启设置 |
| 应用代码更新 | `npm run native -- restart` | 等旧进程退出，再启动并核对端口和健康状态 |
| 启用登录自启 | `npm run native -- install` | 安装当前用户的 LaunchAgent 并立即启动。配置一致且运行正常时不重启 |
| 取消登录自启 | `npm run native -- uninstall` | 停止服务并移除当前项目的启动项，保留站点登录、归档和日志 |

`npm run native:up` 和 `npm run native:down` 仍然可用。没有 npm 时，可在同一目录直接执行 `sh scripts/native-mac.sh status` 或 `sh scripts/native-mac.sh logs`。状态命令退出码 0 表示运行正常，3 表示已停，1 表示检查异常。

**先结束浏览器任务，再停服。** 当看板仍有会话时，停止、重启和卸载默认拒绝执行。请让调用方执行 `browser_close` 或在看板核对归属后关闭。只有确认可以中断所有任务时才用 `npm run native -- stop --force` 或 `npm run native -- restart --force`。不要用结束 Node 进程代替停服，launchd 会尝试重新拉起。

## 初次安装和升级

准备 Node.js 22 或更高版本、标准安装路径下的 Google Chrome。首次安装时，从仓库根目录运行以下命令。

```sh
cd mcp
npm ci --no-audit --no-fund
npm run native -- install
npm run native -- doctor
```

日常更新前先看 `git status -sb` 和服务状态。空闲后停服，更新到已确认的代码版本。依赖锁文件有变更时再执行 `npm ci`，然后运行 `npm run native -- start`。如果启动项中的 Node 路径失效，`restart` 会保留现有进程。请在当前 Node 可用时重新 `install`。迁移仓库目录前先在旧目录 `uninstall`，搬迁后从新目录 `install`。启动项引用当前工作目录下的源码，切换分支或修改源码后，服务下次启动将加载该目录的新版本。

升级后，先执行 `npm run native -- doctor`，再在三个槽位均空闲时执行 `npm run smoke`。默认会使用本地演示内容打开三个浏览器，读取快照、截图并关闭。最后 `status` 应恢复到 `0/3`。仅核对健康时无需启动浏览器。原生回归命令为 `npm run test:native`。

## 登录自启与故障处理

- 启动项在 `~/Library/LaunchAgents/cn.nicken.browser-pods.native.plist`，由安装脚本生成，记录 Node、源码、工作目录与日志的绝对路径。无需配置另一份定时任务。检查加载情况可执行下列命令，避免对外分享完整环境信息。

```sh
plutil -lint "$HOME/Library/LaunchAgents/cn.nicken.browser-pods.native.plist"
launchctl print "gui/$(id -u)/cn.nicken.browser-pods.native" | grep -E 'path =|state =|pid =|properties =|last exit'
curl --noproxy '*' -fsS http://127.0.0.1:8787/healthz
```

| 现象 | 处理 |
|---|---|
| 登录后没启动 | 确认当前用户、启动项路径和 macOS 系统设置中的登录项与后台运行权限。先跑 `doctor` 和 `logs`，路径正确后重新 `install` |
| 端口冲突 | 在 `doctor` 输出中检查 8787 和 9223–9225 的进程归属。Docker、前台实例与原生后台服务默认共用端口，先停用确认不需要的实例 |
| 服务健康但无法打开浏览器 | 检查 Chrome、调试端口、可用磁盘和会话数。若当前用户的沙箱禁止访问本机端口，可在 macOS 终端复查 |
| 进程退出后反复启动 | 看日志中的第一条错误，检查 Node 路径和依赖。KeepAlive 会尝试恢复并限制短时间重复启动。修好后重启 |
| 需要回到原临时模式 | 空闲时 `uninstall`，再 `start`。要恢复自启用 `install` |

## 数据与资源

默认只监听本机回环地址。服务空闲时只有 Node 常驻，浏览器按需启动，最多三个会话，空闲 15 分钟回收。人工接管有效期间和操作执行中不回收。默认不开录像和 Trace。需要临时调参数时先停后台，在前台运行 `PODS_MAX=1 POD_IDLE_TTL_MIN=5 npm run start:native`，结束后按 Ctrl+C 并重新启动后台服务。终端临时环境变量不会自动写进登录启动项。

| 相对路径 | 维护要点 |
|---|---|
| `data/native/server.log` | 标准输出和错误共用日志。没有额外日志轮转进程，日志较大时先停服，再手动归档并启动 |
| `data/native/sites/`、`profiles/` | 含登录信息，不要提交或分享。服务重启会丢弃仅在内存中保存的临时 Cookie |
| `data/native/pods/` | 会话工作目录，正常关闭后清理。不要手动删除运行中的目录 |
| `data/native/artifacts/` | 下载和会话归档，默认保留最近 50 个会话。优先从看板按会话管理 |

原生 Chrome 使用独立配置目录，仍以本机用户权限运行。仅供可信本机客户端使用，避免将端口直接暴露给局域网。

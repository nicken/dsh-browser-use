# browser-pods

> 本目录是 [`dsh-browser-use`](../README.md) 仓库的一部分（通过 git subtree 合入，保留完整历史），
> 也可以单独取用：把 `mcp/` 当作独立项目部署即可。英文摘要见 [`README.en.md`](README.en.md)。

给 agent 用的**浏览器沙箱**。一个 MCP 端点负责全部事情：开浏览器、操作页面、关掉并归档录像。
每个会话独占一个虚拟显示器 + 一个 Chromium，跑在容器里——窗口不会弹到你的屏幕上，也不会抢鼠标。

- **隔离**：每会话独立 `Xvfb` / profile / 进程 / 端口
- **可看**：每个会话一个 noVNC 实时画面（可接管），外加一个总看板
- **可复盘**：会话关闭后归档 `video.webm`（整场录像）+ `trace.zip`（Playwright trace）
- **可并发**：槽位制，多 agent 各开各的，默认 6 个；容器还能横向多开
- **零感知**：agent 只面对一个 `session_id`，端口和进程都藏在下面

---

> 第一次上手：先看下面的架构与快速开始；配置项见第八节，排障见第十节。

## 一、架构

```
 agent A ─┐
 agent B ─┼── MCP over HTTP ──► ┌──────────────────────────────────────────────┐
 agent C ─┘   :8787/mcp         │ browser-pods 容器（host 网络，cgroup 限资源）│
                                │  pod-1  Xvfb :102 + Chromium + VNC :6082     │
                                │  pod-2  Xvfb :103 + Chromium + VNC :6083     │
                                │  pod-3  Xvfb :104 + Chromium + VNC :6084     │
                                │  控制面 :8787（看板 / REST / MCP）           │
                                └──────────────────────────────────────────────┘
 你 ── 浏览器 ──► http://127.0.0.1:8787/        看板（缩略图 + 操作日志 + 回放）
             └─► http://127.0.0.1:6082/vnc.html 某个会话的实时画面（可接管）
```

三层隔离：

| 隔离面 | 做法 | 效果 |
|---|---|---|
| 窗口 / 输入 | 每会话独立 `Xvfb` | 物理上不可能抢你的焦点和鼠标 |
| 登录态 / 文件 | 每会话独立 `user-data-dir` | 不碰你日常浏览器的 Cookie、书签 |
| CPU / 内存 / 进程 | 容器 `cpus` / `mem_limit` / `pids_limit` | 它炸了也拖不垮你的会话 |

---

## 二、快速开始

### 前置依赖

| 需要 | 版本/说明 |
|---|---|
| Linux 宿主机（或 Docker Desktop 的 Linux VM） | 推荐原生 Linux；macOS/Windows 走 Docker Desktop 也可以，但更慢 |
| Docker Engine + Compose v2 | 24+；镜像基于 Debian，自带 Xvfb/x11vnc/noVNC/Chromium/Node，宿主机**不需要**预装浏览器 |
| 资源 | 镜像约 1.8 GB；每个并发 pod 约 300–600 MB 内存（`PODS_MAX=6` 时建议 ≥ 6 GB 可用） |
| 端口（默认仅回环） | `8787` 控制面/MCP、`5902+` VNC、`6082+` noVNC、`9223+` CDP |
| 可选 | `MCP_TOKEN`（远程访问时必须）、`data/` 卷（保留 profile）、`--build-arg APT_MIRROR/NPM_REGISTRY`（网络受限时） |

```bash
cd mcp                           # 在本仓库根目录执行；独立使用时进入项目目录
docker compose up -d --build     # 首次构建 5~10 分钟
curl -s http://127.0.0.1:8787/healthz
open http://127.0.0.1:8787/      # 看板
```

> 镜像自包含：基础层 `node:22-bookworm-slim`，apt 安装 Xvfb/noVNC 等运行库，
> Chromium 由 Playwright 按 `package.json` 里的版本下载，不需要宿主机预装浏览器。
> 网络受限时可加构建参数：`docker compose build --build-arg APT_MIRROR=<host> --build-arg NPM_REGISTRY=<url>`。

冒烟（会真的并发开 3 个浏览器，跑完自动关）：

```bash
node scripts/smoke.mjs
node scripts/interact-test.mjs   # 点击 / 输入 / eval / 快照
```

---

## 三、怎么看页面、怎么看测试情况

### 1）看板（日常用这个）

`http://127.0.0.1:8787/`

![看板](docs/dashboard.png)

每个会话一张卡：谁在用、当前 URL/标题、每 4 秒刷新的缩略图、最近 6 条操作日志、操作/截图次数，
以及「打开实时画面 / 刷新截图 / 关闭会话」。

### 2）noVNC 实时画面（要看真实交互时）

每个会话的 `live_view_url`，形如 `http://127.0.0.1:6082/vnc.html?autoconnect=1&resize=remote`。
这是该会话**独占的虚拟桌面**（默认 1440×900），不是你的真实桌面；能看到滚动、点击、输入，也能直接接管。

![实时画面](docs/live-view.png)

### 3）agent 自己的观察（写进测试报告用这些）

| 工具 | 返回 | 用途 |
|---|---|---|
| `browser_snapshot` | 无障碍树 YAML | 定位元素、断言结构（比截图省 token） |
| `browser_text` | 纯文本 | 核对文案、报错、列表内容 |
| `browser_screenshot` | PNG | 视觉回归、给人看效果 |
| `browser_console` | console + 未捕获异常 | 排查前端报错 |
| `browser_network` | 失败请求 + 4xx/5xx | 验证接口是否正常 |
| `browser_view` | 实时画面链接 | 让 agent 把链接回给你 |

### 4）事后复盘

会话关闭后，看板底部「回放与复盘」直接播录像、下载 trace：

![回放与复盘](docs/replay.png)

---

## 四、接入 MCP

### DSH

配置就是 profile 里的一条普通 MCP 条目，和 context7 一模一样，**可以在 toolbox 的 MCP 面板里编辑/停用**：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- insert:
    - id: mcp-browser
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: browser
        transport: streamable-http
        url: http://127.0.0.1:8787/mcp
        failOnStartupError: false
        toolCallTimeoutMs: 120000
```

保存后会自动重载并重新同步工具列表；工具以 `mcp__browser__*` 出现，共 16 个。

### 其他客户端

```bash
# Claude Code
claude mcp add --transport http browser-pods http://127.0.0.1:8787/mcp
# Cursor 等：Transport = HTTP，URL = 上面的地址
```

### 工具清单（16 个）

| 类别 | 工具 |
|---|---|
| 生命周期 | `browser_open`、`browser_close`、`browser_list` |
| 观测 | `browser_view`、`browser_artifacts` |
| 驱动 | `browser_navigate`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_press`、`browser_eval`、`browser_wait`、`browser_text`、`browser_screenshot`、`browser_console`、`browser_network` |

典型流程：

```
browser_open({ label: "订单页回归", owner: "qa-agent" })      # → session_id / 实时画面 / CDP
browser_open({ ignore_cert_errors: true, label: "内网自签站点" })  # 显式跳过 TLS 校验（默认仍校验）
browser_navigate({ session_id, url: "https://example.com/orders" })
browser_snapshot({ session_id })                              # 看结构
browser_click({ session_id, role: "button", name: "筛选" })
browser_type({ session_id, selector: "#kw", text_value: "A1001" })
browser_wait({ session_id, selector: ".order-row" })
browser_screenshot({ session_id, full_page: true })           # 留证
browser_network({ session_id })                               # 确认没有 4xx/5xx
browser_close({ session_id })                                 # 归档录像 + trace
```

---

## 五、生命周期

| 语义 | 行为 |
|---|---|
| 打开 | `browser_open` 起 Xvfb + Chromium + VNC + 录像，就绪后返回（通常 1~2 秒，视机器而定） |
| 关闭 | `browser_close` 停进程并归档 `video.webm` / `trace.zip` / `meta.json` |
| 空闲回收 | 默认 60 分钟（`POD_IDLE_TTL_MIN`），按最后一次操作算，**正在操作的不回收**；0 = 关闭 |
| 过期时间 | `browser_list` 里每个会话带 `expires_at` |
| 外部浏览器 | `browser_open({ cdp_url })` 只连接不新建；`browser_close` 只断开，不杀对方进程 |
| 打开失败 | 立刻清理半成品，不留孤儿 |
| 运维兜底 | `scripts/browserctl.mjs list / stop / gc`（agent 流程不需要它） |

---

## 六、并发与横向扩

| 维度 | 行为 |
|---|---|
| 会话上限 | `PODS_MAX`（默认 6） |
| 跨会话 | 完全并行：各自显示器、Chromium 进程、profile、端口 |
| 会话内 | 工具调用串行（互斥队列），多个 agent 抢同一 session 不会踩页面 |
| profile 复用 | `browser_open({ profile: "shop" })` 复用登录态；同一 profile 同时只允许一个会话 |
| 端口 | 第 n 个槽位：display `101+n`、VNC `5901+n`、noVNC `6081+n`、CDP `9222+n`（n 从 1 开始） |

一台机器不够就多开实例（各实例端口段自动错开）：

```bash
./scripts/scale.sh start 3     # 起 3 个实例
./scripts/scale.sh status
./scripts/scale.sh stop 3
```

| 实例 i | 控制面 | 显示器 | noVNC | CDP | 数据 |
|---|---|---|---|---|---|
| 1 | 8787 | `:121…` | 6101… | 9242… | `data/instance-1` |
| 2 | 8788 | `:141…` | 6121… | 9262… | `data/instance-2` |

> 多实例与 `docker compose` 单实例抢 8787，脚本会检测并提示先在 `mcp/` 下执行 `docker compose down`。

---

## 七、录像与复盘

会话关闭后归档到 `data/artifacts/<session-id>/`：

| 文件 | 内容 |
|---|---|
| `video.webm` | 整场录像，浏览器里直接播、可拖动 |
| `trace.zip` | Playwright trace：动作 + DOM 快照 + 网络 + 截图 |
| `meta.json` | URL、owner、时长、关闭原因、操作数、控制台报错、网络异常、事件时间线 |

```bash
npx playwright show-trace ./data/artifacts/<session-id>/trace.zip
# 或把 trace.zip 拖到 https://trace.playwright.dev
```

保留 `ARTIFACTS_KEEP` 份（compose 里是 **20**，代码默认 50），每次关闭归档时按修改时间裁掉最旧的；`RECORD_VIDEO=0` / `RECORD_TRACE=0` 可关。
trace 含页面 DOM 快照，可能有敏感信息。

---

## 八、配置项

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `LISTEN_HOST` / `LISTEN_PORT` | `127.0.0.1` / `8787` | 控制面监听地址 |
| `PUBLIC_HOST` | `127.0.0.1` | 生成 noVNC 链接用的主机名 |
| `PODS_MAX` | `6` | 最大并发会话 |
| `POD_IDLE_TTL_MIN` | `60` | 空闲回收分钟数，0 = 不回收 |
| `MCP_DRIVER_TOOLS` | `1`（compose；代码默认 `0`） | 1 = 含驱动工具（16 个）；0 = 只供应（5 个） |
| `IGNORE_CERT_ERRORS` | `0` | 1 = 新建会话默认跳过 TLS 证书校验（自签/内网站点）；单次会话可用 `browser_open({ ignore_cert_errors })` 覆盖 |
| `VIEWPORT_W` / `VIEWPORT_H` | `1440` / `900` | 虚拟屏幕尺寸 |
| `DISPLAY_BASE` / `VNC_PORT_BASE` / `VIEW_PORT_BASE` / `CDP_PORT_BASE` | `101` / `5901` / `6081` / `9223` | 槽位端口基数 |
| `RECORD_VIDEO` / `RECORD_TRACE` | `1` / `1` | 是否录制 |
| `FREEZE_ANIMATIONS` | `1` | 1 = 页面加载后暂停所有 `iterations: Infinity` 的动画（转圈、流光背景）。无 GPU 容器里这类整屏动画是 CPU 头号大户；一次性入场动画不受影响，`0` 关闭 |
| `ARTIFACTS_KEEP` | `20` | 归档保留份数（compose 设置；代码默认 50） |
| `MCP_TOKEN` | 空 | 设置后 `/mcp`、看板与 `/api` 都需要 `Authorization: Bearer <token>`；`/healthz` 保持公开。明文 token，暴露到本机之外时仍需 TLS 反向代理 |
| `VNC_ENABLED` / `VNC_LISTEN_HOST` | `1` / `127.0.0.1` | 实时画面开关与监听地址 |
| `INSTANCE_NAME` | `instance-1` | 实例名（看板与 healthz 显示） |

---

## 九、资源与安全

- 容器限额：`cpus: 6`、`mem_limit: 12g`、`pids_limit: 1024`、`shm_size: 1gb`；
- **CPU 大头通常是页面自己**：容器里没有 GPU，Chromium 走 SwiftShader 软件光栅化。一个全屏「旋转渐变/流光」的无限动画就能把 GPU 进程打到 300%+，同时让 VNC 编码与 25fps 录像每帧都有变化可推，三份开销叠起来轻松 400%~600%（实测一个 KiAgentS 页面：GPU 进程 309% + x0vncserver/x11vnc ~90% + ffmpeg ~48%）。`FREEZE_ANIMATIONS=1`（默认）会在页面加载后暂停无限循环动画，同一页面 CPU 从 574% 降到 ~100%，画面内容不受影响；
- 还想再省：`RECORD_VIDEO=0` 关录像、`VIEWPORT_W/H` 调小分辨率、compose 里 `cpus:` 限核；
- 排查单会话异常耗 CPU：`docker exec browser-pods ps -eo pid,pcpu,args --sort=-pcpu | head`，再决定是会话该关，还是这个页面本身太重；
- 空载 ~120MB；单个会话 ~300~600MB，6 个会话约 2~3GB；
- 默认只监听 `127.0.0.1`：控制面、noVNC、x0vncserver 全部只在本机可达；
- 要给局域网看：`LISTEN_HOST=0.0.0.0`、`VNC_LISTEN_HOST=0.0.0.0`、`PUBLIC_HOST=<机器 IP>`，并**务必**设 `MCP_TOKEN`（覆盖 `/mcp`、看板与 `/api`）。noVNC 仍然没有密码，且 token 是明文，建议在外层加 TLS 认证代理或只走 SSH 隧道；
- 容器以宿主 uid 运行，`data/` 下的 profile 不会变成 root 所有。
- **TLS 证书默认校验**：自签/内网站点会被拦下。确认信任时用 `browser_open({ ignore_cert_errors: true })` 或服务端 `IGNORE_CERT_ERRORS=1` 显式跳过；跳过只影响该会话的浏览器进程，期间不防中间人，**不要对公网未知站点开启**。证书错误会返回可操作提示，不会静默失败。

---

## 十、排障

| 现象 | 原因 / 处理 |
|---|---|
| `Xvfb` 段错误（`libEGL_nvidia` / `swrast_dri`） | 宿主有 NVIDIA 库时 GLX 会崩，已默认 `-extension GLX`，Chrome 走 SwiftShader |
| `Xvfb` 报 `/tmp/.X11-unix will not be created` | 代码会先 `mkdir -p /tmp/.X11-unix` |
| Playwright 报 `chromium-1234` 不存在 | 版本错配。容器里由 `npx playwright install chromium` 固定；宿主机调试用 `BROWSER_CHANNEL=chrome` |
| `docker build` 时报 DNS / 拉取失败 | 网络或镜像源问题；可加 `--network=host`，或传 `--build-arg APT_MIRROR=<host> --build-arg NPM_REGISTRY=<url>` |
| 工具都列出来但调用失败 | 容器没跑：在 `mcp/` 下执行 `docker compose up -d` |
| 自签/内网 HTTPS 报 `ERR_CERT_AUTHORITY_INVALID` | 默认校验证书。确认信任后 `browser_open({ ignore_cert_errors: true })` 重开一个会话（已开的会话不会变更） |
| toolbox 里改了配置不生效 | 保存会触发重载；仍不行就重启 `dsh web` |
| noVNC 打开黑屏 | 会话已关或 Chromium 挂了（看板状态 `closed` / `error`）；另外 2026-12 之前的镜像用 x11vnc，客户端一连上就死循环、画面永远不出来，现已换成 TigerVNC 的 x0vncserver |
| 看板缩略图不刷新 | 会话未就绪或页面在加载；点「刷新截图」 |

---

## 十一、目录结构与 Git

```
mcp/                        # 本仓库中的目录；单独取用时就是项目根目录
├── Dockerfile              # 自包含构建（node:22-bookworm-slim + Xvfb/noVNC + Chromium）
├── docker-compose.yml      # host 网络 + 资源限额
├── package.json
├── src/
│   ├── server.mjs          # 控制面：看板 / REST / MCP / 审计
│   ├── pods.mjs            # 会话生命周期：Xvfb + Chromium + x0vncserver + noVNC + 录制
│   ├── mcp.mjs             # 16 个 MCP 工具
│   └── dashboard.html      # 看板
├── scripts/
│   ├── smoke.mjs           # 并发冒烟
│   ├── interact-test.mjs   # 交互回归
│   ├── browserctl.mjs      # 运维 CLI：list / show / stop / gc
│   └── scale.sh            # 多实例启停
├── docs/                   # 截图（看板、实时画面、回放）
└── data/                   # 运行时：profile、录像、归档（不入库）
```

`mcp/` 通过 **git subtree** 合入 `dsh-browser-use` 仓库（保留完整历史），`data/`、`node_modules/`、
日志都不入库。在仓库根目录查看：

```bash
git status --short -- mcp
git log --oneline -- mcp
```

维护者同步上游用 `git subtree pull --prefix=mcp <browser-pods 仓库> main`，把本目录改动推回
上游用 `git subtree push --prefix=mcp <browser-pods 仓库> main`（详见仓库根目录的
[`docs/DEVELOPMENT.md`](../docs/DEVELOPMENT.md)）。

---

## 十二、设计取舍与已知限制

**为什么没有把驱动拆成 chrome-devtools-mcp**：它的 `--browserUrl` 在进程启动时固定，而我们的 CDP 端口按槽位递增
（9223/9224…）。要覆盖并发就得配多个实例（`mcp__chrome1/2/3`），工具数翻倍、极易指错浏览器；
做成「当前会话代理」又会让驱动端缓存的 `pageId` 失效。所以驱动内聚在 browser MCP。
需要性能 trace / Lighthouse / 堆快照时，临时用 CLI 连当前会话的 `cdp_url`：

```bash
npx chrome-devtools-mcp@latest --browserUrl http://127.0.0.1:9223 --no-usage-statistics
```

其他限制：

- GPU 不可用：容器能看到 `/dev/nvidia0`、也能挂驱动库，但没有可用的 Vulkan ICD，
  Chrome 的 ANGLE 一律回落 SwiftShader（软件渲染）。对页面验证无影响，重 WebGL 会慢；
- 没有音频；单机部署，不是跨机调度（要多台就多跑实例，各自数据目录）；
- noVNC 无密码认证（默认仅本机可达）。

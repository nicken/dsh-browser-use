# browser-pods

> 本目录是 [`dsh-browser-use`](../README.md) 仓库的一部分（通过 git subtree 合入，保留完整历史），
> 也可以单独取用：把 `mcp/` 当作独立项目部署即可。英文摘要见 [`README.en.md`](README.en.md)。

一个 MCP 端点支持两种运行方式。Mac 上可以直接使用本机 Chrome。需要虚拟桌面、noVNC 接管或默认录像时，可以选择 Docker。

## macOS 原生模式

安装 Node.js 22 或更高版本和 Google Chrome。在仓库根目录执行以下命令。

```bash
cd mcp
npm ci --no-audit --no-fund
npm run native -- install
npm run native -- status
```

- `install` 会立即启动并为当前用户开启登录自启。仅想在本次登录中试用时跳过安装，运行 `npm run native -- start`。
- 统一入口为 `npm run native -- <命令>`。支持 `start`、`stop`、`restart`、`status`、`logs`、`doctor`、`install`、`uninstall`。停止保留自启，卸载取消自启并保留数据。旧命令 `native:up` 和 `native:down` 仍可用。详见 [macOS 本地运维手册](docs/MACOS-OPERATIONS.md)。
- [看板](http://127.0.0.1:8787/) 提供实时画面、人工接管、截图和操作记录。[健康检查](http://127.0.0.1:8787/healthz) 中的 `runtime` 为 `native`。MCP 客户端使用 `http://127.0.0.1:8787/mcp`，默认开放 18 个工具。
- 按需启动浏览器，默认无头，最多 3 个会话，空闲 15 分钟回收。每个会话使用独立配置目录。原生数据放在 `data/native/`，与容器历史分开。
- 原生模式只监听本机，不提供 noVNC。没有容器隔离，适合可信的本地任务。录像和 Trace 默认关闭，保留会话元数据。无头模式支持在网页内接管。可见窗口模式会在本机显示独立 Chrome 窗口。
- 两种运行方式默认共用 8787 和 CDP 端口。切换前请结束当前任务并停止原服务。容器使用 `docker compose stop browser-pods`，前台进程使用 Ctrl+C。

在 `mcp/` 中，以下前台命令可任选一种。设置只对该进程生效。

```bash
npm run start:native
NATIVE_HEADLESS=0 npm run start:native
PODS_MAX=1 POD_IDLE_TTL_MIN=5 npm run start:native
RECORD_TRACE=1 npm run start:native
```

验证可运行 `npm run test:native`。服务启动后执行 `npm run smoke` 需要三个空闲槽位，`node scripts/interact-test.mjs` 只需要一个。

### 实时观看与人工接管

1. 打开 [会话看板](http://127.0.0.1:8787/)，点击运行中会话的「打开实时画面」。没有任务时可用「体验实时接管」创建一个空闲 5 分钟后回收的演示会话。也可打开 `browser_view` 返回的 `live_view_url`。
2. 默认只观看。画面按页面变化推送，最高约 12 帧/秒。多个观看窗口共享同一条 Chrome 采集流，所有观看页关闭或隐藏后停止采集。
3. 点击「人工接管」。等当前工具操作完成、画面出现橙框后，点击目标区域进行输入。支持单击、双击、悬停、滚动、中文输入、粘贴和常用按键。只转发画面内的操作，不采集 Mac 桌面或全局按键。
4. 完成后选择「交还给 Agent」。自动化客户端需要重新观察页面并发起下一步，期间被拒绝的动作不会自动重放。若接管窗口意外退出，暂停状态会保留到明确交还或会话超时。新窗口最多等待 20 秒后可重新接管。

**使用范围** 仅适用于原生服务创建的浏览器页面。接管时本服务会拒绝新的 MCP 页面操作、关闭请求和本仓库 DSH 插件的托管 Pod 操作。直接连接 CDP 的第三方程序不受该机制约束。网页内自行运行的脚本仍会继续。浏览器地址栏、系统弹窗和文件选择器不在画面内。服务面向可信本机应用，避免在多个客户端间共享同一 CDP 连接。

在默认本机服务启动后，可从 `mcp/` 执行 `DSH_LIVE_TEST=1 node --test tests/live-view.test.mjs ../tests/pod.live.test.mjs` 验证接管和插件联调。

### 内部系统验证

原生 MCP 的 Agent 使用已有工具即可完成一次验证。示例中的地址需要替换成测试系统入口。

```js
browser_open({ site_url: "https://qa.example.org", label: "订单回归" })
browser_navigate({ session_id, url: "https://qa.example.org/orders" })
// 返回 handoff 时先把 access.message 和 handoff.live_view_url 发给用户
browser_wait({ session_id, until_resumed: true, ms: 20000 })
// 仅在 resumed 为 true 后重新观察，根据当前页面继续
browser_snapshot({ session_id })
browser_close({ session_id })
```

- **复用登录**　`site_url` 只选配置目录，路径和参数不参与匹配。协议、主机、有效端口相同就复用，且同时只允许一个会话。一个任务使用一个入口站点，允许同一会话跳转到 SSO。这个选择不会限制跨站导航。多账号可改用 `profile`，不要同时传两者。省略两者就使用临时目录。
- **保存范围**　Chrome 使用独立的 `data/native/sites/` 目录，不读取日常浏览器的登录。这里包含敏感站点数据，请勿共享或提交。会话 Cookie、过期令牌和服务端要求重新验证的登录无法保证跨重启保留。可在对应会话退出登录。设置 `KEEP_PROFILES=0` 会在关闭时删除本次使用的持久目录，包括命名目录。
- **临时登录**　原生托管会话传 `site_url` 后，正常关闭时会在服务内存里暂存入口站点适用的非分区会话 Cookie，最多 16 个站点，每站最多 64 条，超出单站上限时整份跳过。首次缓存后一小时到期，反复开关不会延长这段时间。重启 MCP 会丢弃这份缓存。人工尚未交还、匿名会话、命名 `profile`、外部 CDP 和 `KEEP_PROFILES=0` 均不写入这份缓存。用 `restore_session:false` 可清除并跳过该站点的临时缓存，已有持久 Cookie 和 localStorage 仍由 Chrome 管理。验证未登录状态时请用匿名会话。
- **恢复结果**　`browser_open` 的 `session_restore` 可为 `restored`、`empty`、`disabled` 或 `failed`。恢复成功仅表示临时 Cookie 已交给 Chrome。仍要导航到业务页，核对当前账号、角色和权限。登录失效时按接管提示处理。
- **判断原因**　工具根据主文档响应和可见表单检查登录、扫码、验证码。401 或匹配的验证界面会暂停。403 提示核对权限与网络策略，429 报告限流和可用的 `retry_after`，5xx、证书、DNS、连接失败和导航超时分别提示。接口或资源错误可用 `browser_network` 查，单独的接口报错不暂停整页。结果只反映观察到的信号。
- **通知和交还**　Agent 收到 `handoff` 后应马上把实时链接发给用户。看板也显示接管提示，可主动开启浏览器通知，需保持看板打开并允许通知。用户在实时页点「人工接管」，自行登录，看到业务页面后点「交还给 Agent」。无需在对话中提供密码或验证码。
- **继续执行**　等待不占用操作队列，单次最多 30 秒。`resumed:false` 表示仍需等待，可再次等待或在用户确认后检查。交还时仍能识别登录表单会再次暂停。Agent 负责从当前页面继续，先核对前一步是否成功，避免重复提交。服务不保存任务计划，客户端退出后不会自行执行后续动作。
- **特殊页面**　遇到自定义单点登录或嵌入式登录框，Agent 可用 `browser_view({ session_id, request_help: true })` 主动请求接管。若测试目标就是登录页，创建会话时用 `auto_handoff: false` 仅返回诊断。自动识别在本机 MCP 页面工具调用时执行，不监视桌面或独立 CDP 客户端。

### 编号定位和增量快照

```js
browser_snapshot({ session_id })
// 示例返回 textbox "单号" [ref=@e1] 和 button "查询" [ref=@e2]
browser_type({ session_id, ref: "@e1", text_value: "A1001" })
browser_click({ session_id, ref: "@e2", observe: true })
browser_snapshot({ session_id, incremental: true })
```

- `ref` 使用最近一次快照给出的实际编号，同名按钮也可分别定位。换页、切换快照区域、人工接管或其他驱动接手后，请重新观察。编号失效时不会退回同名元素或按序号猜测。仍可使用原有的 selector、role、text 等参数。
- `browser_snapshot` 默认返回全量，`incremental:true` 与同会话同一区域最近一次结果比较。`mode` 为 `full`、`delta` 或 `unchanged`。增量带 `base_id` 和新的 `snapshot_id`，用行号及减号、加号表示删除和新增。缺少基线、结果截断或差异过大时返回全量。服务只保留最近一份基线，最多 6 万个字符。
- `browser_click`、`browser_type`、`browser_press` 可传 `observe:true`，直接在 `observation` 里返回页面变化。异步请求尚未完成时，先等目标元素出现再取增量。若只观察失败，请重新快照，避免重复执行已提交的操作。文本框的内联输入值已从快照中移除，其他页面文本和截图仍可能包含敏感信息。
- 原生启动脚本使用 Node 的 `--optimize-for-size`。服务按需加载 MCP 和 Playwright，首个浏览器会有额外启动时间。空看板未开启通知时降低刷新频率，运行中的接管和会话回收逻辑保持不变。

### 文件上传、下载与异步等待

原生和 Docker 的托管会话开启驱动工具后可用，外接 CDP 不支持。两个工具遵守会话队列和人工接管状态。页面中的操作对象用 `ref` 或 `selector` 定位，也支持 `role`、`name`、`text` 和 `index`。

```js
// 首次进入前端资源较多的登录页，可用 browser_navigate({session_id, url, wait_until: 'load'})。
// 打开上传弹窗后，等应用的文件类型规则就绪。以下用一个知识库页面的文案举例。
await browser_wait({ session_id, text: '尚未选择文件' })
const selected = await browser_upload({
  session_id, selector: '#files', files: [{ name: '验收.txt', text: '青栀测试厅' }], observe: true
})
// 页面可能立即清空隐藏 input，检查已选条数或文件名，再按业务流程提交。
await browser_wait({ session_id, text: '已选 1' })
await browser_click({ session_id, role: 'button', name: '加入队列' })
await browser_wait({
  session_id, selector: 'tr:has-text("验收.txt")', text: '可用', timeout_ms: 60000, observe: true
})
// 直接调用下载工具。先手工点击会错过下载事件。
const saved = await browser_download({ session_id, selector: 'tr:has-text("验收.txt") a[aria-label="下载"]' })
console.log(saved.bytes, saved.sha256 === selected.files[0].sha256)
```

- **上传本地文件**　将文件复制到 `browser_open` 返回的 `upload_dir` 内，传 `files: [{name: "样例.docx"}]`。只允许当前会话目录的普通文件，拒绝路径和链接。Docker 目录位于容器内的挂载卷。小文件也可直接传 `{name, text}` 或 `{name, base64, mime_type}`，Base64 不加 data 前缀。最多 10 个文件，合计 16 MiB。若页面通过按钮动态打开选择器，用 `chooser: true` 和按钮编号。返回的 `selected` 只表示已选择，上传成功看页面反馈。会话关闭时清理暂存目录。
- **下载**　单次点击捕获当前页的首个下载事件，适用于登录态、跨端口链接和 Blob。只打开预览页或弹出新标签时，先切到实际下载按钮。返回原名 `filename`、`bytes`、`sha256`、服务端绝对路径 `path` 和相对地址 `artifact`。用同一服务的认证方式 GET 该地址取回，关闭后也能从看板归档下载。随机 .bin 文件名避免覆盖，按需用原名另存。每会话最多 10 份，每份归档上限 64 MiB，浏览器下载完成后才检查大小。归档随 `ARTIFACTS_KEEP` 清理，敏感文件用完及时删除归档。
- **异步页面**　用 `browser_wait` 按元素或文本等待，默认 30 秒，可传 `timeout_ms` 和 `observe:true`。用具体行或标题限定范围，避免侧栏或上传队列中的同名文本误报。下载的事件等待和传输各自使用 30 秒默认超时。超时后先检查页面与网络，避免重复提交。需要更小的取证范围时用 `browser_screenshot({session_id, selector: "main"})`。
- **隐私**　快照及常用诊断信息会遮盖 URL 中的常见签名和令牌参数，点击仍使用页面上的原始链接。截图、正文、录像、trace、下载原件和显式 `browser_eval` 返回值仍可能包含敏感信息。表达式支持 Promise，等待最多 15 秒。

### 同类工具参考

| GitHub 项目 | 相关能力 | 本项目取舍 |
| --- | --- | --- |
| [Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp#user-profile) | 持久配置、隔离上下文和页面快照 | 保留临时会话，按入口站点选择可复用的配置 |
| [Vercel agent-browser](https://github.com/vercel-labs/agent-browser) | 独立会话、命令行驱动和[实时看板](https://agent-browser.dev/dashboard) | 直接在本地看板提示接管，共用现有 MCP 进程 |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) | 网络、性能和浏览器调试 | 日常验证只保留必要诊断，深度调试按需使用 |
| [Browser Use](https://github.com/browser-use/browser-use) | 本地持久浏览器和云端会话 | 由现有 Agent 安排步骤，浏览器只负责页面操作和会话 |

本机接管验收用例（2026-12-25，macOS，Chrome 159）　用模拟登录页让用户先在看板输入一字符，紧接着让 MCP 点击模拟提交按钮，以服务端收到的请求数判断是否独占。原生 MCP 拦住点击，agent-browser 0.45.1 的网页看板仍允许 MCP 提交。对审批等任务，切换工具前应复测接管期间零提交、交还后只提交一次，以及新会话未继承测试身份。

## Docker 模式

以下各节介绍容器部署。每个会话使用独立虚拟显示器和 Chromium。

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
| Docker Engine + Compose v2 | 24+；镜像基于 Debian，自带 Xvfb/TigerVNC/noVNC/Chromium/Node，宿主机**不需要**预装浏览器 |
| 资源 | 镜像约 1.8 GB；每个并发 pod 约 300–600 MB 内存（`PODS_MAX=6` 时建议 ≥ 6 GB 可用） |
| 端口（默认仅回环） | `8787` 控制面/MCP、`5902+` VNC、`6082+` noVNC、`9223+` CDP |
| 可选 | `MCP_TOKEN`（远程访问时必须）、`data/` 卷（保留 profile）、`--build-arg APT_MIRROR/NPM_REGISTRY`（网络受限时） |

```bash
cd mcp                           # 在本仓库根目录执行；独立使用时进入项目目录
mkdir -p data
PODS_UID=$(id -u) PODS_GID=$(id -g) docker compose up -d --build
curl -s http://127.0.0.1:8787/healthz
open http://127.0.0.1:8787/      # 看板
```

> 镜像自包含：基础层 `node:22-bookworm-slim`，apt 安装 Xvfb/noVNC 等运行库，
> Chromium 由 Playwright 按 `package.json` 里的版本下载，不需要宿主机预装浏览器。
> 网络受限时可加构建参数：`docker compose build --build-arg APT_MIRROR=<host> --build-arg NPM_REGISTRY=<url>`。

### macOS 与小型 Linux 主机

在 4 核、8 GB 的 Colima 环境里，可把以下配置放进 `mcp/.env`，方便后续直接执行 `docker compose up -d`。用户 ID 和组 ID 分别用 `id -u` 与 `id -g` 的结果替换。该文件不进 Git 或镜像。

```dotenv
PODS_UID=501
PODS_GID=20
PODS_CPUS=4
PODS_MEMORY=6g
PODS_MAX=3
```

Compose 默认值分别为 1000、1000、6、12g 和 6。服务只监听本机回环地址。多个会话共享同一个容器和宿主网络。录像和 Trace 可能包含页面数据，请按敏感资料管理。

`ttl_minutes` 覆盖单个会话的空闲分钟数，0 表示关闭该会话的自动回收。后台每 15 秒检查一次，跳过排队和执行中的 MCP 操作。看板刷新和截图不会续期。直接操作 noVNC 或外部 CDP 时，部分输入不会产生 MCP 操作记录，长时间接管请预留足够的空闲时间。

### 验证

在默认无令牌的本机 Compose 环境中，可从仓库根目录运行 `DSH_LIVE_TEST=1 node --test tests/pod.live.test.mjs`。它用测试宿主挂载真实插件，访问内置演示页，核对截图、会话清理、录像范围请求和归档原因。

以下命令在 `mcp/` 运行，会并发打开 3 个浏览器并自动关闭。默认使用内置页面，设置 `SMOKE_URL` 可替换测试地址。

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

保存后会自动重载并重新同步工具列表；工具以 `mcp__browser__*` 出现，共 18 个。

### 其他客户端

```bash
# Claude Code
claude mcp add --transport http browser-pods http://127.0.0.1:8787/mcp
# Cursor 等：Transport = HTTP，URL = 上面的地址
```

### 工具清单（18 个）

| 类别 | 工具 |
|---|---|
| 生命周期 | `browser_open`、`browser_close`、`browser_list` |
| 观测 | `browser_view`、`browser_artifacts` |
| 驱动 | `browser_navigate`、`browser_snapshot`、`browser_click`、`browser_upload`、`browser_download`、`browser_type`、`browser_press`、`browser_eval`、`browser_wait`、`browser_text`、`browser_screenshot`、`browser_console`、`browser_network` |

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
| `MCP_DRIVER_TOOLS` | `1`（compose；代码默认 `0`） | 1 = 含驱动工具（18 个）；0 = 只供应（5 个） |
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
│   ├── mcp.mjs             # 18 个 MCP 工具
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

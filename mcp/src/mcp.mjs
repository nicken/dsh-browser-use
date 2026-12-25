import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { upload, download, uploadDir } from './files.mjs';
import * as P from './pods.mjs';
import { observe, byRef } from './observations.mjs';
import { classify, inspectAccess, navigationIssue, redactUrlSecrets } from './access.mjs';

const ok = (obj) => ({
  content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }],
});

const fail = (err) => ({
  content: [{ type: 'text', text: `操作失败：${redactUrlSecrets(err?.message || err)}` }],
  isError: true,
});

const guard = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (err) {
    if (err.handoff) return ok({ executed: false, handoff: err.handoff });
    return fail(err);
  }
};

const SESSION = z.string().describe('browser_open 返回的 session_id');

/** 补全协议：支持 data:/file:/about:，本机地址用 http，其余默认 https */
function normalizeUrl(input) {
  const u = String(input || '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return u;
  if (/^(data|about|blob|file|chrome|chrome-extension|view-source):/i.test(u)) return u;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(u)) return `http://${u}`;
  return `https://${u}`;
}

/** 导航失败若来自证书校验，给出可操作提示（是否显式忽略由调用方决定） */
function certificateHint(err, pod, target) {
  const message = String(err?.message || err);
  if (!/ERR_CERT|certificate|CERT_/i.test(message)) return err;
  const hint = pod.ignoreCertErrors
    ? '该会话已开启 ignore_cert_errors，仍失败通常是证书链不完整或中间代理拦截，请检查站点证书或代理配置。'
    : '如果确认这是你信任的自签/内网站点，用 browser_open 新建会话时传 ignore_cert_errors: true 再试；不要对公网未知站点这样做。';
  return new Error(`访问 ${target} 时证书校验失败：${message.slice(0, 300)} ${hint}`);
}

const REF = z.string().regex(/^@?e\d+$/).optional().describe('最近快照中的元素编号，如 @e2。失效后重新快照');
const OBSERVE = z.boolean().optional().describe('操作后附带 observation 增量快照，首次或换页时为全量');

async function resolveLocator(pod, page, { ref, selector, role, name, text, index }) {
  if (ref) {
    if ([selector, role, name, text, index].some(v => v != null)) throw new Error('ref 不能与其他定位参数同时使用');
    return byRef(pod, page, ref);
  }
  if (/^@e\d+$/.test(selector)) return byRef(pod, page, selector);
  let loc;
  if (selector) loc = page.locator(selector);
  else if (role) loc = page.getByRole(role, name ? { name } : {});
  else if (text) loc = page.getByText(text);
  else throw new Error('需要提供 ref、selector、role（可配 name）或 text 来定位元素');
  const idx = Number.isInteger(index) ? index : 0;
  return loc.nth(idx);
}

async function pageOf(session_id) {
  const pod = P.getPod(session_id);
  const page = P.activePage(pod);
  if (!page) throw new Error('该会话当前没有可用页面（可能被关闭了），可调用 browser_navigate 重新打开');
  return { pod, page };
}

async function checkAccess(pod) {
  if (!P.config.native || pod.external) return null;
  const access = await inspectAccess(P.activePage(pod));
  if (access?.needs_human && pod.autoHandoff !== false) P.requestHandoff(pod, access);
  return access;
}

async function run(pod, fn, { checkBefore = false, after = false } = {}) {
  return P.withPod(pod, async () => {
    if (checkBefore) {
      await checkAccess(pod);
      if (pod.handoff) return ok({ executed: false, handoff: pod.handoff });
    }
    pod.stats.ops += 1;
    let result;
    try {
      result = await fn();
    } catch (err) {
      const access = err.access || await checkAccess(pod);
      if (!access) throw err;
      return { ...ok({ error: redactUrlSecrets(err.message), access, handoff: pod.handoff }), isError: true };
    }
    const access = await checkAccess(pod);
    if (access || after) {
      const item = result.content[0];
      const data = JSON.parse(item.text);
      if (access) Object.assign(data, { access, handoff: pod.handoff });
      if (after && !pod.handoff) {
        // A failed observation must never turn a completed write into a failed action.
        try {
          const page = P.activePage(pod);
          data.observation = await observe(pod, page, { incremental: true });
          data.url = redactUrlSecrets(page.url());
        } catch {
          data.observation_error = '操作已执行，请重新 browser_snapshot 核对，不要重复提交';
        }
      }
      item.text = JSON.stringify(data);
    }
    return result;
  });
}

const act = (pod, fn, after) => run(pod, fn, { checkBefore: true, after });

export function buildMcpServer() {
  // 单 MCP 模式：compose 里 MCP_DRIVER_TOOLS=1，供应 + 驱动共 18 个工具。
  // 设 MCP_DRIVER_TOOLS=0 可退回纯供应（5 个），页面操作交给外部驱动 MCP。
  const driverTools = P.config.driverTools;
  const instructions = P.config.native
    ? '本机浏览器模式。browser_open 创建独立用户目录，browser_list 查看会话，browser_close 关闭。' +
      (driverTools ? '使用 browser_navigate 等工具驱动。' : '使用 cdp_url 驱动。') +
      (driverTools ? '内部验证需复用登录时用 browser_open(site_url=系统地址)，再 browser_navigate 到目标页。' +
      '用 browser_upload 选文件，用 browser_download 直接点击下载，无需提前点击。' +
      '用 browser_snapshot 获取 @e 编号，点击或输入时传 ref 和 observe=true，页面变化后以新快照为准。' +
      '返回 handoff 时立即把原因和 live_view_url 发给用户，暂停页面操作，不索取密码或验证码。' +
      '用 browser_wait(until_resumed=true) 等待，超时仍暂停。交还后用 browser_snapshot 核实进度并继续，勿重复提交。' +
      '拒绝访问或限流时报告原因，勿反复重试。' : '外部驱动需自行协调人工接管。') +
      '录像与 trace 以 recording 字段为准。'
    : driverTools
    ? '浏览器供应 + 页面驱动：每个会话是一套隔离的 Xvfb + Chromium，带 noVNC 实时画面、录像与 trace 归档。' +
      '固定流程：browser_open 拿 session_id（同时返回 live_view_url 与 cdp_url）→ ' +
      '用本服务的 browser_navigate / browser_snapshot / browser_click / browser_type / browser_press / ' +
      'browser_upload / browser_download / browser_eval / browser_wait / browser_text / browser_screenshot / browser_console / browser_network 操作页面 → ' +
      'browser_close 归档。browser_list 可随时查看所有会话；' +
      '空闲超过 POD_IDLE_TTL_MIN 分钟会自动回收（正在操作的浏览器不受影响）。' +
      '需要性能 trace / Lighthouse / 堆快照时才临时用 chrome-devtools CLI 连返回的 cdp_url；' +
      'CDP 端口按槽位递增（9223/9224/…），不要为此常驻 chrome-devtools MCP。' +
      '默认校验 TLS 证书；自签/内网 HTTPS 站点可在 browser_open 时传 ignore_cert_errors: true 显式跳过（只对信任的目标使用），' +
      '导航遇证书错误时会返回可操作提示。'
    : '浏览器供应与会话层：负责开/关浏览器、实时画面、录像与归档，**不负责页面操作**。' +
      '固定流程：browser_open 申请浏览器（返回 session_id、cdp_url、实时画面）→ ' +
      '用外部驱动 MCP（chrome-devtools 等）连该会话的 cdp_url 操作页面 → browser_close 归档。' +
      'CDP 端口按槽位递增（9223/9224/…），外部驱动需按 cdp_url 逐个连接，不要写死 9223。' +
      '空闲超过 POD_IDLE_TTL_MIN 分钟会自动回收（防孤儿），正在操作的浏览器不受影响。';
  const server = new McpServer(
    { name: 'browser-pods', version: '0.1.0' },
    { instructions },
  );

  for (const args of definitions) server.registerTool(...args);
  return server;
}

// Each HTTP request needs its own transport. Share only the stateless schemas and handlers.
function defineTools() {
  const tools = [];
  const register = (...args) => tools.push(args);
  register(
    'browser_open',
    {
      title: '打开浏览器',
      description:
        '开一个浏览器并连上（返回 session_id）。不传 cdp_url 就新建一个使用独立配置目录的浏览器；传 cdp_url 则只连接你已有的 Chrome。' +
        '用完后必须 browser_close，否则会占着槽位直到空闲超时被回收。',
      inputSchema: {
        label: z.string().optional().describe('会话名，例如「订单页回归」，看板上能认出来'),
        owner: z.string().optional().describe('归属标记（agent 名称等）'),
        site_url: z.string().optional().describe('按入口网站复用登录态，传完整 HTTP(S) URL。只选配置目录，仍需 browser_navigate。不可与 profile 或 cdp_url 同用'),
        restore_session: z.boolean().optional().describe('原生 site_url 会话默认短时复用该站点的临时 Cookie。false 清除并停用这份内存缓存，不影响 Chrome 持久数据'),
        auto_handoff: z.boolean().optional().describe('本机托管会话检测登录或验证时自动暂停，默认开启。专门测试登录表单时可关闭'),
        profile: z.string().optional().describe('复用命名 profile（保留登录态）；同一个 profile 同时只能被一个浏览器占用'),
        ttl_minutes: z.number().optional().describe('可选：空闲回收分钟数，默认取服务端配置'),
        cdp_url: z.string().optional().describe('可选：连接外部已开调试端口的 Chrome，例如 http://127.0.0.1:9222'),
        ignore_cert_errors: z
          .boolean()
          .optional()
          .describe(
            '可选：显式忽略 TLS 证书错误（自签/内网 HTTPS 站点）。默认 false，仍做正常证书校验；' +
              '开启后该会话内所有页面都不再校验证书，只对确认信任的目标使用',
          ),
      },
    },
    guard(async ({ label, owner, profile, site_url, restore_session, auto_handoff, ttl_minutes, cdp_url, ignore_cert_errors }) => {
      const pod = await P.openBrowser({ label, owner, siteUrl: site_url, restoreSession: restore_session, profileKey: profile, ttlMinutes: ttl_minutes, cdpUrl: cdp_url, ignoreCertErrors: ignore_cert_errors });
      pod.autoHandoff = auto_handoff ?? true;
      const info = await P.describePod(pod);
      return ok({
        session_id: pod.id,
        ...info,
        ...(P.config.driverTools && !pod.external ? { upload_dir: uploadDir(pod) } : {}),
        tip: info.live_view_url ? '操作完 browser_close；打开 live_view_url 看实时画面。' : '操作完 browser_close；打开 dashboard_url 查看缩略图。',
      });
    }),
  );

  register(
    'browser_list',
    {
      title: '列出所有浏览器会话',
      description: '列出当前所有浏览器会话：谁在用、打开到哪、空闲多久、实时画面与 CDP 地址。收尾前先看这个。',
      inputSchema: {},
    },
    guard(async () => {
      const list = await P.listPods();
      return ok({ ...P.counts(), sessions: list });
    }),
  );

  register(
    'browser_close',
    {
      title: '关闭浏览器',
      description:
        '结束会话。本服务创建的浏览器会被停掉并归档已开启的录制内容；通过 cdp_url 连接的外部 Chrome 只会断开连接，不会被杀死。',
      inputSchema: { session_id: SESSION, reason: z.string().optional().describe('关闭原因，会写进归档 meta') },
    },
    guard(async ({ session_id, reason }) => ok(await P.closeSession(session_id, reason || 'agent 关闭'))),
  );

  const driverTool = P.config.driverTools ? register : () => {};
  driverTool(
    'browser_navigate',
    {
      title: '打开网址',
      description: '在当前页面跳转并返回 URL、标题、状态码和可用的 access 原因。若返回 handoff，立即通知用户打开 live_view_url，调用 browser_wait 等待交还。',
      inputSchema: {
        session_id: SESSION,
        url: z.string().describe('目标地址，可省略协议（会自动补 https://）'),
        wait_until: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional(),
        timeout_ms: z.number().optional(),
      },
    },
    guard(async ({ session_id, url, wait_until, timeout_ms }) => {
      const { pod, page } = await pageOf(session_id);
      const target = normalizeUrl(url);
      if (P.config.native && !/^(https?:\/\/|about:blank$|data:)/i.test(target)) {
        throw new Error('本机模式只允许 http(s)、about:blank 和 data 页面');
      }
      return run(pod, async () => {
        let res;
        try {
          res = await page.goto(target, {
            waitUntil: wait_until || 'domcontentloaded',
            timeout: timeout_ms || 45_000,
          });
        } catch (err) {
          const failure = certificateHint(err, pod, target);
          if (P.config.native && !pod.external) failure.access = navigationIssue(err);
          throw failure;
        }
        P.recordEvent(pod, 'goto', target);
        return ok({
          url: redactUrlSecrets(page.url()),
          title: await page.title(),
          status: res ? res.status() : null,
          screenshot_hint: '想让人看画面用 browser_view，想自己判断用 browser_snapshot 或 browser_screenshot',
        });
      });
    }),
  );

  driverTool(
    'browser_snapshot',
    {
      title: '页面结构快照（推荐用来观察）',
      description:
        '获取页面结构，交互元素带 [ref=@e1] 编号。点击、输入可直接传 ref。incremental=true 时尝试只返回变化。',
      inputSchema: {
        session_id: SESSION,
        incremental: z.boolean().optional().describe('与同一页面、同一区域的上一份快照比较，返回 full、delta 或 unchanged'),
        selector: z.string().optional().describe('只快照某个区域，例如 main、#app'),
      },
    },
    guard(async ({ session_id, selector, incremental }) => {
      const { pod, page } = await pageOf(session_id);
      return run(pod, async () => {
        const snapshot = await observe(pod, page, { selector, incremental });
        return ok({ url: redactUrlSecrets(page.url()), title: await page.title(), ...snapshot });
      });
    }),
  );

  driverTool(
    'browser_screenshot',
    {
      title: '页面截图',
      description: '截当前页面 PNG 返回。视觉验证、让人看效果时用；纯定位元素优先用 browser_snapshot。',
      inputSchema: {
        session_id: SESSION,
        full_page: z.boolean().optional().describe('是否整页（含滚动区域），默认 false 只看视口'),
        selector: z.string().optional().describe('只截某个元素'),
      },
    },
    guard(async ({ session_id, full_page, selector }) => {
      const { pod, page } = await pageOf(session_id);
      return run(pod, async () => {
        const buf = selector
          ? await page.locator(selector).first().screenshot({ type: 'png', timeout: 20_000 })
          : await page.screenshot({ type: 'png', fullPage: !!full_page, timeout: 20_000 });
        pod.stats.screenshots += 1;
        P.recordEvent(pod, 'screenshot', redactUrlSecrets(page.url()));
        return {
          content: [
            { type: 'text', text: JSON.stringify({ url: redactUrlSecrets(page.url()), title: await page.title(), bytes: buf.length }) },
            { type: 'image', data: buf.toString('base64'), mimeType: 'image/png' },
          ],
        };
      });
    }),
  );

  driverTool(
    'browser_text',
    {
      title: '读取页面文本',
      description: '返回页面（或指定元素）的纯文本，适合核对文案、报错信息、列表内容。',
      inputSchema: {
        session_id: SESSION,
        selector: z.string().optional(),
        max_chars: z.number().optional().describe('默认 20000'),
      },
    },
    guard(async ({ session_id, selector, max_chars }) => {
      const { pod, page } = await pageOf(session_id);
      return run(pod, async () => {
        const raw = selector ? await page.locator(selector).first().innerText() : await page.innerText('body');
        const limit = max_chars || 20_000;
        return ok({
          url: redactUrlSecrets(page.url()),
          title: await page.title(),
          truncated: raw.length > limit,
          text: raw.slice(0, limit),
        });
      });
    }),
  );

  driverTool(
    'browser_click',
    {
      title: '点击元素',
      description:
        '按 ref、selector、role(+name) 或 text 点击。observe=true 时附带操作后的页面变化。',
      inputSchema: {
        session_id: SESSION,
        ref: REF,
        observe: OBSERVE,
        selector: z.string().optional().describe('CSS/XPath，例如 "button.submit"'),
        role: z.string().optional().describe('无障碍角色，例如 button、link、textbox'),
        name: z.string().optional().describe('与 role 搭配的元素可访问名称'),
        text: z.string().optional().describe('按可见文本定位'),
        index: z.number().optional().describe('匹配到多个时选第几个，默认 0'),
        button: z.enum(['left', 'right', 'middle']).optional(),
      },
    },
    guard(async ({ session_id, ref, selector, role, name, text, index, button, observe: after }) => {
      const { pod, page } = await pageOf(session_id);
      return act(pod, async () => {
        const loc = await resolveLocator(pod, page, { ref, selector, role, name, text, index });
        await loc.click({ button: button || 'left', timeout: 20_000 });
        await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {});
        P.recordEvent(pod, 'click', ref || (selector || role ? `${role || ''} ${name || ''} ${selector || ''}`.trim() : text));
        return ok({ clicked: true, url: redactUrlSecrets(page.url()), title: await page.title() });
      }, after);
    }),
  );

  const fileTarget = {
    session_id: SESSION, ref: REF, selector: z.string().optional(), role: z.string().optional(),
    name: z.string().optional(), text: z.string().optional(), index: z.number().int().nonnegative().optional(),
    timeout_ms: z.number().int().min(1).max(120000).optional(), observe: OBSERVE,
  };
  const transfer = (kind, schema, description, operation) => driverTool('browser_' + kind, {
    title: kind === 'upload' ? '选择上传文件' : '点击并保存下载',
    description, inputSchema: { ...fileTarget, ...schema },
  }, guard(async args => {
    const { pod, page } = await pageOf(args.session_id);
    if (pod.external) throw new Error('文件操作仅支持本服务创建的独立浏览器');
    return act(pod, async () => {
      const loc = await resolveLocator(pod, page, args);
      const result = await operation(pod, page, loc, args);
      P.recordEvent(pod, kind, kind === 'upload' ? result.files.length + ' 个文件' : result.bytes + ' 字节');
      return ok(result);
    }, args.observe);
  }));
  transfer('upload', {
    files: z.array(z.object({
      name: z.string().min(1), text: z.string().optional(), base64: z.string().optional(),
      mime_type: z.string().max(128).optional(),
    }).strict()).min(1).max(10),
    chooser: z.boolean().optional(),
  }, '直接定位 input[type=file]（可隐藏），或用 chooser=true 定位打开文件选择器的按钮。files 每项传 name 和 text 或 base64，只有 name 时从本会话 upload_dir 读取。总计最多 16 MiB。选中后核对页面是否仍需提交。',
  (pod, page, loc, a) => upload(pod, page, loc, a.files, a.chooser, a.timeout_ms ?? 15000));

  transfer('download', {}, '直接传 ref 或 selector 等定位下载按钮或链接，工具点击一次并等待下载。返回原名、大小、SHA-256、服务端路径和归档接口。不要先点 browser_click。超时先核对页面，避免重复提交。',
    (pod, page, loc, a) => download(pod, page, loc, a.timeout_ms ?? 30000));

  driverTool(
    'browser_type',
    {
      title: '输入文本',
      description: '先清空再输入；submit=true 会回车提交。用于表单验证。',
      inputSchema: {
        session_id: SESSION,
        selector: z.string().optional(),
        role: z.string().optional(),
        name: z.string().optional(),
        ref: REF,
        observe: OBSERVE,
        text_value: z.string().describe('要输入的内容'),
        index: z.number().optional(),
        submit: z.boolean().optional().describe('输入后是否按回车'),
      },
    },
    guard(async ({ session_id, ref, selector, role, name, text_value, index, submit, observe: after }) => {
      const { pod, page } = await pageOf(session_id);
      return act(pod, async () => {
        const loc = await resolveLocator(pod, page, { ref, selector, role, name, index });
        await loc.fill(text_value, { timeout: 20_000 });
        if (submit) await page.keyboard.press('Enter');
        P.recordEvent(pod, 'type', `${ref || selector || role || ''} ← ${submit ? '[submit] ' : ''}[${text_value.length} 字符]`);
        return ok({ typed: true, submitted: !!submit, url: redactUrlSecrets(page.url()) });
      }, after);
    }),
  );

  driverTool(
    'browser_press',
    {
      title: '按键',
      description: '发送按键，例如 Enter、Escape、PageDown、Control+A。',
      inputSchema: { session_id: SESSION, observe: OBSERVE, key: z.string() },
    },
    guard(async ({ session_id, key, observe: after }) => {
      const { pod, page } = await pageOf(session_id);
      return act(pod, async () => {
        await page.keyboard.press(key);
        P.recordEvent(pod, 'press', key);
        return ok({ pressed: key, url: redactUrlSecrets(page.url()) });
      }, after);
    }),
  );

  driverTool(
    'browser_eval',
    {
      title: '在页面里执行 JS',
      description: '在页面执行表达式，等待 Promise（最多 15 秒），只返回必要的非敏感 JSON 结果。超时不代表副作用已取消。',
      inputSchema: { session_id: SESSION, expression: z.string() },
    },
    guard(async ({ session_id, expression }) => {
      const { pod, page } = await pageOf(session_id);
      return act(pod, async () => {
        const value = await page.evaluate(async (src) => {
          let timer;
          try {
            const value = await Promise.race([
              eval(src),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('表达式等待超时，请先核对结果')), 15000);
              }),
            ]);
            return value === undefined ? null : JSON.parse(JSON.stringify(value));
          } finally {
            clearTimeout(timer);
          }
        }, expression);
        P.recordEvent(pod, 'eval', `[${expression.length} 字符]`);
        return ok({ url: redactUrlSecrets(page.url()), result: value });
      });
    }),
  );

  driverTool(
    'browser_wait',
    {
      title: '等待',
      description: '等待指定时长、元素状态、可见文本或人工交还。until_resumed=true 时等待不占用浏览器，交还后重新快照核实进度再继续。',
      inputSchema: {
        session_id: SESSION,
        until_resumed: z.boolean().optional().describe('等待人工交还，默认 20 秒，最长 30 秒。resumed=false 表示仍暂停，请勿执行页面操作'),
        ms: z.number().optional().describe('等待毫秒数，默认 1000'),
        selector: z.string().optional(),
        text: z.string().min(1).optional().describe('等待该文本在 selector 范围内出现，默认全页'),
        timeout_ms: z.number().int().min(1).max(120000).optional(),
        observe: OBSERVE,
        state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional(),
      },
    },
    guard(async ({ session_id, ms, selector, state, text, timeout_ms, until_resumed, observe: after }) => {
      if (until_resumed) {
        const pod = P.getPod(session_id);
        if (await P.waitForResume(pod, ms ?? 20000)) {
          return P.withPod(pod, async () => {
            const access = await checkAccess(pod);
            return ok({ session_id, resumed: !pod.handoff, access, handoff: pod.handoff,
              next: pod.handoff ? '仍需人工处理' : '重新 browser_snapshot 核实当前进度，再继续验证' });
          });
        }
        return ok({ session_id, resumed: false, manual: !!pod.manual, handoff: pod.handoff, live_view_url: P.liveViewUrl(pod) });
      }
      const { pod, page } = await pageOf(session_id);
      return run(pod, async () => {
        if (text || selector) {
          const target = text ? (selector ? page.locator(selector).filter({ hasText: text }) : page.getByText(text))
            : page.locator(selector);
          await target.first().waitFor({ state: state || 'visible', timeout: timeout_ms ?? 30000 });
          return ok({ waited: text ? 'text' : 'selector', selector, state: state || 'visible' });
        }
        const waitMs = Math.min(ms || 1000, 120_000);
        await page.waitForTimeout(waitMs);
        return ok({ waited_ms: waitMs, url: redactUrlSecrets(page.url()) });
      }, { after });
    }),
  );

  driverTool(
    'browser_console',
    {
      title: '控制台日志与页面错误',
      description: '返回页面 console 输出和未捕获异常，排查前端报错用。',
      inputSchema: { session_id: SESSION, limit: z.number().optional() },
    },
    guard(async ({ session_id, limit }) => {
      const pod = P.getPod(session_id);
      const n = limit || 50;
      return ok({
        url: pod.url,
        console: pod.consoleLogs.slice(-n),
        errors: pod.consoleLogs.filter((l) => l.type === 'error' || l.type === 'pageerror').slice(-n),
      });
    }),
  );

  driverTool(
    'browser_network',
    {
      title: '失败请求与 4xx/5xx',
      description: '返回失败的请求和 HTTP 状态码 >= 400 的响应，验证接口是否正常。',
      inputSchema: { session_id: SESSION, limit: z.number().optional() },
    },
    guard(async ({ session_id, limit }) => {
      const pod = P.getPod(session_id);
      const issues = pod.netErrors.slice(-(limit || 50)).map(item => {
        const access = item.kind === 'http' ? classify(item) : navigationIssue(item.error);
        return access ? { ...item, access } : item;
      });
      return ok({ url: pod.url, issues });
    }),
  );

  register(
    'browser_artifacts',
    {
      title: '列出下载文件、录像与 trace',
      description:
        '列出最近的会话归档，包括 browser_download 保存的文件。启用录制时可获取 webm 录像和 Playwright trace.zip，可下载到本地用 npx playwright show-trace 打开。可按 session_id 只看某个会话。',
      inputSchema: {
        session_id: z.string().optional().describe('只看这个会话的产物'),
        limit: z.number().optional().describe('默认 20'),
      },
    },
    guard(async ({ session_id, limit }) => {
      const list = await P.listArtifacts(limit || 20, session_id);
      return ok({
        count: list.length,
        hint: 'trace 用 `npx playwright show-trace <文件>` 打开；video.webm 可直接播放',
        artifacts: list.map((a) => ({
          id: a.id,
          label: a.label,
          owner: a.owner,
          started_at: a.started_at,
          duration_s: a.duration_s,
          close_reason: a.close_reason,
          last_url: a.last_url,
          files: a.files.map((f) => f.name),
          trace: a.trace,
          video: a.video,
        })),
      });
    }),
  );

  register(
    'browser_view',
    {
      title: '拿到人可看的实时画面地址',
      description:
        '返回看板和可用的实时画面链接，支持本机页面接管或容器 noVNC。',
      inputSchema: {
        session_id: SESSION,
        request_help: z.boolean().optional().describe('本机托管会话遇到未识别的扫码、单点登录等情况时主动暂停并请求人工接管'),
      },
    },
    guard(async ({ session_id, request_help }) => {
      const pod = P.getPod(session_id);
      if (request_help && !pod.manual && !pod.handoff) {
        await P.withPod(pod, () => P.requestHandoff(pod, {
          kind: 'manual', message: 'Agent 请求人工协助，请打开实时画面。', needs_human: true,
        }));
      }
      const info = await P.describePod(pod);
      return ok({
        session_id,
        live_view_url: info.live_view_url,
        dashboard_url: info.dashboard_url,
        manual: info.manual,
        handoff: info.handoff,
        note: info.takeover ? '打开实时页可观看或接管。交还控制后再继续操作。' : info.live_view_url ? '打开实时画面可接管虚拟桌面。' : '当前会话没有 noVNC，请在看板查看缩略图。',
      });
    }),
  );

  return tools;
}
const definitions = defineTools();

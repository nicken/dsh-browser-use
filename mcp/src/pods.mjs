import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { restoreCookies, rememberCookies } from './session-cookies.mjs';
import { siteProfile, trackDocument, redactUrlSecrets } from './access.mjs';

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);

// --native only changes the browser runtime. The MCP and REST contracts stay the same.
const native = process.argv.includes('--native') || process.env.BROWSER_RUNTIME === 'native';
export const config = {
  native,
  headless: native && env('NATIVE_HEADLESS', '1') !== '0',
  dataDir: env('DATA_DIR', native ? path.resolve(import.meta.dirname, '../data/native') : '/data'),
  maxPods: Number(env('PODS_MAX', native ? '3' : '6')),
  // 空闲多久自动回收（防孤儿）。0 = 关闭；正在操作的浏览器不会被回收
  idleTtlMs: Number(env('POD_IDLE_TTL_MIN', native ? '15' : '60')) * 60_000,
  displayBase: Number(env('DISPLAY_BASE', '101')),
  vncPortBase: Number(env('VNC_PORT_BASE', '5901')),
  viewPortBase: Number(env('VIEW_PORT_BASE', '6081')),
  cdpPortBase: Number(env('CDP_PORT_BASE', '9223')),
  instanceName: env('INSTANCE_NAME', native ? 'native' : 'instance-1'),
  novncWeb: env('NOVNC_WEB', '/usr/share/novnc'),
  screen: env('SCREEN_SIZE', '1440x900x24'),
  publicHost: native ? '127.0.0.1' : env('PUBLIC_HOST', '127.0.0.1'),
  viewportW: Number(env('VIEWPORT_W', '1440')),
  viewportH: Number(env('VIEWPORT_H', '900')),
  tz: env('TZ_ID', 'Asia/Shanghai'),
  keepProfiles: env('KEEP_PROFILES', '1') === '1',
  vncEnabled: !native && env('VNC_ENABLED', '1') === '1',
  vncListenHost: env('VNC_LISTEN_HOST', '127.0.0.1'),
  browserChannel: env('BROWSER_CHANNEL', native ? 'chrome' : ''),
  // 显式忽略 TLS 证书错误（自签/内网 HTTPS 站点）。默认关闭；也可在 browser_open 里按会话开启
  ignoreCertErrors: env('IGNORE_CERT_ERRORS', '0') === '1',
  // 驱动工具开关：0 = 只做“供应/会话/观测”，页面操作交给 chrome-devtools 之类的驱动 MCP
  driverTools: env('MCP_DRIVER_TOOLS', native ? '1' : '0') === '1',
  recordVideo: env('RECORD_VIDEO', native ? '0' : '1') === '1',
  recordTrace: env('RECORD_TRACE', native ? '0' : '1') === '1',
  // 冻结无限循环动画（转圈/流光背景）。容器里没 GPU，这类整屏动画是 CPU 头号大户；
  // 只暂停 iterations === Infinity 的动画，一次性入场动画不受影响。0 = 关闭。
  freezeAnimations: env('FREEZE_ANIMATIONS', native ? '0' : '1') === '1',
  artifactsKeep: Number(env('ARTIFACTS_KEEP', '50')),
  maxEvents: 200,
  maxConsole: 300,
  maxNet: 200,
};

/** @type {Map<string, any>} */
const pods = new Map();
/** @type {Map<number, string>} */
const slotOwner = new Map();
/** @type {Map<string, string>} */
const profileLocks = new Map();
const allProcs = new Set();
let closing = false;

const rand = () => Math.random().toString(36).slice(2, 8);
const nowIso = () => new Date().toISOString();

function log(...args) {
  console.log(nowIso(), '[pods]', ...args);
}

function pushCapped(arr, item, cap) {
  arr.push(item);
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

export function recordEvent(pod, kind, text, extra = {}) {
  if (!pod) return;
  if (kind !== 'pageerror') pod.lastUsedAt = Date.now();
  pushCapped(pod.events, { t: nowIso(), kind, text: redactUrlSecrets(text ?? '').slice(0, 500), ...extra }, config.maxEvents);
}

function firstFreeSlot() {
  for (let s = 1; s <= config.maxPods; s += 1) if (!slotOwner.has(s)) return s;
  return null;
}

function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() > deadline) return reject(new Error(`等待 ${file} 超时`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

// Chromium can launch successfully even when it fails to bind the requested
// debugging port. Never hand a driver the address of an existing listener.
async function checkDebugPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('CDP 端口超出范围');
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', err => reject(new Error(
      err.code === 'EADDRINUSE' ? `CDP 端口 ${port} 已被占用，请调整 CDP_PORT_BASE` : err.message,
    )));
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });
}

function waitForPort(port, timeoutMs, host = '127.0.0.1') {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect({ port, host });
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) return reject(new Error(`等待端口 ${port} 超时`));
        setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

function spawnProc(name, cmd, args, env = {}) {
  const cp = spawn(cmd, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ...env },
  });
  cp.on('error', (err) => {
    allProcs.delete(cp);
    log(`${name} 启动失败: ${err.message}`);
  });
  cp.stderr.on('data', (b) => {
    const s = b.toString().trim();
    if (s) log(`${name}: ${s.split('\n').slice(-2).join(' | ')}`);
  });
  cp.on('exit', (code, sig) => {
    allProcs.delete(cp);
    if (code !== 0 && code !== null && !closing) log(`${name} 退出 code=${code} sig=${sig}`);
  });
  allProcs.add(cp);
  return cp;
}

function running(cp) {
  return cp?.pid && cp.exitCode === null && cp.signalCode === null;
}

function killProc(cp, signal = 'SIGTERM') {
  if (running(cp)) cp.kill(signal);
}

async function stopProc(cp) {
  if (!running(cp)) return;
  killProc(cp);
  const deadline = Date.now() + 2500;
  while (running(cp) && Date.now() < deadline) await sleep(50);
  if (running(cp)) killProc(cp, 'SIGKILL');
}

/**
 * 暂停「无限循环」动画的脚本。
 * 只碰 iterations === Infinity 的动画：转圈、流光背景这类东西在无 GPU 的容器里
 * 由 SwiftShader 软件光栅化，整屏动画能把 GPU 进程打到 300%+，还会让录像/VNC
 * 每帧都有变化可推（CPU 再翻一倍）。一次性入场动画可能决定内容是否可见，不动。
 */
const FREEZE_INFINITE_ANIMATIONS = `(() => {
  try {
    const list = document.getAnimations ? document.getAnimations() : [];
    let paused = 0;
    for (const a of list) {
      let infinite = false;
      try { infinite = a.effect && a.effect.getTiming().iterations === Infinity; } catch {}
      if (infinite && a.playState !== 'paused') {
        try { a.pause(); paused++; } catch {}
      }
    }
    return paused;
  } catch { return 0; }
})()`;

function calmAnimations(page) {
  if (!config.freezeAnimations) return;
  const run = () => page.evaluate(FREEZE_INFINITE_ANIMATIONS).catch(() => {});
  page.on('domcontentloaded', run);
  page.on('load', () => {
    run();
    // 有些界面在首屏之后才挂出转圈动画，补一刀
    setTimeout(run, 1500).unref?.();
  });
}

function bindPageEvents(pod, page) {
  pod.observation = null;
  pod.activePage = page;
  calmAnimations(page);
  page.on('console', (m) => {
    pushCapped(
      pod.consoleLogs,
      { t: nowIso(), type: m.type(), text: redactUrlSecrets(m.text()).slice(0, 1000), url: redactUrlSecrets(page.url()) },
      config.maxConsole,
    );
  });
  page.on('pageerror', (e) => {
    pushCapped(pod.consoleLogs, { t: nowIso(), type: 'pageerror', text: redactUrlSecrets(e?.message || e).slice(0, 1000), url: redactUrlSecrets(page.url()) }, config.maxConsole);
    recordEvent(pod, 'pageerror', String(e?.message || e).slice(0, 300));
  });
  page.on('requestfailed', (req) => {
    pushCapped(
      pod.netErrors,
      { t: nowIso(), kind: 'requestfailed', url: redactUrlSecrets(req.url()), method: req.method(), error: req.failure()?.errorText || '' },
      config.maxNet,
    );
  });
  page.on('response', (res) => {
    if (native && !pod.external) trackDocument(page, res);
    if (res.status() >= 400) {
      pushCapped(pod.netErrors, {
        t: nowIso(), kind: 'http', status: res.status(), url: redactUrlSecrets(res.url()), method: res.request().method(),
        ...(res.status() === 429 ? { retryAfter: res.headers()['retry-after'] } : {}),
      }, config.maxNet);
    }
  });
  page.on('framenavigated', (frame) => {
    if (pod.activePage === page) pod.observation = null;
    if (frame === page.mainFrame()) {
      pod.url = redactUrlSecrets(frame.url());
      recordEvent(pod, 'navigate', frame.url());
    }
  });
  page.on('close', () => {
    if (pod.activePage === page) {
      pod.activePage = null;
      pod.observation = null;
    }
  });
}

export function activePage(pod) {
  if (pod.activePage && !pod.activePage.isClosed()) return pod.activePage;
  const pages = pod.context.pages().filter((p) => !p.isClosed());
  if (pages.length) {
    pod.activePage = pages[pages.length - 1];
    return pod.activePage;
  }
  return null;
}

/** 同一会话内的操作串行执行，避免多个 agent 并发操作同一页面时互相踩 */
export function withPod(pod, fn, control = null) {
  if (pod.manual && control !== pod.manual) throw new Error('人工已接管，请等待用户交还后重新观察页面');
  if (pod.driver?.until > Date.now()) throw new Error('DSH 正在操作该会话');
  if (pod.state !== 'ready') throw new Error('会话未就绪或正在关闭');
  pod.pending = (pod.pending || 0) + 1;
  const run = pod.chain.then(() => {
    // A preceding action may have discovered a login redirect after this one queued.
    if (!control && pod.handoff) throw Object.assign(new Error('等待人工接管'), { handoff: pod.handoff });
    return fn();
  }).finally(() => {
    pod.pending--;
    pod.lastUsedAt = Date.now();
  });
  pod.chain = run.catch(() => {});
  return run;
}

function idleTimeout(minutes) {
  const ms = minutes == null ? config.idleTtlMs : minutes * 60_000;
  if ((minutes != null && !Number.isFinite(minutes)) || ms < 0 || !Number.isFinite(new Date(Date.now() + ms).getTime())) {
    throw new RangeError('ttl_minutes 必须是有效的非负分钟数');
  }
  return ms;
}

export function expiresAt(pod) {
  return pod.idleTtlMs > 0 && !pod.pending && pod.state === 'ready' &&
    !(pod.manual?.until > Date.now()) && !(pod.driver?.until > Date.now())
    ? pod.lastUsedAt + pod.idleTtlMs : null;
}

export function getPod(id, { touch = true } = {}) {
  const pod = pods.get(id);
  if (!pod) {
    const known = [...pods.keys()].join(', ') || '(无)';
    throw Object.assign(new Error(`浏览器 ${id} 不存在。当前在跑的：${known}。请重新打开会话。`), { code: 'pod_not_found' });
  }
  if (pod.state === 'error') throw new Error(`会话 ${id} 状态异常：${pod.error || '未知错误'}`);
  if (touch) pod.lastUsedAt = Date.now();
  return pod;
}

async function startDesktop(pod) {
  const { display, dir, vncPort, viewPort } = pod;
  const displayNum = config.displayBase + pod.slot;
  // Xvfb 需要 /tmp/.X11-unix 已存在；GLX 在有 nvidia 库的机器上会段错误，直接关掉（Chrome 走 SwiftShader）
  await fsp.mkdir('/tmp/.X11-unix', { recursive: true }).catch(() => {});
  await fsp.chmod('/tmp/.X11-unix', 0o1777).catch(() => {});
  // 任意宿主 UID 可能没有 passwd 条目，给桌面进程分配会话独立的可写 HOME。
  const desktopEnv = { HOME: path.join(dir, 'home'), DISPLAY: display };
  await fsp.mkdir(desktopEnv.HOME, { recursive: true });
  pod.procs.xvfb = spawnProc('xvfb', 'Xvfb', [
    display, '-screen', '0', config.screen, '-nolisten', 'tcp', '-ac', '-extension', 'GLX',
  ], desktopEnv);
  await waitForFile(`/tmp/.X11-unix/X${displayNum}`, 10_000);

  if (config.vncEnabled) {
    // TigerVNC 的 x0vncserver：挂在已有 Xvfb 上的 VNC 服务。
    // 不用 x11vnc：Debian bookworm 的 x11vnc 0.9.16-9 + libvncserver 0.9.14 在本镜像里
    // 一旦有客户端连上就死循环（100% CPU、从不发 RFB 握手），实时画面永远黑屏。
    // Debian 的包装脚本需要 passwd 用户名，直接启动实际服务也便于回收。
    const vnc = fs.existsSync('/usr/bin/X0tigervnc') ? '/usr/bin/X0tigervnc' : 'x0vncserver';
    pod.procs.vnc = spawnProc('x0vncserver', vnc, [
      '-display', display,
      '-rfbport', String(vncPort),
      '-SecurityTypes', 'None',
      '-localhost=1',
      '-AlwaysShared',
    ], desktopEnv);
    try {
      await waitForPort(vncPort, 10_000);
      pod.procs.websockify = spawnProc('websockify', 'websockify', [
        '--web', config.novncWeb, `${config.vncListenHost}:${viewPort}`, `127.0.0.1:${vncPort}`,
      ], desktopEnv);
      await waitForPort(viewPort, 8_000, config.vncListenHost);
      pod.liveReady = true;
    } catch (e) {
      log(`实时画面未就绪，保留浏览器操作：${e.message}`);
    }
  }

  // 没有窗口管理器时 Chromium 也能正常渲染；有 openbox 则窗口尺寸/焦点更规矩
  pod.procs.wm = spawnProc('openbox', 'openbox', [], desktopEnv);
  await sleep(120);
  return desktopEnv;
}

export async function createPod({ siteUrl = null, restoreSession = true, label = null, owner = null, profileKey = null, ttlMinutes = null, ignoreCertErrors = null } = {}) {
  if (closing) throw new Error('服务正在关闭');
  if (pods.size >= config.maxPods) {
    throw new Error(`并发浏览器已达上限 ${config.maxPods}。先 browserctl stop / gc 收掉不用的，或调大 PODS_MAX。`);
  }
  const slot = firstFreeSlot();
  if (slot === null) throw new Error('没有空闲槽位');

  if (profileKey != null && typeof profileKey !== 'string') throw new RangeError('profile 必须是字符串');
  if (ignoreCertErrors != null && typeof ignoreCertErrors !== 'boolean') throw new RangeError('ignore_cert_errors 必须是布尔值');
  if (siteUrl != null && profileKey != null) throw new RangeError('site_url 和 profile 只能选一个');
  if (typeof restoreSession !== 'boolean') throw new RangeError('restore_session 必须是布尔值');
  const site = siteUrl == null ? null : siteProfile(siteUrl);
  if (site) profileKey = site.origin;
  const profileDirName = site ? 'sites/' + site.key : profileKey ? profileKey.replace(/[^\w.-]/g, '_') : null;
  if (profileDirName === '.' || profileDirName === '..') throw new RangeError('无效 profile');
  if (profileDirName) {
    if (profileLocks.has(profileDirName)) {
      throw new Error(`profile "${profileKey}" 已被会话 ${profileLocks.get(profileDirName)} 占用，同一 profile 不能被两个会话同时打开。`);
    }
  }

  const id = `pod-${slot}-${rand()}`;
  const display = native ? null : `:${config.displayBase + slot}`;
  const vncPort = native ? null : config.vncPortBase + slot;
  const viewPort = native ? null : config.viewPortBase + slot;
  const dir = path.join(config.dataDir, 'pods', id);
  const profileDir = site ? path.join(config.dataDir, 'sites', site.key)
    : profileKey ? path.join(config.dataDir, 'profiles', profileDirName)
    : path.join(dir, 'profile');

  const pod = {
    id,
    slot,
    label: label || id,
    owner: owner || 'unknown',
    profileKey: profileKey || null,
    siteOrigin: site?.origin || null,
    restoreSession: Boolean(native && site && restoreSession && config.keepProfiles),
    display,
    vncPort,
    viewPort,
    cdpPort: config.cdpPortBase + slot - 1,
    dir,
    profileDir,
    state: 'starting',
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    idleTtlMs: idleTimeout(ttlMinutes),
    profileDirName,
    context: null,
    activePage: null,
    url: 'about:blank',
    procs: {},
    events: [],
    consoleLogs: [],
    netErrors: [],
    chain: Promise.resolve(),
    stats: { ops: 0, screenshots: 0 },
    frameTarget: 0,
    controlRevision: 0,
    managed: true,
    external: false,
    // 显式忽略 TLS 证书校验：默认取服务端配置，browser_open 可按会话覆盖
    ignoreCertErrors: ignoreCertErrors == null ? config.ignoreCertErrors : ignoreCertErrors === true,
    attached: false,
    cdpUrl: null,
    artifactsDir: path.join(config.dataDir, 'artifacts', id),
    startedAt: Date.now(),
    tracingActive: false,
    artifacts: null,
  };

  pods.set(id, pod);
  slotOwner.set(slot, id);
  if (profileKey) profileLocks.set(profileDirName, id);
  recordEvent(pod, 'create', native ? `本机浏览器 · 槽位 ${slot}` : `分配槽位 ${slot}，显示 ${display}`);

  try {
    await checkDebugPort(pod.cdpPort);
    await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(dir, 'downloads'), { recursive: true, mode: 0o700 });
    if (config.driverTools) await fsp.mkdir(path.join(dir, 'uploads'), { mode: 0o700 });
    await fsp.mkdir(pod.artifactsDir, { recursive: true });

    const desktopEnv = native ? null : await startDesktop(pod);

    // 预先写入偏好：关掉翻译气泡 / 密码保存弹窗，画面更干净
    const prefsPath = path.join(profileDir, 'Default', 'Preferences');
    if (!fs.existsSync(prefsPath)) {
      await fsp.mkdir(path.dirname(prefsPath), { recursive: true }).catch(() => {});
      await fsp
        .writeFile(
          prefsPath,
          JSON.stringify({
            translate: { enabled: false },
            translate_blocked_languages: ['zh', 'zh-CN', 'en'],
            credentials_enable_service: false,
            profile: { password_manager_enabled: false, password_manager_leak_detection: false },
          }),
        )
        .catch(() => {});
    }

    log(`启动 Chromium for ${id} on ${display || 'native'} (profile=${profileDir})`);
    const { chromium } = await import('playwright');
    pod.context = await chromium.launchPersistentContext(profileDir, {
      headless: config.headless,
      ...(native ? { chromiumSandbox: true } : {}),
      ...(config.browserChannel ? { channel: config.browserChannel } : {}),
      viewport: { width: config.viewportW, height: config.viewportH },
      locale: 'zh-CN',
      timezoneId: config.tz,
      acceptDownloads: true,
      downloadsPath: path.join(dir, 'downloads'),
      // 显式开启时才跳过 TLS 校验；默认仍按正常证书链校验（安全优先）
      ignoreHTTPSErrors: pod.ignoreCertErrors === true,
      ...(config.recordVideo
        ? { recordVideo: { dir: path.join(pod.artifactsDir, 'video'), size: { width: config.viewportW, height: config.viewportH } } }
        : {}),
      ...(native ? {} : { env: { ...process.env, ...desktopEnv } }),
      args: [
        `--window-size=${config.viewportW},${config.viewportH}`,
        '--window-position=0,0',
        '--no-first-run',
        '--no-default-browser-check',
        ...(!native ? [
          '--disable-dev-shm-usage',
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          '--disable-features=CalculateNativeWinOcclusion,Translate,TranslateUI',
          '--use-angle=swiftshader',
          '--remote-allow-origins=*',
        ] : []),
        '--disable-notifications',
        '--disable-save-password-bubble',
        '--hide-crash-restore-bubble',
        '--force-device-scale-factor=1',
        '--lang=zh-CN',
        `--remote-debugging-port=${pod.cdpPort}`,
        // 仅在显式开启时跳过证书校验；--ignore-certificate-errors 同时覆盖子资源/WS
        ...(pod.ignoreCertErrors ? ['--ignore-certificate-errors'] : []),
        // 容器里以 root 运行时 Chromium 必须关闭沙箱（外层已有容器隔离兜底）
        ...(!native && process.getuid?.() === 0 ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
      ],
    });

    await waitForPort(pod.cdpPort, 5000);
    if (native && site) pod.cookieRestore = await restoreCookies(pod);
    if (native) {
      // A user can quit a visible Chrome window outside the dashboard.
      pod.context.on('close', () => {
        if (pod.state === 'ready') destroyPod(pod, '本机浏览器已关闭').catch((e) => log(e.message));
      });
    }
    pod.context.on('page', (page) => bindPageEvents(pod, page));
    for (const page of pod.context.pages()) bindPageEvents(pod, page);
    if (!pod.context.pages().length) await pod.context.newPage();

    if (config.recordTrace) {
      try {
        await pod.context.tracing.start({ screenshots: true, snapshots: true, sources: true, title: pod.label });
        pod.tracingActive = true;
        recordEvent(pod, 'trace', '开始记录 Playwright trace');
      } catch (e) {
        log(`tracing 启动失败: ${e.message}`);
      }
    }

    pod.state = 'ready';
    pod.attached = false;
    recordEvent(pod, 'ready', 'Chromium 已就绪');
    const desktop = native ? 'native' : `${display}, vnc=${vncPort}, view=${viewPort}`;
    log(`会话就绪 ${id} (${desktop}, cdp=${pod.cdpPort})`);
    return pod;
  } catch (err) {
    pod.state = 'error';
    pod.error = String(err?.message || err);
    log(`会话创建失败 ${id}: ${pod.error}`);
    await destroyPod(pod, '启动失败').catch(() => {});
    throw new Error(`创建浏览器会话失败：${pod.error}`);
  }
}

export async function destroyPod(pod, reason = 'closed') {
  if (!pod) return;
  // 启动过程中 Chromium 和桌面进程可能尚未赋值，等创建流程退出后再统一收尾。
  while (pod.state === 'starting') await sleep(50);
  if (pod.closing) return pod.closing;
  pod.state = 'closing';
  pod.feed?.stop();
  pod.closing = finishPod(pod, reason);
  return pod.closing;
}

async function finishPod(pod, reason) {
  await pod.chain;
  recordEvent(pod, 'close', reason);

  // trace 必须在 close 之前停，否则写不出来
  if (pod.tracingActive) {
    const tracePath = path.join(pod.artifactsDir, 'trace.zip');
    try {
      await Promise.race([
        pod.context.tracing.stop({ path: tracePath }),
        sleep(20_000, null, { ref: false }).then(() => { throw new Error('trace 保存超时'); }),
      ]);
      pod.tracePath = tracePath;
      recordEvent(pod, 'trace', 'trace 已落盘');
    } catch (e) {
      log(`tracing 停止失败: ${e.message}`);
    }
  }

  if (pod.external) {
    await pod.browser?.close().catch(() => {});
  } else if (pod.context) {
    if (pod.cookieRestore && pod.restoreSession) {
      await rememberCookies(pod).catch(() => log('临时登录状态未保存', pod.id));
    }
    await Promise.race([pod.context.close().catch(() => {}), sleep(6000, null, { ref: false })]);
  }
  await finalizeArtifacts(pod, reason);
  await Promise.all([pod.procs.wm, pod.procs.websockify, pod.procs.vnc].map(stopProc));
  await stopProc(pod.procs.xvfb);
  pod.state = 'closed';
  pods.delete(pod.id);
  if (pod.external) return;
  slotOwner.delete(pod.slot);
  // 匿名会话用完即删。站点和命名 profile 由 Chrome 持久化。
  await fsp.rm(pod.dir, { recursive: true, force: true }).catch(() => {});
  if (pod.profileKey && pod.context && !config.keepProfiles) {
    await fsp.rm(pod.profileDir, { recursive: true, force: true }).catch(() => {});
  }
  if (profileLocks.get(pod.profileDirName) === pod.id) profileLocks.delete(pod.profileDirName);
}

export async function closePod(id, reason = 'agent 主动关闭') {
  const pod = pods.get(id);
  if (!pod) throw new Error(`会话 ${id} 不存在`);
  if (pod.state === 'starting') throw new Error('会话正在启动，请稍后重试');
  if (pod.manual) throw Object.assign(new Error('人工已接管，请先交还控制权'), { status: 409 });
  if (pod.external) return detach(id, reason);
  await destroyPod(pod, reason);
  return { id, closed: true };
}

async function fileSize(p) {
  try {
    const st = await fsp.stat(p);
    return st.size;
  } catch {
    return 0;
  }
}

/** 收尾：把视频落到 artifacts 目录、写 meta.json，并按数量做保留策略 */
async function finalizeArtifacts(pod, reason) {
  const dir = pod.artifactsDir;
  const videos = [];
  try {
    await fsp.mkdir(dir, { recursive: true });
    // Playwright 的 video.saveAs 在 context 关闭后会失效，直接收 recordVideo.dir 里的成品
    const vdir = path.join(dir, 'video');
    const names = (await fsp.readdir(vdir).catch(() => [])).filter((n) => n.endsWith('.webm'));
    for (const [i, name] of names.entries()) {
      const target = path.join(dir, names.length === 1 ? 'video.webm' : `video-${i}.webm`);
      try {
        await fsp.rename(path.join(vdir, name), target).catch(async () => {
          await fsp.copyFile(path.join(vdir, name), target);
        });
        videos.push({ file: path.basename(target), bytes: await fileSize(target) });
      } catch (e) {
        log(`整理录像失败: ${e.message}`);
      }
    }
    await fsp.rm(vdir, { recursive: true, force: true }).catch(() => {});
  } catch (e) {
    log(`finalize 录像失败: ${e.message}`);
  }

  const traceFile = pod.tracePath && (await fileSize(pod.tracePath)) > 0 ? 'trace.zip' : null;
  const meta = {
    id: pod.id,
    label: pod.label,
    owner: pod.owner,
    profile: pod.profileKey || `slot-${pod.slot}`,
    started_at: new Date(pod.startedAt).toISOString(),
    ended_at: new Date().toISOString(),
    duration_s: Math.round((Date.now() - pod.startedAt) / 1000),
    close_reason: reason,
    last_url: pod.url,
    stats: pod.stats,
    video: videos,
    trace: traceFile,
    console_errors: pod.consoleLogs.filter((l) => l.type === 'error' || l.type === 'pageerror').slice(-30),
    network_issues: pod.netErrors.slice(-30),
    events: pod.events.slice(-80),
  };
  if (native && !pod.external) {
    // SSO callbacks often carry short-lived credentials in the query or fragment.
    const cleanUrl = raw => {
      try {
        const url = new URL(raw);
        return /^https?:$/.test(url.protocol) ? url.origin + url.pathname : url.protocol;
      } catch { return ''; }
    };
    meta.last_url = cleanUrl(meta.last_url);
    meta.network_issues = meta.network_issues.map(item => ({ ...item, url: cleanUrl(item.url) }));
    meta.console_errors = meta.console_errors.map(({ t, type, url }) => ({ t, type, url: cleanUrl(url) }));
    meta.events = meta.events.filter(e => e.kind !== 'pageerror').map(e =>
      ['goto', 'navigate', 'screenshot'].includes(e.kind) ? { ...e, text: cleanUrl(e.text) } : e);
  }
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 }).catch(() => {});
  pod.artifacts = {
    dir,
    video: videos.map((v) => v.file),
    trace: traceFile,
    meta: path.join(dir, 'meta.json'),
  };
  log(`会话归档 ${pod.id}: video=${videos.length} trace=${traceFile ? 'yes' : 'no'}`);
  await pruneArtifacts();
}

/**
 * 一站式打开：没给 cdp_url 就新建一个浏览器盒子并连上；给了就只连接外部浏览器。
 * 这是 MCP 生命周期工具的入口。
 */
export async function openBrowser({ siteUrl = null, restoreSession = true, label = null, owner = null, profileKey = null, ttlMinutes = null, cdpUrl = null, ignoreCertErrors = null } = {}) {
  if (cdpUrl && siteUrl != null) throw new RangeError('site_url 不能用于外部浏览器');
  if (cdpUrl) return attachExternal({ cdpUrl, label, owner, ttlMinutes });
  const pod = await createPod({ label, owner, siteUrl, restoreSession, profileKey, ttlMinutes, ignoreCertErrors });
  pod.attached = true;
  recordEvent(pod, 'attach', 'MCP 已连接');
  return pod;
}

/** 关闭：本服务起的浏览器 → 停进程并归档；外部浏览器 → 只断开连接 */
export async function closeSession(id, reason = 'agent 关闭') {
  const result = await closePod(id, reason);
  return result.detached ? result : { ...result, mode: 'managed' };
}

/** 启动一个浏览器盒子（超时按会话或默认配置回收） */
export async function startBrowser(opts = {}) {
  return createPod(opts);
}

/** 停止并回收一个浏览器盒子 */
export async function stopBrowser(id, reason = '调用方主动停止') {
  return closePod(id, reason);
}

/**
 * 连接一个“外面已经跑着”的浏览器（BYO / 另一个 agent 自己起的 Chrome）。
 * 只借用 CDP 端口，不动对方进程；断开时只断开连接，不杀浏览器。
 */
export async function attachExternal({ cdpUrl, label = null, owner = null, ttlMinutes = null }) {
  if (closing) throw new Error('服务正在关闭');
  if (!cdpUrl) throw new Error('需要 cdpUrl，例如 http://127.0.0.1:9222');
  let parsed;
  try {
    parsed = new URL(cdpUrl);
  } catch {
    throw new Error(`cdpUrl 不合法：${cdpUrl}`);
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('cdpUrl 必须是 http:// 或 https:// 开头');

  const dup = [...pods.values()].find((p) => p.external && p.cdpUrl === cdpUrl);
  if (dup) {
    if (dup.state !== 'ready') throw new Error('外部连接正在启动或关闭');
    dup.lastUsedAt = Date.now();
    return dup;
  }
  if (pods.size >= config.maxPods) {
    throw new Error(`连接数已达上限 ${config.maxPods}（PODS_MAX）`);
  }

  const id = `ext-${rand()}`;
  const pod = {
    id,
    slot: null,
    label: label || id,
    owner: owner || 'external',
    profileKey: null,
    display: null,
    vncPort: null,
    viewPort: null,
    cdpPort: null,
    cdpUrl,
    external: true,
    managed: false,
    // 外部浏览器的证书策略由对方进程决定，这里只做展示
    ignoreCertErrors: false,
    attached: true,
    state: 'starting',
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    idleTtlMs: idleTimeout(ttlMinutes),
    context: null,
    browser: null,
    activePage: null,
    url: 'about:blank',
    procs: {},
    events: [],
    consoleLogs: [],
    netErrors: [],
    chain: Promise.resolve(),
    stats: { ops: 0, screenshots: 0 },
    artifactsDir: path.join(config.dataDir, 'artifacts', id),
    startedAt: Date.now(),
    tracingActive: false,
    artifacts: null,
  };
  pods.set(id, pod);

  try {
    const { chromium } = await import('playwright');
    pod.browser = await chromium.connectOverCDP(cdpUrl);
    pod.context = pod.browser.contexts()[0] || (await pod.browser.newContext());
    pod.context.on('page', (page) => bindPageEvents(pod, page));
    for (const page of pod.context.pages()) bindPageEvents(pod, page);
    await fsp.mkdir(pod.artifactsDir, { recursive: true });
    if (config.recordTrace) {
      try {
        await pod.context.tracing.start({ screenshots: true, snapshots: true, sources: true, title: pod.label });
        pod.tracingActive = true;
      } catch (e) {
        log(`外部浏览器 tracing 启动失败: ${e.message}`);
      }
    }
    pod.state = 'ready';
    recordEvent(pod, 'attach', `已连接外部浏览器 ${cdpUrl}`);
    log(`已连接外部浏览器 ${cdpUrl} → ${id}`);
    return pod;
  } catch (err) {
    pod.state = 'error';
    await pod.browser?.close().catch(() => {});
    pods.delete(id);
    throw new Error(`连接 ${cdpUrl} 失败：${err.message}`);
  }
}

/**
 * 解除驱动：assistant 不再操作这个浏览器。
 * - managed（本服务起的）：浏览器继续跑，录像/trace 到 stop 时才归档；
 * - external（外部浏览器）：断开 CDP 并归档 trace，对方的浏览器不受影响。
 */
export async function detach(id, reason = '驱动断开（外部浏览器）') {
  const pod = getPod(id);
  if (pod.external) {
    await destroyPod(pod, reason);
    return { id, detached: true, browser_still_running: true, mode: 'external' };
  }
  pod.attached = false;
  recordEvent(pod, 'detach', '驱动已断开，浏览器仍由调用方持有');
  return { id, detached: true, browser_still_running: true, mode: 'managed' };
}

/** 显式回收：停掉闲置超过 N 分钟的浏览器（不影响正在执行的任务） */
export async function gcIdle(minutes) {
  const limitMs = Number(minutes) * 60_000;
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw new Error('需要 minutes > 0');
  const victims = [...pods.values()].filter((p) => p.state === 'ready' && !p.manual && !(p.driver?.until > Date.now()) && !p.pending && Date.now() - p.lastUsedAt > limitMs);
  await Promise.all(victims.map((pod) => destroyPod(pod, `显式回收：闲置超过 ${minutes} 分钟`)));
  return { stopped: victims.map((p) => p.id) };
}

export async function pruneArtifacts() {
  try {
    const root = path.join(config.dataDir, 'artifacts');
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    const dirs = [];
    for (const e of entries) {
      if (!e.isDirectory() || (pods.has(e.name) && !pods.get(e.name).artifacts)) continue;
      const st = await fsp.stat(path.join(root, e.name, 'meta.json')).catch(() => null);
      if (st) dirs.push({ name: e.name, mtime: st.mtimeMs });
    }
    dirs.sort((a, b) => b.mtime - a.mtime);
    for (const old of dirs.slice(config.artifactsKeep)) {
      await fsp.rm(path.join(root, old.name), { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

export async function listArtifacts(limit = 30, sessionId = null) {
  const root = path.join(config.dataDir, 'artifacts');
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || (sessionId && e.name !== sessionId)) continue;
    const metaPath = path.join(root, e.name, 'meta.json');
    try {
      const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      out.push({ ...meta, files: await artifactFiles(e.name) });
    } catch {
      /* 没有 meta 的目录跳过 */
    }
  }
  out.sort((a, b) => String(b.ended_at).localeCompare(String(a.ended_at)));
  return out.slice(0, limit);
}

export async function artifactFiles(id) {
  const dir = path.dirname(artifactPath(id, 'meta.json'));
  const names = await fsp.readdir(dir).catch(() => []);
  const files = [];
  for (const name of names) {
    if (name === 'meta.json' || name === 'video') continue;
    const bytes = await fileSize(path.join(dir, name));
    if (bytes > 0 || (bytes === 0 && name.startsWith('download-'))) files.push({ name, bytes });
  }
  return files;
}

export function artifactPath(id, name) {
  if (![id, name].every((part) => /^[\w-][\w.-]*$/.test(part))) throw new RangeError('非法路径');
  const p = path.join(config.dataDir, 'artifacts', id, name);
  if (!p.startsWith(path.join(config.dataDir, 'artifacts'))) throw new Error('非法路径');
  return p;
}

export function liveViewUrl(pod) {
  if (native && !pod.external) return `http://127.0.0.1:${env('LISTEN_PORT', '8787')}/live/${pod.id}`;
  if (!pod.liveReady || !running(pod.procs.vnc) || !running(pod.procs.websockify)) return null;
  return `http://${config.publicHost}:${pod.viewPort}/vnc.html?autoconnect=1&resize=remote&reconnect=1&reconnect_delay=1500`;
}

export function requestHandoff(pod, access) {
  if (!native || pod.external) throw new Error('自动暂停和交还只适用于本机托管会话');
  if (!pod.handoff) {
    pod.handoff = {
      session_id: pod.id, access, live_view_url: liveViewUrl(pod), requested_at: nowIso(),
      next: '立即通知用户打开实时链接接管，处理后点「交还给 Agent」。调用 browser_wait(until_resumed=true)，交还后重新快照并继续，勿重放已提交的操作。',
    };
    recordEvent(pod, 'handoff', access.message);
  }
  return pod.handoff;
}

// This wait must stay outside the action queue so it never blocks human input.
export async function waitForResume(pod, ms) {
  const deadline = Date.now() + Math.min(Math.max(ms, 0), 30000);
  while (pod.manual || pod.handoff) {
    if (pod.state !== 'ready') throw new Error('等待交还时会话已结束');
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await sleep(Math.min(left, 200));
  }
  return true;
}

export async function describePod(pod, { withEvents = 6 } = {}) {
  let title = '';
  try {
    const page = pod.context && pod.state === 'ready' ? activePage(pod) : null;
    if (page) title = await page.title();
  } catch {
    /* ignore */
  }
  const deadline = expiresAt(pod);
  return {
    id: pod.id,
    label: pod.label,
    owner: pod.owner,
    state: pod.state,
    slot: pod.slot,
    url: pod.url,
    title,
    created_at: new Date(pod.createdAt).toISOString(),
    last_used_at: new Date(pod.lastUsedAt).toISOString(),
    expires_at: deadline ? new Date(deadline).toISOString() : null,
    live_view_url: liveViewUrl(pod),
    manual: Boolean(pod.manual),
    handoff: pod.handoff || null,
    site_origin: pod.siteOrigin || null,
    session_restore: pod.cookieRestore || 'disabled',
    takeover: native && !pod.external,
    cdp_url: pod.external ? pod.cdpUrl : `http://127.0.0.1:${pod.cdpPort}`,
    mode: pod.external ? 'external' : 'managed',
    attached: !!pod.attached,
    ignore_cert_errors: pod.ignoreCertErrors === true,
    runtime: pod.external ? 'external' : native ? 'native' : 'xvfb',
    dashboard_url: `http://${config.publicHost}:${Number(env('LISTEN_PORT', '8787'))}/`,
    profile: pod.profileKey || `slot-${pod.slot}`,
    stats: pod.stats,
    recording: { video: !pod.external && config.recordVideo, trace: pod.tracingActive },
    events: pod.events.slice(-withEvents),
  };
}

export async function listPods() {
  return Promise.all([...pods.values()].map((p) => describePod(p)));
}

export async function captureJpeg(pod, { quality = 70, fullPage = false } = {}) {
  const page = activePage(pod);
  if (!page) throw new Error('会话里没有可用页面');
  const buf = await page.screenshot({ type: 'jpeg', quality, fullPage, timeout: 15_000 });
  pod.stats.screenshots += 1;
  return buf;
}

export async function capturePng(pod, { fullPage = false } = {}) {
  const page = activePage(pod);
  if (!page) throw new Error('会话里没有可用页面');
  const buf = await page.screenshot({ type: 'png', fullPage, timeout: 15_000 });
  pod.stats.screenshots += 1;
  return buf;
}

export function counts() {
  return { pods: pods.size, max: config.maxPods, instance: config.instanceName, runtime: native ? 'native' : 'xvfb' };
}

export async function sweepIdle(now = Date.now()) {
  for (const pod of [...pods.values()]) {
    const deadline = expiresAt(pod);
    if (deadline && now >= deadline) {
      await destroyPod(pod, '空闲超时自动回收');
    }
  }
}

export function startSweeper() {
  // 即使默认不回收，也要处理显式指定了 ttl_minutes 的会话。
  const timer = setInterval(() => {
    if (!closing) sweepIdle().catch((e) => log('sweep 出错', e.message));
  }, 15_000);
  timer.unref();
  return timer;
}

export async function shutdownAll() {
  closing = true;
  await Promise.all([...pods.values()].map((p) => destroyPod(p, '服务关闭').catch(() => {})));
  for (const cp of [...allProcs]) killProc(cp, 'SIGKILL');
}

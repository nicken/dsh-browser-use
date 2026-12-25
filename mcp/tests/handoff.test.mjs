import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

async function listen(t, handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('登录提示、看板接管、同一任务继续、复用登录与站点隔离', { timeout: 60000 }, async t => {
  let logins = 0;
  const fixture = (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/login' && req.method === 'POST') {
      logins++;
      res.writeHead(303, { 'Set-Cookie': 'demo=yes; HttpOnly; Path=/', Location: '/orders' });
      return res.end();
    }
    if (/^\/(401|403|429|502)$/.test(req.url)) {
      res.writeHead(Number(req.url.slice(1)), { 'Retry-After': '60' });
      return res.end('<h1>Blocked</h1>');
    }
    if (req.url === '/logout') {
      res.setHeader('Set-Cookie', 'demo=; Max-Age=0; HttpOnly; Path=/');
      return res.end('<h1>Logged out</h1>');
    }
    if (req.url === '/files') return res.end(`
      <input type=file hidden multiple id=pick onchange="const files=[...this.files]; this.value='';
        setTimeout(()=>out.textContent=files.map(f=>f.name).join(','),100)">
      <button onclick="pick.click()">选择</button><output id=out></output>
      <a href="${other}/file?signature=fake-download-token">下载</a>`);
    if (req.url === '/file?signature=fake-download-token') {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' });
      return res.end('文件验证');
    }
    if (req.url === '/work') return res.end(`<main>
      <button onclick="out.textContent='wrong'">查询</button>
      <button onclick="out.textContent='已完成'">查询</button>
      <input aria-label="单号">
      <h2 id=out>待处理</h2>
      <table>${'<tr><td>订单号</td><td>待审批</td></tr>'.repeat(150)}</table>
      </main>`);
    if (req.url === '/otp') return res.end('<input autocomplete="one-time-code">');
    if (req.headers.cookie === 'demo=yes') return res.end('<h1>订单列表</h1><a>登录记录</a><img src="/401"><input type=password hidden>');
    res.end('<title>登录</title><form action="/login" method="post"><input type=password autofocus><button>登录</button></form>');
  };
  const site = await listen(t, fixture);
  const other = await listen(t, fixture);
  const dataDir = mkdtempSync(join(tmpdir(), 'pods-handoff-'));
  const base = 'http://127.0.0.1:18997';
  const server = spawn(process.execPath, ['src/server.mjs', '--native'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, LISTEN_PORT: '18997', DATA_DIR: dataDir, CDP_PORT_BASE: '19500', MCP_TOKEN: '' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  t.after(async () => {
    if (server.exitCode === null && server.kill('SIGTERM')) await once(server, 'exit');
    rmSync(dataDir, { force: true, recursive: true });
  });
  for (let i = 0; i < 80; i++) {
    if (await fetch(base + '/healthz').then(r => r.ok, () => false)) break;
    await sleep(100);
  }
  const chrome = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
  t.after(() => chrome.close());
  const ui = await chrome.newPage();
  ui.setDefaultTimeout(8000);
  let id = 0, session_id;
  async function rpc(name, args = {}) {
    const response = await fetch(base + '/mcp', {
      method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
        params: { name, arguments: name === 'browser_open' ? args : { session_id, ...args } } }),
    });
    const { result } = await response.json();
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const open = async (site_url, args) => {
    const pod = await rpc('browser_open', { site_url, ...args });
    session_id = pod.id;
    return pod;
  };
  const go = url => rpc('browser_navigate', { url });
  await open(site + '/login');
  await assert.rejects(open(site), /占用/);
  const login = await go(site + '/orders?code=fake-sso-secret');
  assert.equal(login.access.kind, 'login_required');
  assert.equal(login.handoff.session_id, session_id);
  assert.equal((await rpc('browser_click', { selector: 'button' })).executed, false);
  assert.equal((await rpc('browser_wait', { until_resumed: true, ms: 50 })).resumed, false);
  assert.equal((await rpc('browser_upload', { selector: 'input', files: [{ name: 'a', text: 'test' }] })).executed, false);
  assert.equal((await rpc('browser_download', { selector: 'button' })).executed, false);
  assert.equal(logins, 0);
  await ui.goto(base);
  const alert = ui.locator('.attention');
  await alert.waitFor();
  assert.match(await alert.innerText(), /登录/);
  assert.equal(await alert.getAttribute('href'), login.handoff.live_view_url);
  // Exercise opt-in and deduplication entirely in this disposable test page.
  await ui.evaluate(() => {
    window.notices = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) { window.notices.push({ title, body: options.body }); }
    };
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await ui.waitForFunction(() => window.notices.length);
  await Promise.all([
    ui.waitForResponse(r => r.url() === base + '/api/sessions'),
    ui.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))),
  ]);
  const notices = await ui.evaluate(() => window.notices);
  assert.equal(notices.length, 1);
  assert.doesNotMatch(JSON.stringify(notices), /fake-sso-secret/);
  await ui.goto(login.handoff.live_view_url);
  await ui.waitForSelector('#take:enabled');
  await ui.click('#take');
  await ui.waitForSelector('body.manual');
  const waiting = rpc('browser_wait', { until_resumed: true, ms: 10000 });
  await ui.locator('#screen').click({ position: { x: 40, y: 14 } });
  await ui.keyboard.press('Enter');
  await ui.waitForFunction(() => document.querySelector('#last').textContent.includes('页面跳转') && document.querySelector('#url').textContent.endsWith('/orders'));
  await ui.click('#take');
  assert.equal((await waiting).resumed, true);
  assert.match((await rpc('browser_snapshot')).snapshot, /订单列表/);
  assert.equal(logins, 1);
  assert.equal((await rpc('browser_network')).issues.some(x => x.status === 401 && x.access.kind === 'login_required'), true);
  await rpc('browser_close');
  const meta = await fetch(base + '/api/artifacts/' + session_id + '/meta.json');
  assert.equal(meta.status, 200);
  assert.doesNotMatch(await meta.text(), /fake-sso-secret/);
  assert.equal((await open(site + '/orders')).session_restore, 'restored');
  assert.equal((await go(site)).access, undefined);
  assert.match((await rpc('browser_text')).text, /订单列表/);
  await go(site + '/work');
  const snap = args => rpc('browser_snapshot', args);
  const first = await snap({ incremental: true });
  assert.equal(first.mode, 'full');
  const buttons = [...first.snapshot.matchAll(/button "查询" \[ref=(@e\d+)\]/g)].map(m => m[1]);
  assert.equal(buttons.length, 2);
  const input = first.snapshot.match(/textbox "单号" \[ref=(@e\d+)\]/)[1];
  assert.equal((await snap({ incremental: true })).mode, 'unchanged');
  await rpc('browser_type', { ref: input, text_value: 'A001' });
  assert.equal((await rpc('browser_eval', { expression: 'document.querySelector("input").value' })).result, 'A001');
  const result = await rpc('browser_click', { ref: buttons[1], observe: true });
  assert.equal(result.observation.mode, 'delta');
  assert.match(result.observation.snapshot, /已完成/);
  assert.doesNotMatch(result.observation.snapshot, /wrong/);
  assert.ok(result.observation.snapshot.length < first.snapshot.length / 10);
  console.log('snapshot chars', first.snapshot.length, 'delta chars', result.observation.snapshot.length);
  await rpc('browser_eval', { expression: 'document.querySelector("button").replaceWith(document.querySelector("button").cloneNode(true));true' });
  await assert.rejects(rpc('browser_click', { ref: buttons[0] }), /失效/);
  assert.equal((await snap({ selector: 'main', incremental: true })).mode, 'full');
  await assert.rejects(rpc('browser_click', { ref: buttons[1] }), /失效/);
  const latest = await snap();
  const ref = latest.snapshot.match(/button "查询" \[ref=(@e\d+)\]/)[1];
  await go(site + '/work');
  await assert.rejects(rpc('browser_click', { ref }), /失效/);
  assert.equal((await snap({ incremental: true })).mode, 'full');
  await go(site + '/logout');
  await rpc('browser_close');
  assert.equal((await open(site)).session_restore, 'empty');
  assert.equal((await go(site + '/403')).access.kind, 'forbidden');
  assert.equal((await go(site + '/429')).access.retry_after, '60');
  assert.equal((await go(site + '/502')).access.kind, 'server_error');
  assert.equal((await go(site + '/otp')).handoff.access.kind, 'verification');
  // Handing back an unfinished verification must not let the Agent submit the form.
  const { live_view_url } = await rpc('browser_view');
  const key = crypto.randomUUID();
  for (const op of ['take', 'release']) {
    const response = await fetch(live_view_url + '/control', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-viewer': key }, body: JSON.stringify({ op }),
    });
    assert.equal(response.status, 200);
  }
  assert.equal((await rpc('browser_wait', { until_resumed: true })).resumed, false);
  await rpc('browser_close');
  await open(other, { auto_handoff: false });
  const isolated = await go(other);
  assert.equal(isolated.access.kind, 'login_required');
  assert.equal(isolated.handoff, undefined);
  assert.equal((await go(other + '/401')).access.kind, 'login_required');
  assert.equal((await rpc('browser_view', { request_help: true })).handoff.access.kind, 'manual');
  await rpc('browser_close');
  const { upload_dir } = await open(site, { auto_handoff: false });
  await go(site + '/files');
  writeFileSync(join(upload_dir, '样例.txt'), '文件验证');
  const selected = await rpc('browser_upload', {
    selector: '#pick', files: [{ name: '样例.txt' }, { name: 'a.bin', base64: 'AQI=' }],
  });
  assert.deepEqual(selected.files.map(f => f.bytes), [12, 2]);
  const ready = await rpc('browser_wait', { selector: '#out', text: '样例.txt,a.bin', observe: true });
  assert.match(ready.observation.snapshot, /样例.txt,a.bin/);
  assert.doesNotMatch(ready.observation.snapshot, /fake-download-token/);
  const button = ready.observation.snapshot.match(/button "选择" \[ref=(@e\d+)\]/)[1];
  const chosen = await rpc('browser_upload', { ref: button, chooser: true, files: [{ name: 'b.txt', text: '文件验证' }] });
  assert.equal(selected.files[0].sha256, chosen.files[0].sha256);
  await rpc('browser_wait', { text: 'b.txt' });
  await assert.rejects(rpc('browser_wait', { text: 'missing', timeout_ms: 150 }), /Timeout/);
  assert.equal((await rpc('browser_eval', { expression: 'Promise.resolve(42)' })).result, 42);
  const link = (await snap()).snapshot.match(/link "下载" \[ref=(@e\d+)\]/)[1];
  await assert.rejects(rpc('browser_download', { selector: '#out', timeout_ms: 350 }), /超时/);
  const saved = await rpc('browser_download', { ref: link });
  assert.equal(saved.filename, 'copy.txt');
  assert.equal(saved.sha256, chosen.files[0].sha256);
  assert.equal(readFileSync(saved.path, 'utf8'), '文件验证');
  assert.doesNotMatch(JSON.stringify(saved), /fake-download-token/);
  const again = await rpc('browser_download', { selector: 'a' });
  assert.notEqual(again.path, saved.path);
  await go('data:text/html,' + encodeURIComponent('<input type=password value="secret-example"><iframe srcdoc="<button onclick=\'this.textContent=123\'>Go</button>"></iframe>'));
  const frame = await snap();
  assert.doesNotMatch(frame.snapshot, /secret-example/);
  const inside = frame.snapshot.match(/button "Go" \[ref=(@e\d+)\]/)[1];
  const clicked = await rpc('browser_click', { ref: inside, observe: true });
  assert.match(clicked.observation.snapshot, /123/);
  await rpc('browser_close');
  assert.equal(existsSync(upload_dir), false);
  const archived = await fetch(base + saved.artifact);
  assert.match(archived.headers.get('content-disposition'), /attachment/);
  assert.equal(await archived.text(), '文件验证');
});

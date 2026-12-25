// Uses a running native server and two independent headless Chrome processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:8787';
let seq = 0;
async function rpc(name, args) {
  const response = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result } = await response.json();
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

test('原生实时画面、观察模式、互斥接管、中文输入与交还', { skip: process.env.DSH_LIVE_TEST !== '1' }, async () => {
  const chrome = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
  const ui = await chrome.newPage({ viewport: { width: 1200, height: 820 } });
  ui.setDefaultTimeout(7000);
  const errors = [];
  ui.on('pageerror', (err) => errors.push(err.message));
  const pod = await rpc('browser_open', { label: '订单查询 · 实时接管', ttl_minutes: 2 });
  const call = (name, args = {}) => rpc(name, { session_id: pod.id, ...args });
  const session = () => fetch(base + '/api/sessions/' + pod.id).then((res) => res.json());
  try {
    assert.equal(pod.runtime, 'native');
    await call('browser_navigate', { url: base + '/demo' });
    const coords = (await call('browser_eval', { expression: `['input','button'].map(s=>{
      const r=document.querySelector(s).getBoundingClientRect();
      return [(r.x+r.width/2)/innerWidth,(r.y+r.height/2)/innerHeight]
    })` })).result;
    const { live_view_url } = await call('browser_view');
    await ui.goto(live_view_url);
    await ui.waitForSelector('#take:enabled');
    const screen = ui.locator('#screen');
    const rect = await screen.boundingBox();
    const click = ([x,y]) => ui.mouse.click(rect.x + x*rect.width, rect.y + y*rect.height);
    const image = await ui.locator('#frame').getAttribute('src');
    await click(coords[1]);
    assert.match((await call('browser_text')).text, /等待输入/);
    await call('browser_type', { selector: '#orderNo', text_value: 'A1001' });
    await ui.waitForFunction((old) => document.querySelector('#frame').src !== old, image);
    await ui.click('#take');
    await ui.waitForSelector('body.manual');
    assert.equal((await session()).manual, true);
    const other = await fetch(live_view_url + '/control', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-viewer': crypto.randomUUID() },
      body: JSON.stringify({ op: 'take' }),
    });
    assert.equal(other.status, 409);
    await assert.rejects(call('browser_click', { selector: '#btn' }), /人工已接管/);
    await assert.rejects(call('browser_type', { selector:'#orderNo', text_value:'blocked' }), /人工已接管/);
    await assert.rejects(call('browser_close'), /人工已接管/);
    await click(coords[0]);
    await ui.keyboard.press('End');
    await ui.keyboard.insertText('中文');
    await click(coords[1]);
    await ui.waitForFunction((old) => document.querySelector('#frame').src !== old, image);
    await ui.click('#take');
    await ui.waitForSelector('body:not(.manual)');
    assert.equal((await session()).manual, false);
    assert.match((await call('browser_text')).text, /查询中… A1001中文/);
    await call('browser_type', { selector: '#orderNo', text_value: 'A1002' });
    assert.deepEqual(errors, []);
    if (process.env.LIVE_PREVIEW) await ui.screenshot({ path: process.env.LIVE_PREVIEW });
  } finally {
    if (await ui.locator('body.manual').count()) {
      await ui.click('#take');
      await ui.waitForSelector('body:not(.manual)');
    }
    await chrome.close();
    await call('browser_close');
  }
});

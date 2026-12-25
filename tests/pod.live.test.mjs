// Opt-in integration against the loopback service, using Compose or native Chrome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './harness.mjs';

const base = 'http://127.0.0.1:8787';

test('真实 Pod：DSH 插件驱动、只读看板、归档和录像分段读取', { skip: process.env.DSH_LIVE_TEST !== '1' }, async () => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    DSH_BROWSER_ENGINE: 'pod', DSH_BROWSER_POD_URL: base, DSH_BROWSER_POD_KEEP: '0',
    DSH_BROWSER_POD_TTL_MIN: '2', DSH_BROWSER_POD_PROFILE: '',
  });
  const h = await createHarness();
  let id;
  try {
    const open = await h.call('browser', { action: 'open', url: base + '/demo' });
    assert.ok(open.ok, JSON.stringify(open));
    assert.equal(open.mode, 'pod');
    id = open.pod.id;
    const observation = await h.call('browser', { action: 'observe' });
    assert.ok(observation.controls.some((c) => c.name.includes('查询')));
    const url = base + '/api/sessions/' + id;
    const info = await (await fetch(url)).json();
    assert.equal(Date.parse(info.expires_at) - Date.parse(info.last_used_at), 120000);
    assert.ok(info.live_view_url);
    if (info.runtime === 'native') {
      const viewer = crypto.randomUUID();
      const control = async (op) => fetch(info.live_view_url + '/control', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-viewer': viewer },
        body: JSON.stringify({ op }),
      });
      assert.ok((await control('take')).ok);
      try {
        for (const args of [{ action: 'observe' }, { action: 'open', url: base + '/demo' }, { action: 'session', op: 'close' }]) {
          const result = await h.call('browser', args);
          assert.equal(result.code, 'pod_paused', JSON.stringify(result));
        }
      } finally {
        assert.ok((await control('release')).ok);
      }
      assert.ok((await h.call('browser', { action: 'observe' })).ok);
    }
    const before = await (await fetch(url)).json();
    const image = await fetch(url + '/screenshot.jpg');
    assert.equal(image.status, 200);
    assert.ok((await image.arrayBuffer()).byteLength > 0);
    assert.equal((await (await fetch(url)).json()).last_used_at, before.last_used_at);
    const closed = await h.call('browser', { action: 'session', op: 'close' });
    assert.ok(closed.ok, JSON.stringify(closed));
    assert.equal((await fetch(url)).status, 404);
    const archive = base + '/api/artifacts/' + id + '/';
    const meta = await (await fetch(archive + 'meta.json')).json();
    assert.equal(meta.close_reason, 'closed from DSH browser_session');
    if (info.runtime === 'native') {
      assert.equal(meta.trace, info.recording.trace ? 'trace.zip' : null);
      if (!info.recording.video) {
        assert.deepEqual(meta.video, []);
        return;
      }
    } else {
      assert.equal(meta.trace, 'trace.zip');
    }
    assert.ok(meta.video[0].bytes > 8);
    const video = archive + meta.video[0].file;
    const tail = await fetch(video, { headers: { Range: 'bytes=-8' } });
    assert.equal(tail.status, 206);
    assert.equal((await tail.arrayBuffer()).byteLength, 8);
    assert.equal((await fetch(video, { headers: { Range: 'bytes=8-1' } })).status, 416);
  } finally {
    await h.call('browser', { action: 'session', op: 'close' });
    h.cleanup();
    process.env = saved;
  }
});

test('原生 Pod 已由看板关闭后，同一对话能重新打开独立会话', { skip: process.env.DSH_LIVE_TEST !== '1' }, async t => {
  const health = await (await fetch(base + '/healthz')).json();
  if (health.runtime !== 'native') return t.skip('仅原生模式使用 driver');
  const saved = { ...process.env };
  Object.assign(process.env, {
    DSH_BROWSER_ENGINE: 'pod', DSH_BROWSER_POD_URL: base, DSH_BROWSER_POD_KEEP: '0',
    DSH_BROWSER_POD_TTL_MIN: '2', DSH_BROWSER_POD_PROFILE: '',
  });
  const h = await createHarness();
  try {
    const open = () => h.call('browser', { action: 'open', url: base + '/demo' });
    const first = await open();
    assert.equal(first.ok, true);
    assert.equal((await fetch(base + '/api/sessions/' + first.pod.id + '/close', { method: 'POST' })).status, 200);
    const next = await open();
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.notEqual(first.pod.id, next.pod.id);
    assert.equal((await h.call('browser', { action: 'observe' })).ok, true);
  } finally {
    await h.call('browser', { action: 'session', op: 'close' });
    h.cleanup();
    process.env = saved;
  }
});

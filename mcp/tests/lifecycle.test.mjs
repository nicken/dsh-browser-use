import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as P from '../src/pods.mjs';

test('操作串行，异常不阻塞后续请求，队列清空后重新计算空闲时间', async () => {
  const pod = { state: 'ready', chain: Promise.resolve(), idleTtlMs: 1000, lastUsedAt: 123 };
  assert.equal(P.expiresAt(pod), 1123);
  const events = [];
  const first = P.withPod(pod, () => { events.push(1); throw new Error('expected'); });
  const second = P.withPod(pod, () => events.push(2));
  assert.equal(P.expiresAt(pod), null);
  await assert.rejects(first, /expected/);
  await second;
  assert.deepEqual(events, [1, 2]);
  assert.equal(pod.pending, 0);
  assert.equal(P.expiresAt(pod), pod.lastUsedAt + 1000);
  pod.manual = { until: Date.now() + 20000 };
  assert.equal(P.expiresAt(pod), null, '人工接管有效期间不应回收');
  pod.manual.until = Date.now() - 1;
  assert.ok(P.expiresAt(pod), '失联的人工窗口不能阻止空闲回收');
  assert.throws(() => P.withPod(pod, () => {}), /人工已接管/);
  pod.manual = null;
  pod.idleTtlMs = 0;
  assert.equal(P.expiresAt(pod), null);
  pod.state = 'closing';
  assert.throws(() => P.withPod(pod, () => {}), /关闭/);
});

test('无效 TTL 不占用槽位', async () => {
  await assert.rejects(P.createPod({ ttlMinutes: -1 }), /ttl_minutes/);
  assert.equal(P.counts().pods, 0);
});

test('外部会话重复关闭只断开一次，归档保留策略跳过录制中的目录', async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'pods-lifecycle-'));
  const old = { ...P.config };
  t.after(() => {
    Object.assign(P.config, old);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(P.config, { dataDir: dir, artifactsKeep: 1 });
  const live = join(dir, 'artifacts', 'live');
  fs.mkdirSync(live, { recursive: true });
  const id = 'ext-test';
  let disconnects = 0;
  const pod = {
    id, external: true, chain: Promise.resolve(), state: 'ready', procs: {},
    browser: { close: async () => { disconnects++; } },
    context: { close: async () => assert.fail('不能关闭外部上下文') },
    startedAt: Date.now(), artifactsDir: join(dir, 'artifacts', id),
    events: [], consoleLogs: [], netErrors: [],
  };
  await Promise.all([P.destroyPod(pod, 'first'), P.destroyPod(pod, 'second')]);
  assert.equal(disconnects, 1);
  assert.equal(pod.state, 'closed');
  assert.equal((await P.listArtifacts(1, id))[0].close_reason, 'first');
  assert.ok(fs.existsSync(live));
});

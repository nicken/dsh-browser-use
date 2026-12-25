import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observe, byRef, delta } from '../src/observations.mjs';
import { rememberCookies, restoreCookies } from '../src/session-cookies.mjs';
import { handleControl } from '../src/live.mjs';

test('增量快照支持插入、删除、分散编辑和无变化', () => {
  assert.equal(delta('abc', 'abc'), '');
  assert.equal(delta('x\nz', 'x\ny\nz'), '@@ L2 @@\n+ y');
  assert.equal(delta('x\ny\nz', 'x\nz'), '@@ L2 @@\n- y');
  assert.equal(delta('a\nb\nc\nd', 'A\nb\nC\nd'), '@@ L1 @@\n- a\n+ A\n@@ L3 @@\n- c\n+ C');
});

test('编号只指向当前元素，人工接管后不重复使用，快照不保留文本框内容', async () => {
  const page = {
    ariaSnapshot: async () => '- textbox [ref=e6]: private-value\n- button "查询" [ref=f1e3]',
    locator: selector => ({ selector, isVisible: async () => true }),
  };
  const pod = { state: 'ready', activePage: page, controlRevision: 0, events: [] };
  const snap = await observe(pod, page);
  assert.doesNotMatch(snap.snapshot, /private-value/);
  assert.doesNotMatch(pod.observation.text, /private-value/);
  assert.equal((await byRef(pod, page, '@e2')).selector, 'aria-ref=f1e3');
  await handleControl(pod, { op: 'take' }, 'a'.repeat(32));
  await handleControl(pod, { op: 'release' }, 'a'.repeat(32));
  await assert.rejects(byRef(pod, page, '@e2'), /失效/);
  const next = await observe(pod, page, { incremental: true });
  assert.equal(next.mode, 'full');
  assert.match(next.snapshot, /@e4/);
  await assert.rejects(byRef(pod, page, '@e2'), /失效/);
});

test('快照截断后明确标记并回退全量，不能把未显示的变化误报为无变化', async () => {
  const page = { ariaSnapshot: async () => '- heading "title"\n' + 'x'.repeat(60001) };
  const pod = { activePage: page };
  assert.equal((await observe(pod, page)).truncated, true);
  assert.equal((await observe(pod, page, { incremental: true })).mode, 'full');
});

test('只复用匹配站点的非分区临时 Cookie，不延长原始过期时间', async () => {
  let restored;
  const cookie = { name: 'mock', value: 'example', domain: 'a.example.test', expires: -1 };
  const context = {
    cookies: async () => [cookie, { ...cookie, expires: 1234 }, { ...cookie, domain: 'b.example.test' },
      { ...cookie, domain: '.fakeexample.test' }, { ...cookie, partitionKey: 'https://other.test' }],
    addCookies: async items => { restored = items; },
  };
  const pod = { context, siteOrigin: 'https://a.example.test', restoreSession: true };
  await rememberCookies(pod, 0);
  assert.equal(await restoreCookies({ ...pod, siteOrigin: 'https://a.example.test:8080' }, 1), 'empty');
  assert.equal(await restoreCookies(pod, 1000), 'restored');
  assert.deepEqual(restored, [cookie]);
  await rememberCookies(pod, 2000);
  assert.equal(await restoreCookies(pod, 3600001), 'empty');
});

test('关闭恢复会清除临时缓存，未交还或未登录完成不保存', async () => {
  const pod = { context: { cookies: async () => [{ domain: 'test.invalid', expires: -1 }] },
    siteOrigin: 'https://test.invalid', restoreSession: true };
  await rememberCookies(pod);
  assert.equal(await restoreCookies({ ...pod, restoreSession: false }), 'disabled');
  await rememberCookies({ ...pod, manual: {} });
  await rememberCookies({ ...pod, handoff: {} });
  assert.equal(await restoreCookies(pod), 'empty');
});

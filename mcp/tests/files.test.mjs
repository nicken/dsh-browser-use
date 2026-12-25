import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, truncateSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareFiles, uploadDir } from '../src/files.mjs';
import { observe } from '../src/observations.mjs';
import { redactUrlSecrets } from '../src/access.mjs';

test('上传只读取当前会话暂存的普通文件，拒绝目录、路径、链接和超限文件', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pods-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pod = { dir };
  const root = uploadDir(pod);
  mkdirSync(root);
  const outside = join(dir, 'outside');
  writeFileSync(outside, 'private');
  symlinkSync(outside, join(root, 'soft'));
  linkSync(outside, join(root, 'hard'));
  mkdirSync(join(root, 'folder'));
  for (const name of ['.', '..', '../outside', '..\\outside', outside, 'soft', 'hard', 'folder', 'missing']) {
    await assert.rejects(prepareFiles(pod, [{ name }]), /文件|路径|链接/);
  }
  await assert.rejects(prepareFiles(pod, [{ name: 'a', text: 'x', base64: '' }]), /只能选一个/);
  await assert.rejects(prepareFiles(pod, [{ name: 'a', base64: '%%' }]), /Base64/);
  writeFileSync(join(root, 'large'), '');
  truncateSync(join(root, 'large'), 16 * 1024 * 1024);
  await assert.rejects(prepareFiles(pod, [{ name: 'a', text: 'x' }, { name: 'large' }]), /上限/);
});

test('快照先移除签名再比较，签名轮换不产生增量', async () => {
  let token = 'secret1';
  const page = { ariaSnapshot: async () =>
    '- link "下载" [ref=e1]\n  - /url: /download?signature=' + token + '&mode=download' };
  const pod = { activePage: page };
  const first = await observe(pod, page);
  assert.doesNotMatch(first.snapshot, /secret1/);
  assert.match(first.snapshot, /mode=download/);
  assert.match(first.snapshot, /@e1/);
  token = 'secret2';
  assert.equal((await observe(pod, page, { incremental: true })).mode, 'unchanged');
  assert.doesNotMatch(pod.observation.text, /secret/);
  assert.doesNotMatch(redactUrlSecrets('x?code=abc&X-Amz-Signature=def#access_token=ghi'), /abc|def|ghi/);
});

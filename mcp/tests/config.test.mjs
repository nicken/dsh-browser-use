/**
 * 配置单元测试：环境变量 → config 快照。
 *
 * 这些测试不启动浏览器，只验证「env 在模块加载时被正确解析」。
 * 证书行为见 cert-ignore.test.mjs。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const podsModule = path.join(here, '..', 'src', 'pods.mjs');

function childConfig(env) {
  const script = `import(${JSON.stringify(podsModule)}).then((m) => console.log(JSON.stringify(m.config)))`;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('IGNORE_CERT_ERRORS 默认关闭', () => {
  const config = childConfig({ IGNORE_CERT_ERRORS: '' });
  assert.equal(config.ignoreCertErrors, false);
});

test('IGNORE_CERT_ERRORS=1 打开证书忽略', () => {
  const config = childConfig({ IGNORE_CERT_ERRORS: '1' });
  assert.equal(config.ignoreCertErrors, true);
});

test('PODS_MAX / POD_IDLE_TTL_MIN 解析为数字', () => {
  const config = childConfig({ PODS_MAX: '3', POD_IDLE_TTL_MIN: '7' });
  assert.equal(config.maxPods, 3);
  assert.equal(config.idleTtlMs, 7 * 60_000);
});

test('原生模式使用本机 Chrome，默认关闭虚拟桌面和录制', () => {
  const config = childConfig({
    BROWSER_RUNTIME: 'native', DATA_DIR: '', BROWSER_CHANNEL: '', VNC_ENABLED: '1',
    RECORD_VIDEO: '', RECORD_TRACE: '', NATIVE_HEADLESS: '', MCP_DRIVER_TOOLS: '',
    PODS_MAX: '', POD_IDLE_TTL_MIN: '',
  });
  assert.equal(config.native, true);
  assert.equal(config.headless, true);
  assert.equal(config.driverTools, true);
  assert.equal(config.browserChannel, 'chrome');
  assert.equal(config.vncEnabled, false);
  assert.equal(config.recordVideo, false);
  assert.equal(config.recordTrace, false);
  assert.equal(config.dataDir, path.resolve(here, '../data/native'));
  assert.equal(config.idleTtlMs, 900000);
  assert.equal(config.maxPods, 3);
});

test('原生模式可以按需开启窗口和 Trace，容器默认配置独立', () => {
  const visible = childConfig({ BROWSER_RUNTIME: 'native', NATIVE_HEADLESS: '0', RECORD_TRACE: '1' });
  assert.equal(visible.headless, false);
  assert.equal(visible.recordTrace, true);
  const container = childConfig({ BROWSER_RUNTIME: '', DATA_DIR: '', VNC_ENABLED: '', RECORD_VIDEO: '' });
  assert.equal(container.native, false);
  assert.equal(container.dataDir, '/data');
  assert.equal(container.vncEnabled, true);
  assert.equal(container.recordVideo, true);
});

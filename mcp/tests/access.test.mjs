import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, navigationIssue, siteProfile } from '../src/access.mjs';
import { withPod } from '../src/pods.mjs';

test('按入口 origin 复用目录，拒绝本地文件和 URL 凭据', () => {
  const a = siteProfile('https://EXAMPLE.org:443/login?token=secret');
  assert.deepEqual(a, siteProfile('https://example.org/orders#me'));
  assert.notEqual(a.key, siteProfile('http://example.org').key);
  assert.notEqual(a.key, siteProfile('https://example.org:8080').key);
  for (const bad of ['file:///etc', 'https://user:pass@example.org', '', 'data:text/plain,test']) {
    assert.throws(() => siteProfile(bad), /site_url/);
  }
});

test('区分权限、登录、验证、限流、证书和网络故障', () => {
  assert.equal(classify({ status: 200 }), null);
  assert.equal(classify({ status: 401 }).kind, 'login_required');
  assert.equal(classify({ status: 403 }).needs_human, false);
  assert.equal(classify({ status: 403, verification: true }).kind, 'verification');
  assert.equal(classify({ status: 429, login: true }).kind, 'rate_limited');
  assert.equal(classify({ status: 502 }).kind, 'server_error');
  assert.equal(navigationIssue('net::ERR_CERT_AUTHORITY_INVALID').kind, 'certificate');
  assert.equal(navigationIssue('net::ERR_NAME_NOT_RESOLVED').kind, 'dns');
  assert.equal(navigationIssue('net::ERR_CONNECTION_REFUSED').kind, 'connection');
  assert.equal(navigationIssue('page.goto: Timeout 2000ms').kind, 'timeout');
});

test('发出请求时同时拦住已经排队的自动操作', async () => {
  const pod = { state: 'ready', chain: Promise.resolve() };
  const first = withPod(pod, () => { pod.handoff = { session_id: 'test' }; });
  const queued = withPod(pod, () => assert.fail('不应执行'));
  await first;
  await assert.rejects(queued, /等待人工接管/);
  assert.equal(pod.pending, 0);
});

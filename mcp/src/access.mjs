import { createHash } from 'node:crypto';

// Scrub URL parameters before truncation, diffing or persistence. Leave the
// actual browser link intact so a ref still clicks the original signed URL.
export function redactUrlSecrets(value) {
  return String(value).replace(/((?:[?&#]|&amp;)(?:signature|sig|token|access_token|id_token|refresh_token|code|api[_-]?key|x-(?:amz|goog)-(?:signature|credential|security-token))=)[^&#\s"'<>]+/gi, '$1[redacted]');
}

// Only the entry origin selects a profile. SSO redirects must stay in that same browser.
export function siteProfile(siteUrl) {
  let url;
  try { url = new URL(siteUrl); } catch { /* invalid origin below */ }
  if (typeof siteUrl !== 'string' || !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new RangeError('site_url 需要不含账号密码的完整 HTTP(S) 地址');
  }
  return { origin: url.origin, key: createHash('sha256').update(url.origin).digest('hex') };
}

const messages = {
  login_required: '需要登录或登录已失效，请在实时画面完成登录。',
  verification: '页面要求额外验证，请在实时画面完成验证。',
  forbidden: '网站拒绝访问，请核对账号权限和内网访问策略。仅凭 403 无法确定具体原因。',
  rate_limited: '请求频率受限，请等待后再试，避免连续重试。',
  server_error: '目标服务或网关异常，请检查服务状态。',
  certificate: '证书校验失败，请检查站点证书和信任链。',
  dns: '域名解析失败，请检查内网 DNS 和 VPN。',
  timeout: '页面加载超时，请检查网络和目标服务。',
  connection: '无法连接，请检查地址、端口和内网连接。',
};

function issue(kind, extra = {}) {
  return { kind, message: messages[kind], needs_human: ['login_required', 'verification'].includes(kind), ...extra };
}

export function navigationIssue(error) {
  const message = String(error?.message || error);
  if (/ERR_CERT|certificate|CERT_/i.test(message)) return issue('certificate');
  if (/ERR_NAME_NOT_RESOLVED|ERR_DNS_/i.test(message)) return issue('dns');
  if (/timeout|TIMED_OUT/i.test(message)) return issue('timeout');
  if (/ERR_CONNECTION_|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE|ERR_PROXY_CONNECTION/i.test(message)) return issue('connection');
  return null;
}

export function classify({ status, retryAfter, login, verification }) {
  if (status === 429) return issue('rate_limited', { retry_after: retryAfter || null });
  if (status >= 500) return issue('server_error');
  if (verification) return issue('verification');
  if (status === 401 || login) return issue('login_required');
  if (status === 403) return issue('forbidden');
  return null;
}

const documents = new WeakMap();
export function trackDocument(page, res) {
  if (res.request().resourceType() !== 'document' || res.frame() !== page.mainFrame()) return;
  const status = res.status();
  if (status < 400) documents.delete(page);
  else documents.set(page, { status, url: res.url(), retryAfter: res.headers()['retry-after'] });
}

// Avoid treating a failed favicon, hidden form or a "登录" link as a blocked page.
// Only return flags from the DOM, never input values or verification codes.
export async function inspectAccess(page) {
  if (!page || !/^https?:/i.test(page.url())) return null;
  const flags = await page.evaluate(() => {
    const visible = (selector) => Array.from(document.querySelectorAll(selector)).some(el =>
      el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
    const heading = document.querySelector('h1,h2,[role=heading]')?.textContent?.trim() || '';
    const login = /^(扫码登录|请扫码登录|使用.+扫码登录|scan (the )?qr code to (log|sign) in)/i.test(heading) ||
      visible('input[type=password],input[autocomplete=current-password]') &&
      (visible('input[autocomplete=username],input[type=email],input[name=username i]') ||
        /login|sign[ -]?in|登录|登陆/i.test([location.pathname, document.title, heading, document.querySelector('form button,button[type=submit]')?.innerText].join(' ')));
    const verification = visible('input[autocomplete=one-time-code],input[name=captcha i],input[name=otp i],iframe[title*="captcha" i]') ||
      /^(人机验证|安全验证|请完成验证|双重验证|verify you are human|two.factor authentication)/i.test(heading);
    return { login, verification };
  }).catch(() => ({})); // A navigation may have just replaced the document.
  const doc = documents.get(page);
  const current = doc && doc.url.split('#')[0] === page.url().split('#')[0] ? doc : {};
  const access = classify({ ...current, ...flags });
  if (access && current.status) access.status = current.status;
  return access;
}

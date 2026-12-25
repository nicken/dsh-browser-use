// Chrome persists the rest of the profile. Keep only short-lived, first-party
// session cookies in process memory between two cleanly closed site sessions.
const sites = new Map();
const MAX_SITES = 16;
const TTL = 60 * 60_000;

function forget(origin) {
  clearTimeout(sites.get(origin)?.timer);
  sites.delete(origin);
}

export async function restoreCookies(pod, now = Date.now()) {
  const origin = pod.siteOrigin;
  const entry = sites.get(origin);
  forget(origin); // consume once, including opt-out and failed restores
  if (!pod.restoreSession) return 'disabled';
  if (!entry || entry.deadline <= now) return 'empty';
  try {
    await pod.context.addCookies(entry.cookies);
    pod.cookieDeadline = entry.deadline;
    return 'restored';
  } catch {
    return 'failed'; // no cookie values or exception text in logs or tool results
  }
}

export async function rememberCookies(pod, now = Date.now()) {
  if (!pod.restoreSession || !pod.context || pod.handoff || pod.manual) return;
  const origin = pod.siteOrigin;
  const deadline = pod.cookieDeadline ?? now + TTL;
  if (deadline <= now) return;
  const { hostname, protocol } = new URL(origin);
  const cookies = (await pod.context.cookies()).filter(c => {
    const matches = c.domain === hostname || (c.domain.startsWith('.') &&
      (hostname === c.domain.slice(1) || hostname.endsWith(c.domain)));
    return matches && c.expires === -1 && !c.partitionKey && (!c.secure || protocol === 'https:');
  });
  if (!cookies.length || cookies.length > 64) return;
  if (sites.size >= MAX_SITES) forget(sites.keys().next().value);
  const timer = setTimeout(() => forget(origin), deadline - now);
  timer.unref();
  sites.set(origin, { cookies, deadline, timer });
}

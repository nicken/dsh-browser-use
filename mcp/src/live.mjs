// One CDP screencast per viewed session, including when several viewers are open.
import { activePage, recordEvent, withPod } from './pods.mjs';

function conflict(message) {
  throw Object.assign(new Error(message), { status: 409 });
}

export function liveStream(pod, res) {
  if (!pod.feed) pod.feed = createFeed(pod);
  const feed = pod.feed;
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-store',
    'x-accel-buffering': 'no', 'cross-origin-resource-policy': 'same-origin',
  });
  res.write('retry: 1000\n\n');
  feed.clients.add(res);
  if (feed.frame) res.write(feed.frame);
  res.on('close', () => {
    feed.clients.delete(res);
    if (!feed.clients.size) feed.stop();
  });
  feed.update();
}

function createFeed(pod) {
  let page, session, updating = false, stopped = false, last = 0, pending, timer;
  const clients = new Set();
  const broadcast = (data) => {
    for (const client of clients) {
      if (!client.destroyed && !client.writableNeedDrain) client.write(data);
    }
  };
  const flush = () => {
    timer = null;
    if (!pending || stopped) return;
    last = Date.now();
    feed.frame = 'event: frame\ndata: ' + JSON.stringify({ image: pending, target: feed.target }) + '\n\n';
    pending = null;
    broadcast(feed.frame);
  };
  async function disconnect() {
    const old = session;
    session = null;
    clearTimeout(timer);
    timer = pending = feed.frame = null;
    if (old) {
      await old.send('Page.stopScreencast').catch(() => {});
      await old.detach().catch(() => {});
    }
  }
  async function update() {
    if (stopped || updating) return;
    if (pod.state !== 'ready') return feed.stop();
    const next = activePage(pod);
    if (page === next && session) return;
    updating = true;
    try {
      await disconnect();
      if (!next || stopped) return;
      page = next;
      const cdp = await pod.context.newCDPSession(next);
      if (stopped) return await cdp.detach().catch(() => {});
      session = cdp;
      feed.target = ++pod.frameTarget;
      feed.page = page;
      cdp.on('Page.screencastFrame', ({ sessionId, data }) => {
        cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
        if (stopped || session !== cdp) return;
        pending = data;
        // Keep the latest changed frame, including the last one after typing stops.
        if (!timer) timer = setTimeout(flush, Math.max(0, 83 - (Date.now() - last)));
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 76, maxWidth: 1440, maxHeight: 1000 });
    } catch {
      await disconnect();
    } finally {
      updating = false;
    }
  }
  const watch = setInterval(update, 350);
  const heartbeat = setInterval(() => broadcast(': ping\n\n'), 8000);
  const feed = {
    clients, update,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(watch);
      clearInterval(heartbeat);
      if (pod.feed === feed) pod.feed = null;
      for (const client of clients) client.end();
      void disconnect();
    },
  };
  return feed;
}

// Control requests use a per-viewer secret, never sent in a URL or exposed by session listings.
export async function handleControl(pod, body, key) {
  if (pod.state !== 'ready') conflict('会话未就绪');
  if (!/^[a-zA-Z0-9-]{24,80}$/.test(key || '')) throw new RangeError('缺少控制标识');
  const now = Date.now();
  const owner = pod.manual?.until > now ? pod.manual.key : null;
  if (body.op === 'take') {
    if (owner && owner !== key) conflict('另一个窗口正在接管');
    if (pod.driver?.until > now || pod.pending) conflict('有操作正在执行，请稍后重试');
    if (!pod.manual) {
      pod.controlRevision++;
      pod.observation = null;
      recordEvent(pod, 'takeover', '人工接管，自动操作暂停');
    }
    pod.manual = { key, until: now + 20000 };
  } else {
    if (owner !== key) conflict('请先接管或重新获取控制权');
    if (body.op === 'release') {
      if (pod.pending) conflict('正在执行输入，请稍后重试');
      pod.manual = null;
      pod.handoff = null;
      recordEvent(pod, 'resume', '人工交还，允许自动操作');
    } else if (body.op === 'input') {
      const feed = pod.feed;
      if (!feed || feed.target !== body.target || feed.page !== activePage(pod)) conflict('页面已切换，请等待画面更新');
      const control = pod.manual;
      await withPod(pod, async () => {
        if (feed.page !== activePage(pod) || pod.manual !== control) conflict('页面或控制权已变更');
        await input(feed.page, body);
      }, control);
    } else if (body.op !== 'heartbeat') throw new RangeError('未知操作');
  }
  if (pod.manual) pod.manual.until = Date.now() + 20000;
  pod.lastUsedAt = Date.now();
  return { manual: !!pod.manual };
}

// DSH drives its managed pod over CDP. Reserve it for the duration of a tool call.
export function driver(pod, body) {
  if (pod.state !== 'ready' || pod.manual) conflict('人工已接管或会话未就绪');
  if (body.op === 'begin') {
    if (pod.handoff) conflict('等待人工接管，请先在实时页面处理并交还');
    if (pod.driver?.until > Date.now() || pod.pending) conflict('会话正在执行其他操作');
    pod.observation = null;
    pod.driver = { id: crypto.randomUUID(), until: Date.now() + 60000 };
  } else {
    if (!pod.driver || body.id !== pod.driver.id) conflict('操作已过期');
    if (body.op === 'end') pod.driver = null;
    else if (body.op === 'heartbeat') pod.driver.until = Date.now() + 60000;
    else throw new RangeError('未知操作');
  }
  pod.lastUsedAt = Date.now();
  return { id: pod.driver?.id, revision: pod.controlRevision };
}

async function input(page, body) {
  const { kind, x, y, text, key, dx, dy } = body;
  if (kind === 'text' && typeof text === 'string' && text.length <= 8192) return page.keyboard.insertText(text);
  if (kind === 'key' && /^(Shift\+)?(Tab|Enter|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|PageUp|PageDown|Home|End)$|^(Meta|Control)\+a$/.test(key)) {
    return page.keyboard.press(key);
  }
  if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) throw new RangeError('坐标无效');
  const { width, height } = page.viewportSize();
  const px = Math.min(width - 1, x * width), py = Math.min(height - 1, y * height);
  if (kind === 'click') return page.mouse.click(px, py, { clickCount: body.count === 2 ? 2 : 1 });
  if (kind === 'move') return page.mouse.move(px, py);
  if (kind === 'wheel' && [dx, dy].every(Number.isFinite)) {
    await page.mouse.move(px, py);
    return page.mouse.wheel(dx, dy);
  }
  throw new RangeError('不支持的输入');
}

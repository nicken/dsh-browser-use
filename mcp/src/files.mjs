import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const uploadDir = pod => path.resolve(pod.dir, 'uploads');
const maxUpload = 16 * 1024 * 1024;
const digest = buffer => createHash('sha256').update(buffer).digest('hex');

// Accept leaf names only. Read a bounded buffer from the same descriptor we checked,
// never give the browser a caller-supplied host path.
async function staged(pod, name, remaining) {
  const file = await open(path.join(uploadDir(pod), name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) throw new Error('请把普通文件放到本会话 upload_dir 中，只传文件名');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('只接受普通文件，不支持链接');
    if (info.size > remaining) throw new Error('单次上传总大小上限 16 MiB');
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) throw new Error('暂存文件已变化，请重新选择');
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await file.close();
  }
}

export async function prepareFiles(pod, files) {
  const inputs = [];
  let remaining = maxUpload;
  for (const { name, text, base64, mime_type } of files) {
    if (!name || /[/\\:\x00-\x1f\x7f]/.test(name) || /^\.+$/.test(name) || Buffer.byteLength(name) > 255)
      throw new Error('文件名无效，不允许路径');
    if (text != null && base64 != null) throw new Error('text 和 base64 只能选一个');
    let buffer;
    if (base64 != null) {
      buffer = Buffer.from(base64, 'base64');
      if (buffer.toString('base64') !== base64) throw new Error('需要标准 Base64，不含 data: 前缀');
    } else if (text != null) buffer = Buffer.from(text);
    else buffer = await staged(pod, name, remaining);
    remaining -= buffer.length;
    if (remaining < 0) throw new Error('单次上传总大小上限 16 MiB');
    inputs.push({ name, buffer, mimeType: mime_type || (text != null ? 'text/plain' : undefined) });
  }
  return inputs;
}

// Arm before clicking. Remove the waiter immediately if the click fails.
async function triggered(page, locator, event, timeout) {
  const abort = new AbortController();
  try {
    const [value] = await Promise.all([
      page.waitForEvent(event, { timeout, signal: abort.signal }),
      locator.click({ timeout }),
    ]);
    return value;
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    throw new Error(event === 'download'
      ? '点击或等待下载超时，请先核对页面和 browser_network，勿重复提交'
      : '点击或等待文件选择器超时，请检查按钮或直接定位 input[type=file]');
  } finally {
    abort.abort();
  }
}

export async function upload(pod, page, locator, files, chooser, timeout) {
  const inputs = await prepareFiles(pod, files);
  const options = { timeout };
  if (chooser) {
    const picker = await triggered(page, locator, 'filechooser', timeout);
    await picker.setFiles(inputs, options);
  } else {
    await locator.setInputFiles(inputs, options);
  }
  return { selected: true, files: inputs.map(({ name, buffer }) =>
    ({ name, bytes: buffer.length, sha256: digest(buffer) })) };
}

export async function download(pod, page, locator, timeout) {
  if ((pod.savedDownloads ?? 0) >= 10) throw new Error('本次会话已保存 10 个下载文件');
  const event = await triggered(page, locator, 'download', timeout);
  const name = 'download-' + randomUUID() + '.bin';
  const target = path.resolve(pod.artifactsDir, name);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    event.cancel().catch(() => {});
  }, timeout);
  try {
    const source = await event.path();
    clearTimeout(timer);
    const { size } = await stat(source);
    if (size > 64 * 1024 * 1024) throw new Error('下载超过 64 MiB，未归档');
    const hash = createHash('sha256');
    const stream = createReadStream(source);
    stream.on('data', chunk => hash.update(chunk));
    await pipeline(stream, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
    pod.savedDownloads = (pod.savedDownloads ?? 0) + 1;
    return {
      downloaded: true, filename: event.suggestedFilename(), bytes: size, sha256: hash.digest('hex'),
      path: target, artifact: '/api/artifacts/' + pod.id + '/' + name,
    };
  } catch (err) {
    if (err.code !== 'EEXIST') await unlink(target).catch(() => {});
    if (timedOut) throw new Error('文件传输超时，已请求取消下载');
    throw err;
  } finally {
    clearTimeout(timer);
    await event.delete().catch(() => {});
  }
}

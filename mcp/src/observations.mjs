import { redactUrlSecrets } from './access.mjs';

// Keep a single bounded baseline per session. Never look up a ref by DOM index
// or accessible name: two identical "approve" buttons can belong to different rows.
const LIMIT = 60000;
const action = /^ *- (?:button|link|textbox|searchbox|combobox|checkbox|radio|switch|slider|spinbutton|option|listbox|menuitem(?:checkbox|radio)?|tab|treeitem|gridcell|scrollbar)\b/;
const marker = / \[ref=((?:f\d+)?e\d+)\](?= \[cursor=pointer\]|:|$)/;

function numberedTree(raw, pod, previous) {
  const refs = new Map();
  const tree = [];
  let size = 0;
  for (let line of redactUrlSecrets(raw).split('\n')) {
    // AI snapshots can include a password as a textbox value. Avoid storing
    // editable values in either the result or the diff baseline.
    if (/^ *- (textbox|searchbox)\b/.test(line))
      line = line.replace(/( \[ref=(?:f\d+)?e\d+\](?: \[cursor=pointer\])?): .+$/, '$1');
    const id = line.match(marker)?.[1];
    let ref;
    if (id) {
      if (action.test(line) || line.includes('[cursor=pointer]')) {
        ref = previous?.refs.get(id) ?? 'e' + (++pod.refCounter);
        line = line.replace(marker, ' [ref=@' + ref + ']');
      } else {
        line = line.replace(marker, '');
      }
    }
    size += line.length + 1;
    if (size > LIMIT + 1) return { text: tree.join('\n'), refs, truncated: true };
    tree.push(line);
    if (ref) refs.set(id, ref);
  }
  return { text: tree.join('\n'), refs, truncated: false };
}

// Linear diff. Align common edges, and split separated edits when row counts match.
export function delta(before, after) {
  if (before === after) return '';
  const a = before.split('\n'), b = after.split('\n');
  let start = 0, end = a.length, stop = b.length;
  while (start < end && a[start] === b[start]) start++;
  while (end > start && stop > start && a[end-1] === b[stop-1]) { end--; stop--; }
  const lines = [];
  while (start < end || start < stop) {
    let i = end, j = stop;
    if (end === stop) {
      i = start;
      while (i < end && a[i] !== b[i]) i++;
      j = i;
    }
    lines.push('@@ L' + (start + 1) + ' @@');
    for (let k = start; k < i; k++) lines.push('- ' + a[k]);
    for (let k = start; k < j; k++) lines.push('+ ' + b[k]);
    if (end !== stop) break;
    start = i;
    while (start < end && a[start] === b[start]) start++;
  }
  return lines.join('\n');
}

export async function observe(pod, page, { selector, incremental = false } = {}) {
  const prior = pod.observation;
  const previous = prior?.page === page && prior.selector === selector ? prior : null;
  const target = selector ? page.locator(selector) : page;
  const raw = await target.ariaSnapshot({ mode: 'ai', timeout: 5000 });
  if (pod.activePage !== page || pod.observation !== prior) throw new Error('页面已切换，请重新 browser_snapshot');
  pod.refCounter ??= 0;
  const current = numberedTree(raw, pod, previous);
  const id = (pod.snapshotCounter ?? 0) + 1;
  pod.snapshotCounter = id;
  pod.observation = { ...current, page, selector, id };
  const result = { snapshot_id: id, mode: 'full', snapshot: current.text, truncated: current.truncated };
  if (incremental && previous && !previous.truncated && !current.truncated) {
    const diff = delta(previous.text, current.text);
    if (!diff || diff.length < current.text.length) {
      result.mode = diff ? 'delta' : 'unchanged';
      result.base_id = previous.id;
      result.snapshot = diff;
    }
  }
  return result;
}

export async function byRef(pod, page, value) {
  const view = pod.observation;
  const ref = value.replace(/^@/, '');
  const entry = view?.page === page && [...view.refs].find(([, name]) => name === ref);
  if (entry) {
    const locator = page.locator('aria-ref=' + entry[0]);
    if (await locator.isVisible().catch(() => false) && view === pod.observation) return locator;
  }
  throw new Error('元素编号已失效，请重新 browser_snapshot 并使用最新 ref');
}

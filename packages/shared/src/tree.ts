import type {
  CommitStats,
  NodeMap,
  NodeStamps,
  Stamp,
  SyncNode,
  VirtualRootId,
} from './types';
import { VIRTUAL_ROOTS } from './types';
import { canonicalJson, sha256Hex } from './canonical';

export const VIRTUAL_ROOT_SET: ReadonlySet<string> = new Set<string>(VIRTUAL_ROOTS);

const VIRTUAL_ROOT_TITLES: Record<string, string> = {
  'root:bar': '书签栏',
  'root:other': '其他书签',
  'root:mobile': '移动设备书签',
};

export function isVirtualRoot(id: string): boolean {
  return VIRTUAL_ROOT_SET.has(id);
}

export function filterTreeToVirtualRoots(tree: NodeMap, enabledRoots: readonly VirtualRootId[]): NodeMap {
  const enabled = new Set<string>(enabledRoots);
  const out: NodeMap = {};
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n || isVirtualRoot(id)) continue;
    let cur: string | undefined = n.parentId;
    const seen = new Set<string>([id]);
    let vr: string | null = null;
    while (cur) {
      if (isVirtualRoot(cur)) {
        vr = cur;
        break;
      }
      if (seen.has(cur)) break;
      seen.add(cur);
      const p: SyncNode | undefined = tree[cur];
      if (!p || p.kind !== 'folder') break;
      cur = p.parentId;
    }
    if (vr && enabled.has(vr)) out[id] = cloneNode(n);
  }
  return out;
}

export function virtualRootTitle(id: string): string {
  return VIRTUAL_ROOT_TITLES[id] ?? id;
}

export function normalizeUrl(url?: string): string {
  if (url === undefined || url === null) return '';
  const trimmed = String(url).trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

export function uuidV4(): string {
  const bytes = new Uint8Array(16);
  const c = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-' +
    hex.slice(12, 16) +
    '-' +
    hex.slice(16, 20) +
    '-' +
    hex.slice(20)
  );
}

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = BigInt(ALPHABET.length);
const DIGIT_INDEX = new Map<string, number>();
for (let i = 0; i < ALPHABET.length; i++) DIGIT_INDEX.set(ALPHABET[i], i);

function digitsOfKey(key: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < key.length; i++) {
    const d = DIGIT_INDEX.get(key[i]);
    out.push(d === undefined ? 0 : d);
  }
  return out;
}

function parseScaledDigits(key: string, totalLen: number): bigint {
  const digits = digitsOfKey(key);
  let num = 0n;
  for (const d of digits) num = num * BASE + BigInt(d);
  const padZeros = totalLen - digits.length;
  if (padZeros > 0) num *= BASE ** BigInt(padZeros);
  return num;
}

function formatScaledNumber(num: bigint, len: number): string {
  const chars = new Array<string>(len);
  let v = num;
  for (let i = len - 1; i >= 0; i--) {
    chars[i] = ALPHABET[Number(v % BASE)];
    v = v / BASE;
  }
  let s = chars.join('');
  while (s.length > 0 && s.charAt(s.length - 1) === '0') {
    s = s.slice(0, -1);
  }
  return s.length > 0 ? s : ALPHABET[1];
}

export function orderKeyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && !(a < b)) {
    throw new Error(`orderKeyBetween 要求 leftKey < rightKey，收到 ${JSON.stringify(a)} >= ${JSON.stringify(b)}`);
  }
  let L = Math.max(a !== null ? a.length : 0, b !== null ? b.length : 0);
  let na = a === null ? 0n : parseScaledDigits(a, L);
  let nb = b === null ? BASE ** BigInt(L) : parseScaledDigits(b, L);

  while (nb - na <= 1n) {
    L += 1;
    na *= BASE;
    nb *= BASE;
  }
  const nr = na + (nb - na) / 2n;
  return formatScaledNumber(nr, L);
}

function longestIncreasingSubseqPositions(values: string[]): number[] {
  const n = values.length;
  const tails: number[] = [];
  const prev = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (values[tails[mid]] < values[i]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out: number[] = [];
  let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (cur !== -1) {
    out.push(cur);
    cur = prev[cur];
  }
  return out.reverse();
}

export function assignOrderKeys(
  orderedIds: string[],
  previousKeys: Record<string, string | undefined> = {},
): Record<string, string> {
  const candidatePositions: number[] = [];
  const candidateKeys: string[] = [];
  for (let i = 0; i < orderedIds.length; i++) {
    const k = previousKeys[orderedIds[i]];
    if (typeof k === 'string' && k.length > 0) {
      candidatePositions.push(i);
      candidateKeys.push(k);
    }
  }
  const lisLocal = longestIncreasingSubseqPositions(candidateKeys);
  const keepPositions = new Set<number>();
  for (const p of lisLocal) keepPositions.add(candidatePositions[p]);

  const result: Record<string, string> = {};
  const prevKeyAtPos = new Map<number, string>();
  for (let i = 0; i < candidatePositions.length; i++) {
    prevKeyAtPos.set(candidatePositions[i], candidateKeys[i]);
  }
  let leftKey: string | null = null;
  let prevPos = -1;
  const sortedKeep = Array.from(keepPositions).sort((a, b) => a - b);

  for (const pos of sortedKeep) {
    const rightAnchor = prevKeyAtPos.get(pos)!;
    let l = leftKey;
    for (let i = prevPos + 1; i < pos; i++) {
      if (keepPositions.has(i)) continue;
      const k = orderKeyBetween(l, rightAnchor);
      result[orderedIds[i]] = k;
      l = k;
    }
    result[orderedIds[pos]] = rightAnchor;
    leftKey = rightAnchor;
    prevPos = pos;
  }

  let l = leftKey;
  for (let i = prevPos + 1; i < orderedIds.length; i++) {
    if (keepPositions.has(i)) continue;
    const k = orderKeyBetween(l, null);
    result[orderedIds[i]] = k;
    l = k;
  }
  return result;
}

export function getChildren(tree: NodeMap, parentId: string): SyncNode[] {
  const out: SyncNode[] = [];
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (n && n.parentId === parentId) out.push(n);
  }
  out.sort((a, b) => {
    if (a.orderKey < b.orderKey) return -1;
    if (a.orderKey > b.orderKey) return 1;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  return out;
}

export function getSubtreeIds(tree: NodeMap, rootNodeId: string): string[] {
  if (!(rootNodeId in tree) || !tree[rootNodeId]) return [];
  const out: string[] = [];
  const visited = new Set<string>();
  const stack: string[] = [rootNodeId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    if (id !== rootNodeId && isVirtualRoot(id)) continue;
    out.push(id);
    const children = getChildren(tree, id);
    for (let i = children.length - 1; i >= 0; i--) {
      if (!visited.has(children[i].id)) stack.push(children[i].id);
    }
  }
  return out;
}

export function getBreadcrumbPath(tree: NodeMap, nodeId: string): string {
  if (isVirtualRoot(nodeId)) return virtualRootTitle(nodeId);
  if (!(nodeId in tree) || !tree[nodeId]) return '(已删除)';
  const parts: string[] = [];
  const visited = new Set<string>();
  let curr: string | undefined = nodeId;
  while (curr !== undefined) {
    if (isVirtualRoot(curr)) {
      parts.push(virtualRootTitle(curr));
      break;
    }
    if (visited.has(curr)) break;
    visited.add(curr);
    const n: SyncNode | undefined = tree[curr];
    if (!n) break;
    parts.push(n.title);
    curr = n.parentId;
  }
  return parts.reverse().join(' / ');
}

export function isDescendant(tree: NodeMap, ancestorId: string, nodeId: string): boolean {
  if (ancestorId === nodeId) return false;
  const visited = new Set<string>([nodeId]);
  let curr = tree[nodeId]?.parentId;
  while (curr !== undefined) {
    if (curr === ancestorId) return true;
    if (visited.has(curr) || isVirtualRoot(curr)) return false;
    visited.add(curr);
    const n: SyncNode | undefined = tree[curr];
    if (!n) return false;
    curr = n.parentId;
  }
  return false;
}

export function validateTreeHealth(tree: NodeMap): {
  orphanIds: string[];
  cycleIds: string[];
  invalidNodeIds: string[];
} {
  const orphanSet = new Set<string>();
  const invalidSet = new Set<string>();

  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n || typeof n !== 'object' || (n as { kind?: unknown }).kind === undefined) {
      invalidSet.add(id);
      continue;
    }
    if (n.kind !== 'folder' && n.kind !== 'bookmark') {
      invalidSet.add(id);
    }
    if (n.kind === 'bookmark' && typeof n.url !== 'string') {
      invalidSet.add(id);
    }
    if (!isVirtualRoot(n.parentId)) {
      const p = tree[n.parentId];
      if (!p || p.kind !== 'folder') {
        orphanSet.add(id);
      }
    }
  }

  const cleanMemo = new Map<string, boolean>();
  for (const startId of Object.keys(tree)) {
    if (cleanMemo.has(startId)) continue;
    const local: string[] = [];
    const localSet = new Set<string>();
    let curr: string = startId;
    let clean = true;
    for (;;) {
      if (isVirtualRoot(curr) || !(curr in tree) || !tree[curr] || tree[curr].kind !== 'folder') {
        clean = true;
        break;
      }
      if (localSet.has(curr)) {
        clean = false;
        break;
      }
      const memo = cleanMemo.get(curr);
      if (memo !== undefined) {
        clean = memo;
        break;
      }
      localSet.add(curr);
      local.push(curr);
      curr = tree[curr].parentId;
    }
    for (const x of local) cleanMemo.set(x, clean);
  }

  const cycleIds: string[] = [];
  for (const [id, clean] of cleanMemo) {
    if (!clean) cycleIds.push(id);
  }
  cycleIds.sort();

  const orphanIds = Array.from(orphanSet).sort();
  const invalidNodeIds = Array.from(invalidSet).sort();
  return { orphanIds, cycleIds, invalidNodeIds };
}

export function logicalTreeFingerprint(tree: NodeMap): string {
  function serializeChildren(parentId: string, visiting: Set<string>): unknown[] {
    return getChildren(tree, parentId).map((n) => serializeNode(n, visiting));
  }
  function serializeNode(n: SyncNode, visiting: Set<string>): unknown {
    if (visiting.has(n.id)) {
      return { id: n.id, kind: n.kind, title: n.title, cycle: true };
    }
    const nextVisiting = new Set(visiting);
    nextVisiting.add(n.id);
    const out: Record<string, unknown> = {
      id: n.id,
      kind: n.kind,
      title: n.title,
    };
    if (n.kind === 'bookmark') out.url = n.url ?? '';
    out.children = serializeChildren(n.id, nextVisiting);
    return out;
  }
  const roots = VIRTUAL_ROOTS.map((rootId: VirtualRootId) => ({
    children: serializeChildren(rootId, new Set<string>()),
  }));
  return sha256Hex(canonicalJson(roots));
}

export function compareTreesForStats(base: NodeMap, next: NodeMap): CommitStats {
  const stats: CommitStats = { added: 0, modified: 0, moved: 0, deleted: 0 };
  for (const id of Object.keys(next)) {
    if (!(id in base)) stats.added += 1;
  }
  for (const id of Object.keys(base)) {
    if (!(id in next)) stats.deleted += 1;
  }
  for (const id of Object.keys(next)) {
    if (!(id in base)) continue;
    const b = base[id];
    const n = next[id];
    if (b.kind !== n.kind) {
      stats.modified += 1;
    } else if (b.parentId !== n.parentId) {
      stats.moved += 1;
    } else if (b.title !== n.title || (b.url ?? '') !== (n.url ?? '')) {
      stats.modified += 1;
    }
  }
  return stats;
}

export function cloneStamp(s: Stamp): Stamp {
  return { wall: s.wall, seq: s.seq, clientId: s.clientId };
}

export function cloneNode(n: SyncNode): SyncNode {
  const stamps: NodeStamps = {
    title: cloneStamp(n.stamps.title),
    parent: cloneStamp(n.stamps.parent),
    order: cloneStamp(n.stamps.order),
  };
  if (n.stamps.url) stamps.url = cloneStamp(n.stamps.url);
  const out: SyncNode = {
    id: n.id,
    kind: n.kind,
    parentId: n.parentId,
    orderKey: n.orderKey,
    title: n.title,
    stamps,
  };
  if (n.url !== undefined) out.url = n.url;
  else if (n.kind === 'bookmark') out.url = '';
  return out;
}

export function cloneTree(tree: NodeMap): NodeMap {
  const out: NodeMap = {};
  for (const id of Object.keys(tree)) {
    if (tree[id]) out[id] = cloneNode(tree[id]);
  }
  return out;
}

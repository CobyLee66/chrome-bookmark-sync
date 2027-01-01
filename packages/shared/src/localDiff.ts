import type {
  MappingState,
  NodeMap,
  RootIdMap,
  StampFactory,
  SyncNode,
  SyncNodeKind,
  VirtualRootId,
} from './types';
import { VIRTUAL_ROOTS } from './types';
import { cloneNode, cloneStamp, normalizeUrl, uuidV4, assignOrderKeys } from './tree';

export interface ChromeNodeLike {
  id: string;
  parentId?: string;
  title: string;
  url?: string;
  index?: number;
  dateAdded?: number;
  folderType?: string;
  unmodifiable?: string;
  syncing?: boolean;
  children?: ChromeNodeLike[];
}

export interface ObservedState {
  tree: NodeMap;
  mapping: MappingState;
}

export type EventHintKind = 'created' | 'changed' | 'moved' | 'removed' | 'reordered';

export interface EventHint {
  kind: EventHintKind;
  chromeId: string;
  time: number;
  fields?: string[];
}

export interface BuildTreeInput {
  chromeTree: ChromeNodeLike[];
  rootIds: RootIdMap;
  enabledRoots: VirtualRootId[];
  extraRootIds?: Partial<Record<VirtualRootId, string[]>>;
  previous: ObservedState | null;
  baseTree?: NodeMap;
  eventHints?: EventHint[];
  now: number;
  stampFactory: StampFactory;
}

interface FlatItem {
  chrome: ChromeNodeLike;
  rootVirtual: VirtualRootId;
  parentIdx: number;
}

type StampField = 'created' | 'title' | 'url' | 'parent' | 'order';

function hintMatches(h: EventHint, field: StampField): boolean {
  if (h.kind === 'created') return true;
  if (h.kind === 'changed') {
    if (field !== 'title' && field !== 'url') return false;
    if (h.fields && h.fields.length > 0) return h.fields.includes(field);
    return true;
  }
  if (h.kind === 'moved') return field === 'parent' || field === 'order';
  if (h.kind === 'reordered') return field === 'order';
  return false;
}

function sameStringMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

export function buildObservedState(input: BuildTreeInput): {
  state: ObservedState;
  mappingChanged: boolean;
} {
  const { chromeTree, rootIds, enabledRoots, previous, eventHints, now, stampFactory } = input;
  const hints = eventHints ?? [];
  const prevTree: NodeMap = previous?.tree ?? {};
  const prevMapping: MappingState = previous?.mapping ?? { byChromeId: {}, byNodeId: {} };

  const allVirtualRealIds = new Set<string>();
  const primaryRootIds = new Set<string>();
  for (const vr of VIRTUAL_ROOTS) {
    const rid = rootIds[vr];
    if (rid !== undefined && rid !== null) {
      allVirtualRealIds.add(rid);
      primaryRootIds.add(rid);
    }
    for (const extraId of input.extraRootIds?.[vr] ?? []) {
      if (typeof extraId === 'string' && extraId !== '') allVirtualRealIds.add(extraId);
    }
  }

  const findById = (nodes: ChromeNodeLike[], id: string): ChromeNodeLike | undefined => {
    const stack: ChromeNodeLike[] = [];
    for (let i = nodes.length - 1; i >= 0; i--) stack.push(nodes[i]);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.id === id) return cur;
      if (cur.children) {
        for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
      }
    }
    return undefined;
  };

  const items: FlatItem[] = [];
  const visitedChromeIds = new Set<string>();

  const collectChildren = (
    parentChrome: ChromeNodeLike,
    rootVirtual: VirtualRootId,
    parentIdx: number,
  ): void => {
    const rawChildren = (parentChrome.children ?? []).filter((c) => c && typeof c.id === 'string');
    const sorted = rawChildren
      .map((c, idx) => ({ c, idx }))
      .sort((a, b) => {
        const ia = typeof a.c.index === 'number' ? a.c.index : a.idx;
        const ib = typeof b.c.index === 'number' ? b.c.index : b.idx;
        if (ia !== ib) return ia - ib;
        return a.idx - b.idx;
      })
      .map((x) => x.c);

    for (const child of sorted) {
      if (visitedChromeIds.has(child.id)) continue;
      if (allVirtualRealIds.has(child.id)) continue;
      if (child.unmodifiable !== undefined && child.unmodifiable !== null && child.unmodifiable !== '') {
        continue;
      }
      if (child.folderType === 'managed') continue;
      visitedChromeIds.add(child.id);
      const idx = items.length;
      items.push({ chrome: child, rootVirtual, parentIdx });
      collectChildren(child, rootVirtual, idx);
    }
  };

  const enabledSet = new Set<VirtualRootId>(enabledRoots);
  for (const vr of VIRTUAL_ROOTS) {
    if (!enabledSet.has(vr)) continue;
    const realRootId = rootIds[vr];
    if (realRootId !== undefined && realRootId !== null) {
      const rootNode = findById(chromeTree, realRootId);
      if (rootNode) collectChildren(rootNode, vr, -1);
    }
    const seenExtraIds = new Set<string>();
    for (const extraId of input.extraRootIds?.[vr] ?? []) {
      if (typeof extraId !== 'string' || extraId === '') continue;
      if (primaryRootIds.has(extraId) || seenExtraIds.has(extraId)) continue;
      seenExtraIds.add(extraId);
      const extraRootNode = findById(chromeTree, extraId);
      if (extraRootNode) collectChildren(extraRootNode, vr, -1);
    }
  }

  const kindOf = (c: ChromeNodeLike): SyncNodeKind => (c.url !== undefined ? 'bookmark' : 'folder');
  const fpOfChrome = (c: ChromeNodeLike): string => {
    const kind = kindOf(c);
    return kind + '|' + (c.title ?? '') + '|' + (kind === 'bookmark' ? normalizeUrl(c.url) : '');
  };
  const fpOfPrev = (n: SyncNode): string =>
    n.kind + '|' + n.title + '|' + (n.kind === 'bookmark' ? normalizeUrl(n.url) : '');

  const nodeIdOfItem = new Array<string | undefined>(items.length).fill(undefined);
  const usedNodeIds = new Set<string>();
  const round1ClaimedNodeIds = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const prevNodeId = prevMapping.byChromeId[item.chrome.id];
    if (!prevNodeId || usedNodeIds.has(prevNodeId)) continue;
    const prevNode = prevTree[prevNodeId];
    if (!prevNode || prevNode.kind !== kindOf(item.chrome)) continue;
    nodeIdOfItem[i] = prevNodeId;
    usedNodeIds.add(prevNodeId);
    round1ClaimedNodeIds.add(prevNodeId);
  }

  const freshNodeId = (): string => {
    let id = uuidV4();
    while (usedNodeIds.has(id) || id in prevTree) id = uuidV4();
    return id;
  };

  interface UnclaimedGroup {
    minIdx: number;
    rootVirtual: VirtualRootId;
    parentIdx: number;
    itemIndices: number[];
  }
  const groupMap = new Map<string, UnclaimedGroup>();
  for (let i = 0; i < items.length; i++) {
    if (nodeIdOfItem[i] !== undefined) continue;
    const item = items[i];
    const gk = item.rootVirtual + '#' + item.parentIdx;
    let g = groupMap.get(gk);
    if (!g) {
      g = { minIdx: i, rootVirtual: item.rootVirtual, parentIdx: item.parentIdx, itemIndices: [] };
      groupMap.set(gk, g);
    }
    g.itemIndices.push(i);
  }
  const groups = Array.from(groupMap.values()).sort((a, b) => a.minIdx - b.minIdx);

  const prevChildrenCache = new Map<string, SyncNode[]>();
  const getUnclaimedPrevChildren = (parentNodeId: string): SyncNode[] => {
    let list = prevChildrenCache.get(parentNodeId);
    if (!list) {
      list = [];
      for (const key of Object.keys(prevTree)) {
        const n = prevTree[key];
        if (n.parentId === parentNodeId && !round1ClaimedNodeIds.has(n.id)) list.push(n);
      }
      prevChildrenCache.set(parentNodeId, list);
    }
    return list;
  };

  for (const g of groups) {
    const parentNodeId =
      g.parentIdx >= 0 ? nodeIdOfItem[g.parentIdx]! : g.rootVirtual;
    const chromeFpCounts = new Map<string, number>();
    const itemFps = new Map<number, string>();
    for (const idx of g.itemIndices) {
      const fp = fpOfChrome(items[idx].chrome);
      itemFps.set(idx, fp);
      chromeFpCounts.set(fp, (chromeFpCounts.get(fp) ?? 0) + 1);
    }
    const prevFpMap = new Map<string, string[]>();
    for (const pn of getUnclaimedPrevChildren(parentNodeId)) {
      const fp = fpOfPrev(pn);
      const arr = prevFpMap.get(fp);
      if (arr) arr.push(pn.id);
      else prevFpMap.set(fp, [pn.id]);
    }
    for (const idx of g.itemIndices) {
      const fp = itemFps.get(idx)!;
      const prevIds = prevFpMap.get(fp) ?? [];
      let assigned: string | undefined;
      if ((chromeFpCounts.get(fp) ?? 0) === 1 && prevIds.length === 1) {
        const cand = prevIds[0];
        if (!usedNodeIds.has(cand) && prevTree[cand]) assigned = cand;
      }
      if (!assigned) assigned = freshNodeId();
      nodeIdOfItem[idx] = assigned;
      usedNodeIds.add(assigned);
    }
  }

  const parentIdOfItem = (idx: number): string => {
    const item = items[idx];
    return item.parentIdx >= 0 ? nodeIdOfItem[item.parentIdx]! : item.rootVirtual;
  };

  const orderedIdsByParent = new Map<string, string[]>();
  for (let i = 0; i < items.length; i++) {
    const pid = parentIdOfItem(i);
    let arr = orderedIdsByParent.get(pid);
    if (!arr) {
      arr = [];
      orderedIdsByParent.set(pid, arr);
    }
    arr.push(nodeIdOfItem[i]!);
  }

  const orderKeyByNodeId = new Map<string, string>();
  for (const ids of orderedIdsByParent.values()) {
    const prevKeys: Record<string, string | undefined> = {};
    for (const id of ids) {
      if (prevTree[id]) prevKeys[id] = prevTree[id].orderKey;
    }
    const assigned = assignOrderKeys(ids, prevKeys);
    for (const id of Object.keys(assigned)) orderKeyByNodeId.set(id, assigned[id]);
  }

  const latestHintTime = (chromeId: string, field: StampField): number | undefined => {
    let best: number | undefined;
    for (const h of hints) {
      if (h.chromeId !== chromeId) continue;
      if (typeof h.time !== 'number' || h.time > now + 60000) continue;
      if (!hintMatches(h, field)) continue;
      if (best === undefined || h.time > best) best = h.time;
    }
    return best;
  };

  const nextTree: NodeMap = {};
  const byChromeId: Record<string, string> = {};
  const byNodeId: Record<string, string> = {};

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const c = item.chrome;
    const id = nodeIdOfItem[i]!;
    const kind = kindOf(c);
    const title = c.title ?? '';
    const parentId = parentIdOfItem(i);
    const orderKey = orderKeyByNodeId.get(id)!;
    const url = kind === 'bookmark' ? (typeof c.url === 'string' ? c.url : '') : undefined;
    const prev = prevTree[id];

    const stamps: SyncNode['stamps'] = {
      title: { wall: 0, seq: 0, clientId: '' },
      parent: { wall: 0, seq: 0, clientId: '' },
      order: { wall: 0, seq: 0, clientId: '' },
    };

    if (!prev) {
      const createdHint = latestHintTime(c.id, 'created');
      const dateAddedOk =
        typeof c.dateAdded === 'number' && c.dateAdded > 0 && c.dateAdded <= now + 300000;
      const createdWall = createdHint !== undefined ? createdHint : dateAddedOk ? c.dateAdded! : now;
      const ts = stampFactory(createdWall);
      const ps = stampFactory(createdWall);
      const os = stampFactory(createdWall);
      stamps.title = ts;
      stamps.parent = ps;
      stamps.order = os;
      if (kind === 'bookmark') stamps.url = stampFactory(createdWall);
    } else {
      stamps.title =
        title !== prev.title
          ? stampFactory(latestHintTime(c.id, 'title') ?? now)
          : cloneStamp(prev.stamps.title);
      stamps.parent =
        parentId !== prev.parentId
          ? stampFactory(latestHintTime(c.id, 'parent') ?? now)
          : cloneStamp(prev.stamps.parent);
      stamps.order =
        orderKey !== prev.orderKey
          ? stampFactory(latestHintTime(c.id, 'order') ?? now)
          : cloneStamp(prev.stamps.order);
      if (kind === 'bookmark') {
        stamps.url =
          prev.url !== url || !prev.stamps.url
            ? stampFactory(latestHintTime(c.id, 'url') ?? now)
            : cloneStamp(prev.stamps.url);
      }
    }

    const node: SyncNode = {
      id,
      kind,
      parentId,
      orderKey,
      title,
      stamps,
    };
    if (kind === 'bookmark') node.url = url ?? '';
    nextTree[id] = node;
    byChromeId[c.id] = id;
    byNodeId[id] = c.id;
  }

  const mapping: MappingState = { byChromeId, byNodeId };
  const mappingChanged = !(
    sameStringMap(mapping.byChromeId, prevMapping.byChromeId) &&
    sameStringMap(mapping.byNodeId, prevMapping.byNodeId)
  );

  return {
    state: { tree: nextTree, mapping },
    mappingChanged,
  };
}

export function applyLocalObservationToBranch(
  previousTree: NodeMap,
  nextTree: NodeMap,
  branchTree: NodeMap,
): NodeMap {
  const result: NodeMap = {};
  for (const id of Object.keys(branchTree)) {
    if (branchTree[id]) result[id] = cloneNode(branchTree[id]);
  }
  for (const id of Object.keys(nextTree)) {
    const n = nextTree[id];
    if (!n) continue;
    const prev = previousTree[id];
    if (
      !prev ||
      n.title !== prev.title ||
      n.url !== prev.url ||
      n.parentId !== prev.parentId ||
      n.orderKey !== prev.orderKey
    ) {
      result[id] = cloneNode(n);
    }
  }
  for (const id of Object.keys(previousTree)) {
    if (!(id in nextTree)) {
      delete result[id];
    }
  }
  return result;
}

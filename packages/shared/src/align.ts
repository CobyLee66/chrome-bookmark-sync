import type { MergeOptions, NodeMap, Stamp, SyncNode } from './types';
import { VIRTUAL_ROOTS } from './types';
import {
  assignOrderKeys,
  cloneNode,
  cloneStamp,
  isVirtualRoot,
  normalizeUrl,
  orderKeyBetween,
  uuidV4,
} from './tree';
import { compareStamp } from './stamp';

export interface SmartAlignment {
  syntheticBase: NodeMap;
  alignedLocal: NodeMap;
  alignedRemote: NodeMap;
}

interface CanonicalFolderEntry {
  id: string;
  parentId: string;
  local?: SyncNode;
  remote?: SyncNode;
}

interface FolderAlignment {
  canonicalFolders: Map<string, CanonicalFolderEntry>;
  mapLocalFolder: Map<string, string>;
  mapLocalParentId: (pid: string) => string;
}

const KEY_SEP = '\u0000';

function minStamp(a: Stamp, b: Stamp): Stamp {
  return compareStamp(a, b) <= 0 ? cloneStamp(a) : cloneStamp(b);
}

function completeNode(n: SyncNode): SyncNode {
  const kind = n.kind === 'bookmark' ? 'bookmark' : 'folder';
  const out: SyncNode = {
    id: String(n.id),
    kind,
    parentId: typeof n.parentId === 'string' && n.parentId ? n.parentId : 'root:other',
    orderKey: typeof n.orderKey === 'string' && n.orderKey ? n.orderKey : 'k',
    title: typeof n.title === 'string' ? n.title : '',
    stamps: {
      title: n.stamps?.title ? cloneStamp(n.stamps.title) : { wall: 0, seq: 0, clientId: '' },
      parent: n.stamps?.parent ? cloneStamp(n.stamps.parent) : { wall: 0, seq: 0, clientId: '' },
      order: n.stamps?.order ? cloneStamp(n.stamps.order) : { wall: 0, seq: 0, clientId: '' },
    },
  };
  if (kind === 'bookmark') {
    out.url = typeof n.url === 'string' ? n.url : '';
    out.stamps.url = n.stamps?.url ? cloneStamp(n.stamps.url) : cloneStamp(out.stamps.title);
  }
  return out;
}

function sanitizeInputTree(input: NodeMap): NodeMap {
  const tree: NodeMap = {};
  for (const key of Object.keys(input)) {
    const n = input[key];
    if (!n || (n.kind !== 'folder' && n.kind !== 'bookmark')) continue;
    const id = typeof n.id === 'string' && n.id ? n.id : key;
    if (isVirtualRoot(id)) continue;
    const cn = completeNode(n);
    cn.id = id;
    tree[id] = cn;
  }

  const chainOk = (startPid: string, selfId: string): boolean => {
    let curr: string | undefined = startPid;
    const seen = new Set<string>([selfId]);
    while (curr !== undefined && !isVirtualRoot(curr)) {
      if (seen.has(curr)) return false;
      seen.add(curr);
      const p: SyncNode | undefined = tree[curr];
      if (!p || p.kind !== 'folder') return false;
      curr = p.parentId;
    }
    return curr !== undefined;
  };

  const ids = Object.keys(tree).sort();
  for (let pass = 0; pass <= ids.length; pass++) {
    let changed = false;
    for (const id of ids) {
      const n = tree[id];
      if (chainOk(n.parentId, id)) continue;
      let fallback = 'root:other';
      let anc: string | undefined = input[id]?.parentId;
      const seen = new Set<string>([id]);
      while (anc && !isVirtualRoot(anc) && !seen.has(anc)) {
        seen.add(anc);
        if (tree[anc] && tree[anc].kind === 'folder' && chainOk(tree[anc].parentId, anc) && tree[anc].parentId !== id) {
          fallback = anc;
          break;
        }
        anc = input[anc]?.parentId;
      }
      if (isVirtualRoot(input[id]?.parentId ?? '')) {
        fallback = input[id].parentId;
      }
      if (n.parentId !== fallback) {
        n.parentId = fallback;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return tree;
}

function childIndexByParent(tree: NodeMap): Map<string, SyncNode[]> {
  const map = new Map<string, SyncNode[]>();
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n) continue;
    let arr = map.get(n.parentId);
    if (!arr) {
      arr = [];
      map.set(n.parentId, arr);
    }
    arr.push(n);
  }
  for (const arr of map.values()) {
    arr.sort((a, b) => {
      if (a.orderKey < b.orderKey) return -1;
      if (a.orderKey > b.orderKey) return 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
  return map;
}

function dfsNodeOrder(tree: NodeMap, childrenMap: Map<string, SyncNode[]>): string[] {
  const out: string[] = [];
  const visited = new Set<string>();
  const visit = (pid: string): void => {
    const kids = childrenMap.get(pid) ?? [];
    for (const n of kids) {
      if (visited.has(n.id)) continue;
      visited.add(n.id);
      out.push(n.id);
      visit(n.id);
    }
  };
  for (const vr of VIRTUAL_ROOTS) visit(vr);
  for (const id of Object.keys(tree).sort()) {
    if (!visited.has(id)) {
      visited.add(id);
      out.push(id);
    }
  }
  return out;
}

function buildFolderAlignment(localTree: NodeMap, remoteTree: NodeMap): FolderAlignment {
  const localChildMap = childIndexByParent(localTree);
  const remoteChildMap = childIndexByParent(remoteTree);
  const canonicalFolders = new Map<string, CanonicalFolderEntry>();
  const mapLocalFolder = new Map<string, string>();
  const reservedRemoteIds = new Set<string>(Object.keys(remoteTree));

  const groupFoldersByTitle = (kids: SyncNode[] | undefined): Map<string, SyncNode[]> => {
    const m = new Map<string, SyncNode[]>();
    for (const n of kids ?? []) {
      if (n.kind !== 'folder') continue;
      const key = n.title.trim();
      const arr = m.get(key);
      if (arr) arr.push(n);
      else m.set(key, [n]);
    }
    return m;
  };

  const matchLevel = (lp: string, rp: string): void => {
    const lGroups = groupFoldersByTitle(localChildMap.get(lp));
    const rGroups = groupFoldersByTitle(remoteChildMap.get(rp));
    const titles = Array.from(lGroups.keys())
      .filter((t) => rGroups.has(t))
      .sort();
    for (const t of titles) {
      const lArr = lGroups.get(t)!;
      const rArr = rGroups.get(t)!;
      if (lArr.length !== 1 || rArr.length !== 1) continue;
      const L = lArr[0];
      const R = rArr[0];
      if (mapLocalFolder.has(L.id) || canonicalFolders.has(R.id)) continue;
      mapLocalFolder.set(L.id, R.id);
      canonicalFolders.set(R.id, { id: R.id, parentId: R.parentId, local: L, remote: R });
      matchLevel(L.id, R.id);
    }
  };

  for (const vr of VIRTUAL_ROOTS) matchLevel(vr, vr);

  for (const id of Object.keys(remoteTree).sort()) {
    const n = remoteTree[id];
    if (!n || n.kind !== 'folder' || canonicalFolders.has(n.id)) continue;
    canonicalFolders.set(n.id, { id: n.id, parentId: n.parentId, remote: n });
  }

  const unmatchedLocalIds: string[] = [];
  for (const id of Object.keys(localTree).sort()) {
    const n = localTree[id];
    if (!n || n.kind !== 'folder' || mapLocalFolder.has(n.id)) continue;
    unmatchedLocalIds.push(n.id);
    let cid = n.id;
    if (reservedRemoteIds.has(cid) || canonicalFolders.has(cid)) {
      let k = 1;
      while (reservedRemoteIds.has(`${n.id}:lf${k}`) || canonicalFolders.has(`${n.id}:lf${k}`)) k++;
      cid = `${n.id}:lf${k}`;
    }
    mapLocalFolder.set(n.id, cid);
  }

  for (const lid of unmatchedLocalIds) {
    const L = localTree[lid];
    const cid = mapLocalFolder.get(lid)!;
    const cpid = isVirtualRoot(L.parentId) ? L.parentId : (mapLocalFolder.get(L.parentId) ?? 'root:other');
    canonicalFolders.set(cid, { id: cid, parentId: cpid, local: L });
  }

  const mapLocalParentId = (pid: string): string => {
    if (isVirtualRoot(pid)) return pid;
    return mapLocalFolder.get(pid) ?? 'root:other';
  };

  return { canonicalFolders, mapLocalFolder, mapLocalParentId };
}

function makePairedFolderBase(cf: CanonicalFolderEntry): SyncNode {
  const L = cf.local!;
  const R = cf.remote!;
  const title = compareStamp(L.stamps.title, R.stamps.title) <= 0 ? L.title : R.title;
  return {
    id: cf.id,
    kind: 'folder',
    parentId: cf.parentId,
    orderKey: R.orderKey || L.orderKey,
    title,
    stamps: {
      title: minStamp(L.stamps.title, R.stamps.title),
      parent: minStamp(L.stamps.parent, R.stamps.parent),
      order: minStamp(L.stamps.order, R.stamps.order),
    },
  };
}

function makePairedBookmarkBase(L: SyncNode, R: SyncNode, id: string, parentId: string): SyncNode {
  const lUrlStamp = L.stamps.url ?? L.stamps.title;
  const rUrlStamp = R.stamps.url ?? R.stamps.title;
  const url =
    (L.url ?? '') === (R.url ?? '')
      ? (L.url ?? '')
      : compareStamp(lUrlStamp, rUrlStamp) <= 0
        ? (L.url ?? '')
        : (R.url ?? '');
  return {
    id,
    kind: 'bookmark',
    parentId,
    orderKey: R.orderKey || L.orderKey,
    title: compareStamp(L.stamps.title, R.stamps.title) <= 0 ? L.title : R.title,
    url,
    stamps: {
      title: minStamp(L.stamps.title, R.stamps.title),
      parent: minStamp(L.stamps.parent, R.stamps.parent),
      order: minStamp(L.stamps.order, R.stamps.order),
      url: minStamp(lUrlStamp, rUrlStamp),
    },
  };
}

function setTreeOrderKeysByIds(tree: NodeMap, orderedIdsByParent: Map<string, string[]>): void {
  for (const orderedIds of orderedIdsByParent.values()) {
    if (orderedIds.length === 0) continue;
    const keys = assignOrderKeys(orderedIds);
    for (const id of orderedIds) {
      if (tree[id]) tree[id].orderKey = keys[id];
    }
  }
}

export function buildSmartAlignment(localTreeInput: NodeMap, remoteTreeInput: NodeMap): SmartAlignment {
  const localTree = sanitizeInputTree(localTreeInput);
  const remoteTree = sanitizeInputTree(remoteTreeInput);
  const fa = buildFolderAlignment(localTree, remoteTree);

  const syntheticBase: NodeMap = {};
  const alignedLocal: NodeMap = {};
  const alignedRemote: NodeMap = {};
  const usedIds = new Set<string>(Object.keys(remoteTree));
  for (const cid of fa.canonicalFolders.keys()) usedIds.add(cid);

  const localOriginOfOutId = new Map<string, string>();
  const remoteOriginOfOutId = new Map<string, string>();

  const folderCids = Array.from(fa.canonicalFolders.keys()).sort();
  for (const cid of folderCids) {
    const cf = fa.canonicalFolders.get(cid)!;
    if (cf.local && cf.remote) {
      const o = completeNode(cf.local);
      o.id = cid;
      o.parentId = cf.parentId;
      alignedLocal[cid] = o;
      localOriginOfOutId.set(cid, cf.local.id);

      const r = cloneNode(cf.remote);
      r.id = cid;
      r.parentId = cf.parentId;
      alignedRemote[cid] = r;
      remoteOriginOfOutId.set(cid, cf.remote.id);

      syntheticBase[cid] = makePairedFolderBase(cf);
    } else if (cf.remote) {
      const r = cloneNode(cf.remote);
      r.id = cid;
      r.parentId = cf.parentId;
      syntheticBase[cid] = cloneNode(r);
      alignedLocal[cid] = cloneNode(r);
      alignedRemote[cid] = cloneNode(r);
      remoteOriginOfOutId.set(cid, cf.remote.id);
    } else if (cf.local) {
      const l = completeNode(cf.local);
      l.id = cid;
      l.parentId = cf.parentId;
      syntheticBase[cid] = cloneNode(l);
      alignedLocal[cid] = cloneNode(l);
      alignedRemote[cid] = cloneNode(l);
      localOriginOfOutId.set(cid, cf.local.id);
    }
  }

  const localByCanonUrl = new Map<string, SyncNode[]>();
  const remoteByCanonUrl = new Map<string, SyncNode[]>();
  const localBookmarks: SyncNode[] = [];
  const remoteBookmarks: SyncNode[] = [];
  const localChildMap = childIndexByParent(localTree);
  for (const id of dfsNodeOrder(localTree, localChildMap)) {
    const n = localTree[id];
    if (n.kind !== 'bookmark') continue;
    localBookmarks.push(n);
    const u = normalizeUrl(n.url ?? '');
    if (!u) continue;
    const key = fa.mapLocalParentId(n.parentId) + KEY_SEP + u;
    const arr = localByCanonUrl.get(key);
    if (arr) arr.push(n);
    else localByCanonUrl.set(key, [n]);
  }
  for (const id of Object.keys(remoteTree).sort()) {
    const n = remoteTree[id];
    if (n.kind !== 'bookmark') continue;
    remoteBookmarks.push(n);
    const u = normalizeUrl(n.url ?? '');
    if (!u) continue;
    const key = n.parentId + KEY_SEP + u;
    const arr = remoteByCanonUrl.get(key);
    if (arr) arr.push(n);
    else remoteByCanonUrl.set(key, [n]);
  }

  const pairedLocal = new Set<string>();
  const pairedRemote = new Set<string>();
  const pairs: Array<{ L: SyncNode; R: SyncNode; parentId: string }> = [];

  for (const key of Array.from(localByCanonUrl.keys()).sort()) {
    const lArr = localByCanonUrl.get(key)!;
    const rArr = remoteByCanonUrl.get(key);
    if (!rArr || lArr.length !== 1 || rArr.length !== 1) continue;
    const L = lArr[0];
    const R = rArr[0];
    if (pairedLocal.has(L.id) || pairedRemote.has(R.id)) continue;
    pairedLocal.add(L.id);
    pairedRemote.add(R.id);
    pairs.push({ L, R, parentId: fa.mapLocalParentId(L.parentId) });
  }

  const groupRemainingByNormUrl = (list: SyncNode[], skip: Set<string>): Map<string, SyncNode[]> => {
    const m = new Map<string, SyncNode[]>();
    for (const n of list) {
      if (skip.has(n.id)) continue;
      const u = normalizeUrl(n.url ?? '');
      if (!u) continue;
      const arr = m.get(u);
      if (arr) arr.push(n);
      else m.set(u, [n]);
    }
    return m;
  };
  const lGlobal = groupRemainingByNormUrl(localBookmarks, pairedLocal);
  const rGlobal = groupRemainingByNormUrl(remoteBookmarks, pairedRemote);
  for (const u of Array.from(lGlobal.keys()).sort()) {
    const lArr = lGlobal.get(u)!;
    const rArr = rGlobal.get(u);
    if (!rArr || lArr.length !== 1 || rArr.length !== 1) continue;
    const L = lArr[0];
    const R = rArr[0];
    if (pairedLocal.has(L.id) || pairedRemote.has(R.id)) continue;
    pairedLocal.add(L.id);
    pairedRemote.add(R.id);
    pairs.push({ L, R, parentId: R.parentId });
  }

  pairs.sort((a, b) => (a.R.id < b.R.id ? -1 : a.R.id > b.R.id ? 1 : 0));
  for (const { L, R, parentId } of pairs) {
    const cid = R.id;
    const lo = completeNode(L);
    lo.id = cid;
    lo.parentId = parentId;
    alignedLocal[cid] = lo;
    localOriginOfOutId.set(cid, L.id);

    const ro = cloneNode(R);
    ro.id = cid;
    ro.parentId = parentId;
    alignedRemote[cid] = ro;
    remoteOriginOfOutId.set(cid, R.id);

    syntheticBase[cid] = makePairedBookmarkBase(L, R, cid, parentId);
  }

  for (const L of localBookmarks) {
    if (pairedLocal.has(L.id)) continue;
    let outId = L.id;
    if (usedIds.has(outId)) {
      do {
        outId = uuidV4();
      } while (usedIds.has(outId));
    }
    usedIds.add(outId);
    const lo = completeNode(L);
    lo.id = outId;
    lo.parentId = fa.mapLocalParentId(L.parentId);
    alignedLocal[outId] = lo;
    localOriginOfOutId.set(outId, L.id);
  }

  for (const R of remoteBookmarks) {
    if (pairedRemote.has(R.id)) continue;
    const ro = cloneNode(R);
    ro.id = R.id;
    ro.parentId = R.parentId;
    alignedRemote[R.id] = ro;
    remoteOriginOfOutId.set(R.id, R.id);
  }

  const lSibIdx = new Map<string, number>();
  for (const arr of localChildMap.values()) {
    arr.forEach((n, idx) => lSibIdx.set(n.id, idx));
  }
  const rSibIdx = new Map<string, number>();
  const remoteChildMap = childIndexByParent(remoteTree);
  for (const arr of remoteChildMap.values()) {
    arr.forEach((n, idx) => rSibIdx.set(n.id, idx));
  }

  const localOutChildren = childIndexByParent(alignedLocal);
  const localOrderedByParent = new Map<string, string[]>();
  for (const [pid, kids] of localOutChildren) {
    const sorted = [...kids].sort((a, b) => {
      const oa = localOriginOfOutId.get(a.id);
      const ob = localOriginOfOutId.get(b.id);
      const pa = oa ? localTree[oa].parentId : '';
      const pb = ob ? localTree[ob].parentId : '';
      const ga = pa === pid ? 0 : 1;
      const gb = pb === pid ? 0 : 1;
      if (ga !== gb) return ga - gb;
      if (pa !== pb) return pa < pb ? -1 : 1;
      const ia = oa ? (lSibIdx.get(oa) ?? 0) : 0;
      const ib = ob ? (lSibIdx.get(ob) ?? 0) : 0;
      if (ia !== ib) return ia - ib;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    localOrderedByParent.set(pid, sorted.map((n) => n.id));
  }
  setTreeOrderKeysByIds(alignedLocal, localOrderedByParent);

  const remoteOutChildren = childIndexByParent(alignedRemote);
  const remoteOrderedByParent = new Map<string, string[]>();
  for (const [pid, kids] of remoteOutChildren) {
    const sorted = [...kids].sort((a, b) => {
      const ra = remoteOriginOfOutId.get(a.id);
      const rb = remoteOriginOfOutId.get(b.id);
      if (ra !== undefined && rb === undefined) return -1;
      if (ra === undefined && rb !== undefined) return 1;
      if (ra !== undefined && rb !== undefined) {
        const ia = rSibIdx.get(ra) ?? 0;
        const ib = rSibIdx.get(rb) ?? 0;
        if (ia !== ib) return ia - ib;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    remoteOrderedByParent.set(pid, sorted.map((n) => n.id));
  }
  setTreeOrderKeysByIds(alignedRemote, remoteOrderedByParent);

  const baseOrderedByParent = new Map<string, string[]>();
  for (const [pid, orderedIds] of remoteOrderedByParent) {
    baseOrderedByParent.set(pid, orderedIds.filter((id) => Boolean(syntheticBase[id])));
  }
  for (const id of Object.keys(syntheticBase)) {
    const pid = syntheticBase[id].parentId;
    if (!baseOrderedByParent.has(pid)) baseOrderedByParent.set(pid, [id]);
  }
  setTreeOrderKeysByIds(syntheticBase, baseOrderedByParent);

  return { syntheticBase, alignedLocal, alignedRemote };
}

export function buildRemoteWinsOnboardingTarget(
  remoteTreeInput: NodeMap,
  localTreeInput: NodeMap,
  _mergeOpts?: Partial<MergeOptions>,
): NodeMap {
  const localTree = sanitizeInputTree(localTreeInput);
  const remoteTree = sanitizeInputTree(remoteTreeInput);
  const fa = buildFolderAlignment(localTree, remoteTree);

  const target: NodeMap = {};
  const usedIds = new Set<string>();
  for (const id of Object.keys(remoteTree)) {
    target[id] = cloneNode(remoteTree[id]);
    usedIds.add(id);
  }

  const localChildMap = childIndexByParent(localTree);
  const localDfs = dfsNodeOrder(localTree, localChildMap);
  const extraOrder = new Map<string, number>();
  let extraCounter = 0;

  for (const id of localDfs) {
    const L = localTree[id];
    if (L.kind !== 'folder') continue;
    const cid = fa.mapLocalFolder.get(L.id)!;
    const cf = fa.canonicalFolders.get(cid)!;
    if (cf.remote) continue;
    const node = completeNode(L);
    node.id = cid;
    node.parentId = fa.mapLocalParentId(L.parentId);
    target[cid] = node;
    usedIds.add(cid);
    extraOrder.set(cid, extraCounter++);
  }

  const remoteUrlCountByParent = new Map<string, number>();
  for (const id of Object.keys(remoteTree)) {
    const n = remoteTree[id];
    if (n.kind !== 'bookmark') continue;
    const u = normalizeUrl(n.url ?? '');
    if (!u) continue;
    const key = n.parentId + KEY_SEP + u;
    remoteUrlCountByParent.set(key, (remoteUrlCountByParent.get(key) ?? 0) + 1);
  }

  const localByKey = new Map<string, SyncNode[]>();
  for (const id of localDfs) {
    const n = localTree[id];
    if (n.kind !== 'bookmark') continue;
    const cpid = fa.mapLocalParentId(n.parentId);
    const u = normalizeUrl(n.url ?? '');
    const key = cpid + KEY_SEP + (u || `\u0001${n.id}`);
    const arr = localByKey.get(key);
    if (arr) arr.push(n);
    else localByKey.set(key, [n]);
  }

  for (const key of Array.from(localByKey.keys()).sort()) {
    const arr = localByKey.get(key)!;
    const sepIdx = key.indexOf(KEY_SEP);
    const cpid = key.slice(0, sepIdx);
    const normU = key.slice(sepIdx + 1);
    const rCount = normU.includes('\u0001') ? 0 : (remoteUrlCountByParent.get(key) ?? 0);
    const covered = Math.min(arr.length, rCount);
    for (let i = covered; i < arr.length; i++) {
      const L = arr[i];
      let outId = L.id;
      if (usedIds.has(outId)) {
        do {
          outId = uuidV4();
        } while (usedIds.has(outId));
      }
      usedIds.add(outId);
      const node = completeNode(L);
      node.id = outId;
      node.parentId = cpid;
      target[outId] = node;
      extraOrder.set(outId, extraCounter++);
    }
  }

  const targetChildMap = childIndexByParent(target);
  const parents: string[] = [...VIRTUAL_ROOTS];
  for (const id of Object.keys(target)) {
    if (target[id].kind === 'folder') parents.push(id);
  }
  for (const p of parents) {
    const kids = targetChildMap.get(p) ?? [];
    const remoteKids = kids.filter((n) => !extraOrder.has(n.id));
    const extraKids = kids
      .filter((n) => extraOrder.has(n.id))
      .sort((a, b) => (extraOrder.get(a.id)! - extraOrder.get(b.id)!));
    let prevKey: string | null = null;
    for (const n of remoteKids) {
      if (prevKey === null || n.orderKey > prevKey) prevKey = n.orderKey;
    }
    const prevKeys: Record<string, string> = {};
    const orderedIds: string[] = [];
    for (const n of remoteKids) {
      orderedIds.push(n.id);
      prevKeys[n.id] = n.orderKey;
    }
    for (const n of extraKids) {
      const k = orderKeyBetween(prevKey, null);
      n.orderKey = k;
      prevKey = k;
      prevKeys[n.id] = k;
      orderedIds.push(n.id);
    }
    const keys = assignOrderKeys(orderedIds, prevKeys);
    for (const id of orderedIds) target[id].orderKey = keys[id];
  }

  return target;
}

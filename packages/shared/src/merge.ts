import type {
  CommitStats,
  ConflictDecision,
  ConflictKind,
  ConflictSide,
  MergeConflict,
  MergeOptions,
  MergeResult,
  NodeMap,
  NodeStamps,
  ResolutionRecord,
  Stamp,
  SyncNode,
  SyncNodeKind,
} from './types';
import { DEFAULT_MERGE_OPTIONS, VIRTUAL_ROOTS } from './types';
import { canonicalJson, sha256Hex } from './canonical';
import { compareStamp, maxStamp } from './stamp';
import type { StampFactory } from './types';
import {
  assignOrderKeys,
  cloneNode,
  cloneStamp,
  cloneTree,
  compareTreesForStats,
  getBreadcrumbPath,
  getChildren,
  isDescendant,
  isVirtualRoot,
  normalizeUrl,
  orderKeyBetween,
  validateTreeHealth,
  virtualRootTitle,
} from './tree';

export interface MergeDeletionContext {
  oursDeletionStamps?: Record<string, Stamp>;
  theirsDeletionStamps?: Record<string, Stamp>;
}

type SideField = 'title' | 'url' | 'parentId';

interface Candidate {
  conflict: MergeConflict;
  canAutoNewestField: boolean;
  fieldSet: Set<SideField>;
  modifyDeleteSide?: 'ours' | 'theirs';
  blockedAuto: boolean;
}

function urlVal(n: SyncNode): string | undefined {
  return n.kind === 'bookmark' ? (n.url ?? '') : undefined;
}

function semanticEq(a: SyncNode, b: SyncNode): boolean {
  return (
    a.kind === b.kind &&
    a.title === b.title &&
    a.parentId === b.parentId &&
    urlVal(a) === urlVal(b)
  );
}

function fieldVal(n: SyncNode, f: SideField): string {
  if (f === 'title') return n.title;
  if (f === 'parentId') return n.parentId;
  return urlVal(n) ?? '';
}

function maxNodeStamp(n: SyncNode): Stamp {
  let m = n.stamps.title;
  for (const s of [n.stamps.url, n.stamps.parent, n.stamps.order]) {
    if (s && compareStamp(s, m) > 0) m = s;
  }
  return m;
}

function maxStampsOf(a: SyncNode, b: SyncNode): NodeStamps {
  const out: NodeStamps = {
    title: cloneStamp(maxStamp(a.stamps.title, b.stamps.title)),
    parent: cloneStamp(maxStamp(a.stamps.parent, b.stamps.parent)),
    order: cloneStamp(maxStamp(a.stamps.order, b.stamps.order)),
  };
  if (a.stamps.url || b.stamps.url) {
    out.url = cloneStamp(
      a.stamps.url && b.stamps.url
        ? maxStamp(a.stamps.url, b.stamps.url)
        : (a.stamps.url ?? b.stamps.url)!,
    );
  }
  return out;
}

function pickOrderKey(o: SyncNode, t: SyncNode, b?: SyncNode): string {
  const cmp = compareStamp(o.stamps.order, t.stamps.order);
  if (cmp > 0) return o.orderKey;
  if (cmp < 0) return t.orderKey;
  if (b) {
    if (o.orderKey !== b.orderKey && t.orderKey === b.orderKey) return o.orderKey;
    if (t.orderKey !== b.orderKey && o.orderKey === b.orderKey) return t.orderKey;
  }
  return o.orderKey < t.orderKey ? o.orderKey : t.orderKey;
}

function kindForFields(fields: string[]): ConflictKind {
  const f = Array.from(new Set(fields)).filter((x) =>
    x === 'title' || x === 'url' || x === 'parentId',
  );
  if (f.length === 1 && fields.length === 1) {
    if (f[0] === 'title') return 'title';
    if (f[0] === 'url') return 'url';
    return 'location';
  }
  if (f.length === 1 && fields.every((x) => x === f[0])) {
    if (f[0] === 'title') return 'title';
    if (f[0] === 'url') return 'url';
    return 'location';
  }
  return 'content';
}

function sideSig(n?: SyncNode | null): Record<string, unknown> {
  if (!n) return { exists: false };
  const out: Record<string, unknown> = {
    exists: true,
    title: n.title,
    parentId: n.parentId,
  };
  if (n.url !== undefined) out.url = n.url;
  return out;
}

function computeFingerprint(
  nodeId: string,
  kind: ConflictKind,
  fields: string[],
  bN?: SyncNode,
  oN?: SyncNode,
  tN?: SyncNode,
): string {
  return sha256Hex(
    canonicalJson({
      nodeId,
      kind,
      fields: [...fields].sort(),
      base: sideSig(bN),
      ours: sideSig(oN),
      theirs: sideSig(tN),
    }),
  );
}

function buildSide(tree: NodeMap, id: string): ConflictSide {
  const n = tree[id];
  if (!n) return { exists: false };
  return {
    exists: true,
    node: cloneNode(n),
    pathLabel: getBreadcrumbPath(tree, id),
  };
}

function buildParentCandidates(tree: NodeMap, nodeId: string): { id: string; pathLabel: string }[] {
  const out: { id: string; pathLabel: string }[] = [];
  for (const vr of VIRTUAL_ROOTS) out.push({ id: vr, pathLabel: virtualRootTitle(vr) });
  const folders: { id: string; pathLabel: string }[] = [];
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n || n.kind !== 'folder' || id === nodeId || isDescendant(tree, nodeId, id)) continue;
    folders.push({ id, pathLabel: getBreadcrumbPath(tree, id) });
  }
  folders.sort((a, b) => (a.pathLabel < b.pathLabel ? -1 : a.pathLabel > b.pathLabel ? 1 : 0));
  return out.concat(folders);
}

function maxOrderKeyOfChildren(tree: NodeMap, parentId: string, excludeId?: string): string | null {
  let maxK: string | null = null;
  for (const c of getChildren(tree, parentId)) {
    if (c.id === excludeId) continue;
    if (maxK === null || c.orderKey > maxK) maxK = c.orderKey;
  }
  return maxK;
}

function parentChainValid(tree: NodeMap, parentId: string, forbidId: string): boolean {
  if (isVirtualRoot(parentId)) return true;
  if (!parentId || parentId === forbidId) return false;
  const seen = new Set<string>([forbidId]);
  let curr: string | undefined = parentId;
  while (curr !== undefined && !isVirtualRoot(curr)) {
    if (seen.has(curr)) return false;
    seen.add(curr);
    const n: SyncNode | undefined = tree[curr];
    if (!n || n.kind !== 'folder') return false;
    curr = n.parentId;
  }
  return curr !== undefined && isVirtualRoot(curr);
}

function findFallbackParent(
  nodeId: string,
  origParentId: string,
  tree: NodeMap,
  base: NodeMap,
): string {
  const seen = new Set<string>([nodeId]);
  let p: string | undefined = origParentId;
  while (p && !seen.has(p)) {
    seen.add(p);
    if (isVirtualRoot(p)) return p;
    if (p in tree && tree[p].kind === 'folder' && parentChainValid(tree, p, nodeId)) {
      return p;
    }
    const next: string | undefined =
      (tree[p] ? tree[p].parentId : undefined) ?? (base[p] ? base[p].parentId : undefined);
    if (!next) break;
    p = next;
  }
  for (const vr of VIRTUAL_ROOTS) {
    if (origParentId === vr) return vr;
  }
  return 'root:other';
}

function findCycleMembers(tree: NodeMap, startId: string): string[] {
  const path: string[] = [];
  const pos = new Map<string, number>();
  let curr: string | undefined = startId;
  while (curr !== undefined && !isVirtualRoot(curr) && curr in tree) {
    const seenAt = pos.get(curr);
    if (seenAt !== undefined) return path.slice(seenAt);
    pos.set(curr, path.length);
    path.push(curr);
    curr = tree[curr].parentId;
  }
  return [];
}

function repairTreeHealthLocal(tree: NodeMap, base: NodeMap, stampFactory?: StampFactory): void {
  for (const k of Object.keys(tree)) {
    if (isVirtualRoot(k)) delete tree[k];
  }
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n) continue;
    if (n.kind !== 'folder' && n.kind !== 'bookmark') n.kind = 'folder';
    if (n.kind === 'bookmark' && typeof n.url !== 'string') n.url = '';
    if (n.kind === 'folder' && 'url' in n) delete n.url;
  }

  const total = Object.keys(tree).length + 1;
  for (let pass = 0; pass < Math.min(total, 20); pass++) {
    let changed = false;
    const ids = Object.keys(tree).sort();
    for (const id of ids) {
      const n = tree[id];
      if (!n) continue;
      if (!parentChainValid(tree, n.parentId, id)) {
        const newParent = findFallbackParent(id, n.parentId, tree, base);
        if (newParent !== n.parentId) {
          n.parentId = newParent;
          n.orderKey = orderKeyBetween(maxOrderKeyOfChildren(tree, newParent, id), null);
          if (stampFactory) {
            n.stamps.parent = stampFactory();
            n.stamps.order = stampFactory();
          }
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  for (let guard = 0; guard < total; guard++) {
    const health = validateTreeHealth(tree);
    if (health.cycleIds.length === 0) break;
    const cycleMembers = findCycleMembers(tree, health.cycleIds[0]);
    const breakIds = cycleMembers.length > 0 ? cycleMembers.slice(0, 1) : [health.cycleIds[0]];
    for (const cid of breakIds) {
      const n = tree[cid];
      if (!n) continue;
      n.parentId = 'root:other';
      n.orderKey = orderKeyBetween(maxOrderKeyOfChildren(tree, 'root:other', cid), null);
      if (stampFactory) {
        n.stamps.parent = stampFactory();
        n.stamps.order = stampFactory();
      }
    }
  }
}

export function mergeSiblingOrder(
  baseIds: string[],
  oursIds: string[],
  theirsIds: string[],
  result: NodeMap,
  parentId: string,
): string[] {
  const inSet = new Set<string>();
  for (const id of Object.keys(result)) {
    const n = result[id];
    if (n && n.parentId === parentId && id !== parentId) inSet.add(id);
  }
  if (inSet.size === 0) return [];
  if (inSet.size === 1) return Array.from(inSet);

  const filterSeq = (seq: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of seq) {
      if (inSet.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };
  const bSeq = filterSeq(baseIds);
  const oSeq = filterSeq(oursIds);
  const tSeq = filterSeq(theirsIds);

  const n = inSet.size;
  if (oSeq.length === n && tSeq.length === n) {
    let sameOT = true;
    for (let i = 0; i < n; i++) {
      if (oSeq[i] !== tSeq[i]) {
        sameOT = false;
        break;
      }
    }
    if (sameOT) return oSeq;
  }

  const ids = Array.from(inSet).sort();
  const idxOf = new Map<string, number>();
  for (let i = 0; i < n; i++) idxOf.set(ids[i], i);

  const bPos = new Int32Array(n).fill(-1);
  const oPos = new Int32Array(n).fill(-1);
  const tPos = new Int32Array(n).fill(-1);
  for (let i = 0; i < bSeq.length; i++) bPos[idxOf.get(bSeq[i])!] = i;
  for (let i = 0; i < oSeq.length; i++) oPos[idxOf.get(oSeq[i])!] = i;
  for (let i = 0; i < tSeq.length; i++) tPos[idxOf.get(tSeq[i])!] = i;

  const prio = new Float64Array(n);
  const orderStamps: Stamp[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const bp = bPos[i];
    const op = oPos[i];
    const tp = tPos[i];
    const cnt = (bp >= 0 ? 1 : 0) + (op >= 0 ? 1 : 0) + (tp >= 0 ? 1 : 0);
    prio[i] = cnt > 0 ? ((bp >= 0 ? bp : 0) + (op >= 0 ? op : 0) + (tp >= 0 ? tp : 0)) / cnt : i;
    orderStamps[i] = result[ids[i]]?.stamps?.order ?? { wall: 0, seq: 0, clientId: '' };
  }

  const adj: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Int32Array(n);
  const dirOf = (pos: Int32Array, i: number, j: number): number => {
    const pi = pos[i];
    const pj = pos[j];
    if (pi < 0 || pj < 0) return 0;
    return pi < pj ? 1 : pi > pj ? -1 : 0;
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dO = dirOf(oPos, i, j);
      const dT = dirOf(tPos, i, j);
      const dB = dirOf(bPos, i, j);
      let dir: number;
      if (dO !== 0 && dT !== 0) {
        if (dO === dT) dir = dO;
        else if (dB !== 0) dir = dO !== dB ? dO : dT;
        else {
          const cmp = compareStamp(orderStamps[i], orderStamps[j]);
          dir = cmp > 0 ? 1 : cmp < 0 ? -1 : i < j ? 1 : -1;
        }
      } else if (dO !== 0) dir = dO;
      else if (dT !== 0) dir = dT;
      else dir = dB !== 0 ? dB : i < j ? 1 : -1;

      if (dir === 1) {
        adj[i].push(j);
        indeg[j]++;
      } else {
        adj[j].push(i);
        indeg[i]++;
      }
    }
  }

  const used = new Uint8Array(n);
  const out: string[] = new Array(n);
  for (let step = 0; step < n; step++) {
    let best = -1;
    for (let k = 0; k < n; k++) {
      if (used[k] || indeg[k] !== 0) continue;
      if (best === -1 || prio[k] < prio[best] || (prio[k] === prio[best] && k < best)) best = k;
    }
    if (best === -1) {
      for (let k = 0; k < n; k++) {
        if (used[k]) continue;
        if (best === -1 || prio[k] < prio[best] || (prio[k] === prio[best] && k < best)) best = k;
      }
    }
    used[best] = 1;
    out[step] = ids[best];
    for (const nb of adj[best]) indeg[nb]--;
  }
  return out;
}

function orderedChildIdsByParent(tree: NodeMap): Map<string, string[]> {
  const grouped = new Map<string, SyncNode[]>();
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n) continue;
    let arr = grouped.get(n.parentId);
    if (!arr) {
      arr = [];
      grouped.set(n.parentId, arr);
    }
    arr.push(n);
  }
  const out = new Map<string, string[]>();
  for (const [pid, arr] of grouped) {
    arr.sort((a, b) => {
      if (a.orderKey < b.orderKey) return -1;
      if (a.orderKey > b.orderKey) return 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    out.set(pid, arr.map((n) => n.id));
  }
  return out;
}

function normalizeTreeSiblingOrderKeys(
  tree: NodeMap,
  base: NodeMap,
  ours: NodeMap,
  theirs: NodeMap,
): void {
  const bMap = orderedChildIdsByParent(base);
  const oMap = orderedChildIdsByParent(ours);
  const tMap = orderedChildIdsByParent(theirs);
  const parents: string[] = [...VIRTUAL_ROOTS];
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (n && n.kind === 'folder' && !isVirtualRoot(id)) parents.push(id);
  }
  for (const p of parents) {
    const orderedIds = mergeSiblingOrder(bMap.get(p) ?? [], oMap.get(p) ?? [], tMap.get(p) ?? [], tree, p);
    if (orderedIds.length === 0) continue;
    const prevKeys: Record<string, string> = {};
    for (const id of orderedIds) prevKeys[id] = tree[id].orderKey;
    const nextKeys = assignOrderKeys(orderedIds, prevKeys);
    for (const id of orderedIds) tree[id].orderKey = nextKeys[id];
  }
}

export function merge(
  base: NodeMap,
  ours: NodeMap,
  theirs: NodeMap,
  options?: Partial<MergeOptions>,
  knownResolutions?: ResolutionRecord[],
  context?: { oursDeletionStamps?: Record<string, Stamp>; theirsDeletionStamps?: Record<string, Stamp> },
): MergeResult {
  const bTree = cloneTree(base);
  const oTree = cloneTree(ours);
  const tTree = cloneTree(theirs);
  const opts: MergeOptions = { ...DEFAULT_MERGE_OPTIONS, ...(options ?? {}) };

  const knownMap = new Map<string, ResolutionRecord>();
  for (const rec of knownResolutions ?? []) {
    const existing = knownMap.get(rec.conflictFingerprint);
    if (!existing || rec.resolvedAt >= existing.resolvedAt) {
      knownMap.set(rec.conflictFingerprint, rec);
    }
  }

  const result: NodeMap = {};
  const candidates = new Map<string, Candidate>();

  const makeConflict = (params: {
    nodeId: string;
    kind: ConflictKind;
    fields: string[];
    reason: string;
    groupFolderId?: string;
    groupFolderTitle?: string;
  }): MergeConflict => {
    const { nodeId, kind, fields, reason } = params;
    const bN = bTree[nodeId];
    const oN = oTree[nodeId];
    const tN = tTree[nodeId];
    const fp = computeFingerprint(nodeId, kind, fields, bN, oN, tN);
    const c: MergeConflict = {
      id: fp,
      fingerprint: fp,
      nodeId,
      kind,
      fields: [...fields],
      base: buildSide(bTree, nodeId),
      ours: buildSide(oTree, nodeId),
      theirs: buildSide(tTree, nodeId),
      parentCandidates: buildParentCandidates(oTree, nodeId),
      reason,
    };
    if (params.groupFolderId !== undefined) c.groupFolderId = params.groupFolderId;
    if (params.groupFolderTitle !== undefined) c.groupFolderTitle = params.groupFolderTitle;
    return c;
  };

  const recomputeConflictId = (c: MergeConflict): void => {
    const fp = computeFingerprint(
      c.nodeId,
      c.kind,
      c.fields,
      bTree[c.nodeId],
      oTree[c.nodeId],
      tTree[c.nodeId],
    );
    c.fingerprint = fp;
    c.id = fp;
  };

  const registerCandidate = (
    nodeId: string,
    conflict: MergeConflict,
    extra: { canAutoNewestField: boolean; fieldSet?: SideField[]; modifyDeleteSide?: 'ours' | 'theirs' },
  ) => {
    candidates.set(nodeId, {
      conflict,
      canAutoNewestField: extra.canAutoNewestField,
      fieldSet: new Set((extra.fieldSet ?? []).filter((f): f is SideField => f === 'title' || f === 'url' || f === 'parentId')),
      modifyDeleteSide: extra.modifyDeleteSide,
      blockedAuto: false,
    });
  };

  const findDeletedGroupFolder = (
    nodeId: string,
    deletedSideTree: NodeMap,
  ): { id: string; title: string } | undefined => {
    const bNode = bTree[nodeId];
    if (!bNode) return undefined;
    const visited = new Set<string>();
    let curr: string | undefined = bNode.parentId;
    while (curr && !isVirtualRoot(curr) && !visited.has(curr)) {
      visited.add(curr);
      const f: SyncNode | undefined = bTree[curr];
      if (f && f.kind === 'folder' && !(curr in deletedSideTree)) {
        return { id: f.id, title: f.title };
      }
      curr = f ? f.parentId : undefined;
    }
    return undefined;
  };

  const allIds = Array.from(new Set([...Object.keys(bTree), ...Object.keys(oTree), ...Object.keys(tTree)])).sort();

  for (const id of allIds) {
    if (isVirtualRoot(id)) continue;
    const inB = id in bTree && !!bTree[id];
    const inO = id in oTree && !!oTree[id];
    const inT = id in tTree && !!tTree[id];
    const bN = bTree[id];
    const oN = oTree[id];
    const tN = tTree[id];

    if (!inO && !inT) continue;

    if (!inB) {
      if (inO && !inT) {
        result[id] = cloneNode(oN!);
      } else if (!inO && inT) {
        result[id] = cloneNode(tN!);
      } else {
        const diffFields: string[] = [];
        const kindDiff = oN!.kind !== tN!.kind;
        if (oN!.title !== tN!.title) diffFields.push('title');
        const urlRelevant = oN!.kind === 'bookmark' || tN!.kind === 'bookmark';
        if (urlRelevant && urlVal(oN!) !== urlVal(tN!)) diffFields.push('url');
        if (oN!.parentId !== tN!.parentId) diffFields.push('parentId');

        if (!kindDiff && diffFields.length === 0) {
          const stamps = maxStampsOf(oN!, tN!);
          const node: SyncNode = {
            id,
            kind: oN!.kind,
            parentId: oN!.parentId,
            orderKey: pickOrderKey(oN!, tN!),
            title: oN!.title,
            stamps,
          };
          if (node.kind === 'bookmark') node.url = oN!.url ?? '';
          result[id] = node;
        } else {
          const cKind: ConflictKind = kindDiff ? 'content' : kindForFields(diffFields);
          const fields = diffFields.length > 0 ? diffFields : ['title'];
          const c = makeConflict({
            nodeId: id,
            kind: cKind,
            fields,
            reason: kindDiff
              ? '两端并发新增同一标识节点但类型不同'
              : '两端并发新增同一标识节点但字段值不一致：' + fields.join(', '),
          });
          registerCandidate(id, c, { canAutoNewestField: !kindDiff, fieldSet: fields as SideField[] });
          if (oTree[id]) result[id] = cloneNode(oTree[id]);
        }
      }
      continue;
    }

    if (!inO || !inT) {
      const oursDeleted = !inO;
      const surv = oursDeleted ? tN! : oN!;
      if (semanticEq(surv, bN!)) {
        continue;
      }
      const gf = findDeletedGroupFolder(id, oursDeleted ? oTree : tTree);
      const c = makeConflict({
        nodeId: id,
        kind: 'modify-delete',
        fields: ['existence'],
        reason: '一端删除了该节点，另一端对其进行了修改',
        groupFolderId: gf?.id,
        groupFolderTitle: gf?.title,
      });
      registerCandidate(id, c, {
        canAutoNewestField: false,
        modifyDeleteSide: oursDeleted ? 'ours' : 'theirs',
      });
      if (oTree[id]) result[id] = cloneNode(oTree[id]);
      continue;
    }

    const kindChangedO = oN!.kind !== bN!.kind;
    const kindChangedT = tN!.kind !== bN!.kind;
    const kindConflict = kindChangedO && kindChangedT && oN!.kind !== tN!.kind;
    const mergedKind: SyncNodeKind = kindChangedO ? oN!.kind : kindChangedT ? tN!.kind : bN!.kind;

    const fieldsConsidered: SideField[] = ['title'];
    if (bN!.kind === 'bookmark' || oN!.kind === 'bookmark' || tN!.kind === 'bookmark') {
      fieldsConsidered.push('url');
    }
    fieldsConsidered.push('parentId');

    const oChanged = fieldsConsidered.filter((f) => fieldVal(oN!, f) !== fieldVal(bN!, f));
    const tChanged = fieldsConsidered.filter((f) => fieldVal(tN!, f) !== fieldVal(bN!, f));

    const mergeFieldVal = (f: SideField): string => {
      const oc = oChanged.includes(f);
      const tc = tChanged.includes(f);
      if (tc && !oc) return fieldVal(tN!, f);
      return fieldVal(oN!, f);
    };

    let conflictFields: SideField[] = [];
    if (kindConflict) {
      conflictFields = oChanged.length > 0 ? oChanged : ['title'];
    } else if (oChanged.length > 0 && tChanged.length > 0) {
      if (opts.strictNodeConflict) {
        conflictFields = fieldsConsidered.filter((f) => fieldVal(oN!, f) !== fieldVal(tN!, f));
      } else {
        conflictFields = fieldsConsidered.filter(
          (f) => oChanged.includes(f) && tChanged.includes(f) && fieldVal(oN!, f) !== fieldVal(tN!, f),
        );
      }
    }

    if (kindConflict || conflictFields.length > 0) {
      const fields: string[] = [...conflictFields];
      const cKind: ConflictKind = kindConflict ? 'content' : kindForFields(fields);
      const reason =
        opts.strictNodeConflict && oChanged.length > 0 && tChanged.length > 0 && !kindConflict
          ? '严格节点冲突模式下两端同时修改了该节点：' + fields.join(', ')
          : kindConflict
            ? '两端并发修改了节点类型'
            : '两端同时修改了相同字段且值不同：' + fields.join(', ');
      const c = makeConflict({ nodeId: id, kind: cKind, fields, reason });
      const pureField = !kindConflict && conflictFields.every((f) => f === 'title' || f === 'url' || f === 'parentId');
      registerCandidate(id, c, {
        canAutoNewestField: pureField,
        fieldSet: fields as SideField[],
      });
      if (oTree[id]) result[id] = cloneNode(oTree[id]);
      continue;
    }

    const stamps = maxStampsOf(oN!, tN!);
    const node: SyncNode = {
      id,
      kind: mergedKind,
      parentId: mergeFieldVal('parentId'),
      orderKey: pickOrderKey(oN!, tN!, bN!),
      title: mergeFieldVal('title'),
      stamps,
    };
    if (mergedKind === 'bookmark') {
      node.url = mergeFieldVal('url');
      if (!stamps.url) stamps.url = cloneStamp(stamps.title);
    }
    result[id] = node;
  }

  if (opts.dedupeConcurrentUrl) {
    const groups = new Map<string, string[]>();
    for (const id of Object.keys(result)) {
      if (id in bTree) continue;
      const n = result[id];
      if (!n || n.kind !== 'bookmark') continue;
      const u = n.url ?? '';
      if (!u) continue;
      const gk = n.parentId + '|' + normalizeUrl(u);
      const arr = groups.get(gk);
      if (arr) arr.push(id);
      else groups.set(gk, [id]);
    }
    for (const ids of groups.values()) {
      if (ids.length < 2) continue;
      const oursAdds = ids.filter((id) => id in oTree);
      const theirsAdds = ids.filter((id) => id in tTree);
      if (oursAdds.length === 0 || theirsAdds.length === 0) continue;
      const sortedIds = [...ids].sort();
      const keepId = sortedIds[0];
      let titleWinner = result[keepId];
      for (const id of sortedIds) {
        if (compareStamp(result[id].stamps.title, titleWinner.stamps.title) > 0) {
          titleWinner = result[id];
        }
      }
      const kept = cloneNode(titleWinner);
      kept.id = keepId;
      kept.title = titleWinner.title;
      result[keepId] = kept;
      for (const id of sortedIds) {
        if (id === keepId) continue;
        delete result[id];
        candidates.delete(id);
      }
      candidates.delete(keepId);
    }
  }

  for (const id of Object.keys(result)) {
    const n = result[id];
    if (!n) continue;
    if (isVirtualRoot(n.parentId)) continue;
    const p = result[n.parentId];
    if (p && p.kind === 'folder' && n.parentId !== id) continue;

    const existing = candidates.get(id);
    if (existing) {
      if (!existing.conflict.fields.includes('parentId')) existing.conflict.fields.push('parentId');
      existing.conflict.reason += '；目标父文件夹已被删除或不存在';
      if (existing.conflict.kind === 'location' || existing.conflict.kind === 'modify-delete') {
        existing.conflict.kind = 'parent-deleted';
      }
      existing.conflict.groupFolderId = existing.conflict.groupFolderId ?? n.parentId;
      existing.conflict.groupFolderTitle = existing.conflict.groupFolderTitle ?? bTree[n.parentId]?.title;
      existing.canAutoNewestField = false;
      existing.blockedAuto = true;
      recomputeConflictId(existing.conflict);
    } else {
      const gf = n.parentId in bTree && bTree[n.parentId].kind === 'folder'
        ? { id: n.parentId, title: bTree[n.parentId].title }
        : undefined;
      const c = makeConflict({
        nodeId: id,
        kind: 'parent-deleted',
        fields: ['parentId'],
        reason: '目标父文件夹已被删除或不存在',
        groupFolderId: gf?.id,
        groupFolderTitle: gf?.title,
      });
      registerCandidate(id, c, { canAutoNewestField: false });
      candidates.get(id)!.blockedAuto = true;
      if (oTree[id]) result[id] = cloneNode(oTree[id]);
      else delete result[id];
    }
  }

  const cycleHealth = validateTreeHealth(result);
  for (const cid of cycleHealth.cycleIds) {
    const existing = candidates.get(cid);
    if (existing) {
      if (!existing.conflict.reason.includes('循环')) {
        existing.conflict.reason += '；并发移动导致目录循环引用';
      }
      existing.conflict.kind = 'cycle';
      if (!existing.conflict.fields.includes('parentId')) existing.conflict.fields.push('parentId');
      existing.canAutoNewestField = false;
      existing.blockedAuto = true;
      recomputeConflictId(existing.conflict);
    } else {
      const c = makeConflict({
        nodeId: cid,
        kind: 'cycle',
        fields: ['parentId'],
        reason: '并发移动导致目录循环引用',
      });
      registerCandidate(cid, c, { canAutoNewestField: false });
      candidates.get(cid)!.blockedAuto = true;
    }
  }

  const remaining: MergeConflict[] = [];
  const autoResolutions: ResolutionRecord[] = [];
  const sortedCandIds = Array.from(candidates.keys()).sort();

  for (const nodeId of sortedCandIds) {
    const cand = candidates.get(nodeId)!;
    const c = cand.conflict;
    const fp = c.fingerprint;

    if (opts.reuseResolutions && knownMap.has(fp)) {
      const rec = knownMap.get(fp)!;
      let ok = false;
      let outNode: SyncNode | null = null;
      if (rec.resultNode === null) {
        ok = true;
        outNode = null;
      } else {
        const rn = cloneNode(rec.resultNode);
        rn.id = nodeId;
        if (rn.kind === 'bookmark' && typeof rn.url !== 'string') rn.url = '';
        if (rn.kind === 'folder') delete rn.url;
        const parentOk =
          isVirtualRoot(rn.parentId) ||
          (rn.parentId !== nodeId && rn.parentId in result && result[rn.parentId].kind === 'folder');
        if (parentOk) {
          const tempTree: NodeMap = { ...result, [nodeId]: rn };
          ok = parentChainValid(tempTree, rn.parentId, nodeId);
        }
        if (ok) outNode = rn;
      }
      if (ok) {
        if (outNode) result[nodeId] = cloneNode(outNode);
        else delete result[nodeId];
        autoResolutions.push({
          conflictFingerprint: fp,
          nodeId,
          kind: c.kind,
          choice: 'reuse-memory',
          resultNode: outNode ? cloneNode(outNode) : null,
          resolvedAt: rec.resolvedAt,
          resolvedBy: rec.resolvedBy,
        });
        continue;
      }
    }

    if (opts.conflictPolicy === 'newest-wins' && !cand.blockedAuto) {
      if (c.kind === 'modify-delete' && cand.modifyDeleteSide) {
        const delStamp =
          cand.modifyDeleteSide === 'ours'
            ? context?.oursDeletionStamps?.[nodeId]
            : context?.theirsDeletionStamps?.[nodeId];
        const survNode = cand.modifyDeleteSide === 'ours' ? tTree[nodeId] : oTree[nodeId];
        if (delStamp && survNode) {
          const survStamp = maxNodeStamp(survNode);
          const delNewer = compareStamp(delStamp, survStamp) > 0;
          const winnerStamp = delNewer ? delStamp : survStamp;
          const outNode = delNewer ? null : cloneNode(survNode);
          if (outNode) result[nodeId] = outNode;
          else delete result[nodeId];
          autoResolutions.push({
            conflictFingerprint: fp,
            nodeId,
            kind: c.kind,
            choice: 'auto-newest',
            resultNode: outNode ? cloneNode(outNode) : null,
            resolvedAt: winnerStamp.wall,
            resolvedBy: winnerStamp.clientId || 'auto',
          });
          continue;
        }
      } else if (cand.canAutoNewestField) {
        const oN = oTree[nodeId];
        const tN = tTree[nodeId];
        const bN = bTree[nodeId];
        if (oN && tN) {
          const winnerStamps: Stamp[] = [];
          const resolvedByCandidates: string[] = [];

          const resolveField = (
            f: SideField,
            oStamp: Stamp,
            tStamp: Stamp,
          ): { val: string; stamp: Stamp } => {
            if (cand.fieldSet.has(f)) {
              const oWins = compareStamp(oStamp, tStamp) >= 0;
              const wStamp = oWins ? oStamp : tStamp;
              winnerStamps.push(wStamp);
              resolvedByCandidates.push(wStamp.clientId);
              return { val: oWins ? fieldVal(oN, f) : fieldVal(tN, f), stamp: cloneStamp(wStamp) };
            }
            const oc = bN ? fieldVal(oN, f) !== fieldVal(bN, f) : true;
            const tc = bN ? fieldVal(tN, f) !== fieldVal(bN, f) : false;
            const val = tc && !oc ? fieldVal(tN, f) : fieldVal(oN, f);
            return { val, stamp: cloneStamp(maxStamp(oStamp, tStamp)) };
          };

          const tRes = resolveField('title', oN.stamps.title, tN.stamps.title);
          const pRes = resolveField('parentId', oN.stamps.parent, tN.stamps.parent);
          const oU = oN.stamps.url ?? oN.stamps.title;
          const tU = tN.stamps.url ?? tN.stamps.title;
          const uRes = resolveField('url', oU, tU);

          const mergedKind: SyncNodeKind = bN
            ? oN.kind !== bN.kind
              ? oN.kind
              : tN.kind !== bN.kind
                ? tN.kind
                : bN.kind
            : oN.kind;

          const orderStamp = cloneStamp(maxStamp(oN.stamps.order, tN.stamps.order));
          const orderKey = pickOrderKey(oN, tN, bN);
          const stamps: NodeStamps = {
            title: tRes.stamp,
            parent: pRes.stamp,
            order: orderStamp,
          };
          if (mergedKind === 'bookmark') stamps.url = uRes.stamp;

          const resNode: SyncNode = {
            id: nodeId,
            kind: mergedKind,
            parentId: pRes.val,
            orderKey,
            title: tRes.val,
            stamps,
          };
          if (mergedKind === 'bookmark') resNode.url = uRes.val;

          let resolvedAt = 0;
          for (const s of winnerStamps) if (s.wall > resolvedAt) resolvedAt = s.wall;
          if (winnerStamps.length === 0) resolvedAt = orderStamp.wall;
          const resolvedBy = resolvedByCandidates[0] || 'auto';
          result[nodeId] = cloneNode(resNode);
          autoResolutions.push({
            conflictFingerprint: fp,
            nodeId,
            kind: c.kind,
            choice: 'auto-newest',
            resultNode: cloneNode(resNode),
            resolvedAt,
            resolvedBy,
          });
          continue;
        }
      }
    }

    remaining.push(c);
    if (oTree[nodeId]) result[nodeId] = cloneNode(oTree[nodeId]);
    else delete result[nodeId];
  }

  if (remaining.length === 0) {
    repairTreeHealthLocal(result, bTree);
  }

  normalizeTreeSiblingOrderKeys(result, bTree, oTree, tTree);

  remaining.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const stats: CommitStats = compareTreesForStats(base, result);

  return {
    tree: result,
    conflicts: remaining,
    resolutions: autoResolutions,
    stats,
  };
}

export function finalizeWithDecisions(input: {
  base: NodeMap;
  autoMergedTree: NodeMap;
  conflicts: MergeConflict[];
  decisions: Record<string, ConflictDecision>;
  stampFactory: StampFactory;
  authorClientId: string;
  existingResolutions?: ResolutionRecord[];
}): { tree: NodeMap; resolutions: ResolutionRecord[]; unresolved: MergeConflict[] } {
  const base = cloneTree(input.base);
  const tree: NodeMap = cloneTree(input.autoMergedTree);
  const unresolved: MergeConflict[] = [];
  const processed: { conflict: MergeConflict; choice: string }[] = [];

  const applySide = (nodeId: string, side: ConflictSide) => {
    if (side.exists && side.node) {
      const n = cloneNode(side.node);
      n.id = nodeId;
      if (n.kind === 'bookmark' && typeof n.url !== 'string') n.url = '';
      if (n.kind === 'folder') delete n.url;
      tree[nodeId] = n;
    } else {
      delete tree[nodeId];
    }
  };

  for (const conflict of input.conflicts) {
    const decision = input.decisions[conflict.id] ?? input.decisions[conflict.fingerprint];
    if (!decision) {
      unresolved.push(conflict);
      continue;
    }

    if (decision.type === 'ours') {
      applySide(conflict.nodeId, conflict.ours);
      processed.push({ conflict, choice: 'ours' });
    } else if (decision.type === 'theirs') {
      applySide(conflict.nodeId, conflict.theirs);
      processed.push({ conflict, choice: 'theirs' });
    } else if (decision.type === 'delete') {
      delete tree[conflict.nodeId];
      processed.push({ conflict, choice: 'delete' });
    } else if (decision.type === 'custom') {
      const tpl =
        conflict.ours.node ??
        conflict.theirs.node ??
        tree[conflict.nodeId] ??
        conflict.base.node;
      if (!tpl) {
        unresolved.push(conflict);
        continue;
      }
      const bNode = base[conflict.nodeId];
      const kind: SyncNodeKind = tpl.kind === 'bookmark' ? 'bookmark' : 'folder';
      const title = decision.title;
      const desiredParent = decision.parentId;

      const finalParent = parentChainValid(tree, desiredParent, conflict.nodeId)
        ? desiredParent
        : findFallbackParent(conflict.nodeId, tpl.parentId, tree, base);

      const orderKey =
        decision.parentId !== tpl.parentId
          ? orderKeyBetween(maxOrderKeyOfChildren(tree, finalParent, conflict.nodeId), null)
          : tpl.orderKey;

      const stamps: NodeStamps = {
        title: !bNode || title !== bNode.title ? input.stampFactory() : cloneStamp(tpl.stamps.title),
        parent: !bNode || finalParent !== bNode.parentId ? input.stampFactory() : cloneStamp(tpl.stamps.parent),
        order: orderKey !== tpl.orderKey ? input.stampFactory() : cloneStamp(tpl.stamps.order),
      };

      const node: SyncNode = {
        id: conflict.nodeId,
        kind,
        parentId: finalParent,
        orderKey,
        title,
        stamps,
      };
      if (kind === 'bookmark') {
        const url = decision.url ?? tpl.url ?? '';
        node.url = url;
        stamps.url = !bNode || bNode.kind !== 'bookmark' || url !== (bNode.url ?? '')
          ? input.stampFactory()
          : cloneStamp(tpl.stamps.url ?? tpl.stamps.title);
      }
      tree[conflict.nodeId] = node;
      processed.push({ conflict, choice: 'custom' });
    }
  }

  repairTreeHealthLocal(tree, base, input.stampFactory);
  normalizeTreeSiblingOrderKeys(tree, base, tree, tree);

  const now = Date.now();
  const combined: ResolutionRecord[] = [];
  for (const r of input.existingResolutions ?? []) combined.push({ ...r });
  for (const p of processed) {
    const n = tree[p.conflict.nodeId];
    combined.push({
      conflictFingerprint: p.conflict.fingerprint,
      nodeId: p.conflict.nodeId,
      kind: p.conflict.kind,
      choice: p.choice,
      resultNode: n ? cloneNode(n) : null,
      resolvedAt: now,
      resolvedBy: input.authorClientId,
    });
  }

  const byFp = new Map<string, ResolutionRecord>();
  for (const r of combined) {
    const prev = byFp.get(r.conflictFingerprint);
    if (!prev || r.resolvedAt >= prev.resolvedAt) byFp.set(r.conflictFingerprint, r);
  }

  return {
    tree,
    resolutions: Array.from(byFp.values()),
    unresolved,
  };
}

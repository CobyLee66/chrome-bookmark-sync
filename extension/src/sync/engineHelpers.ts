import type {
  CommitStats,
  MergeConflict,
  NodeMap,
  ResolutionRecord,
  Stamp,
  StampFactory,
  SyncNode,
} from '@bookmark-sync/shared/types';
import { cloneNode, cloneTree, isVirtualRoot, normalizeUrl } from '@bookmark-sync/shared/tree';
import { compareStamp } from '@bookmark-sync/shared/stamp';
import { applyLocalObservationToBranch } from '@bookmark-sync/shared/localDiff';
import type { EventHint, ObservedState } from '@bookmark-sync/shared/localDiff';
import type { Settings } from '../storage/settings';
import type { SyncReport } from '../storage/db';

export const WEEK_MS = 7 * 24 * 3600 * 1000;

export function isBackendConfigured(s: Settings): boolean {
  if (s.backendType === 'local-file') return Boolean(s.localRepoDir && s.localRepoDir.trim());
  return Boolean(s.weiyunToken && s.weiyunToken.trim());
}

export function makeSyncReport(
  init: Partial<SyncReport> & { status: SyncReport['status'] },
  startedAt: number,
): SyncReport {
  const defaultOk = init.status !== 'error' && init.status !== 'not-configured' && init.status !== 'paused';
  const report: SyncReport = {
    ok: init.ok ?? defaultOk,
    status: init.status,
    startedAt,
    finishedAt: Date.now(),
    message: init.message ?? '',
  };
  if (init.stats !== undefined) report.stats = init.stats;
  if (init.conflictCount !== undefined) report.conflictCount = init.conflictCount;
  if (init.commitId !== undefined) report.commitId = init.commitId;
  if (init.applyErrors !== undefined) report.applyErrors = init.applyErrors;
  if (init.warnings !== undefined) report.warnings = init.warnings;
  if (init.needsConfirmReason !== undefined) report.needsConfirmReason = init.needsConfirmReason;
  return report;
}

export function statsSum(s: CommitStats): number {
  return (s.added || 0) + (s.modified || 0) + (s.moved || 0) + (s.deleted || 0);
}

export function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  for (const x of b) if (!set.has(x)) return false;
  return true;
}

export function dedupeConflicts(list: MergeConflict[]): MergeConflict[] {
  const seenId = new Set<string>();
  const seenNode = new Set<string>();
  const out: MergeConflict[] = [];
  for (const c of list) {
    if (seenId.has(c.id)) continue;
    if (seenNode.has(c.nodeId)) continue;
    seenId.add(c.id);
    seenNode.add(c.nodeId);
    out.push(c);
  }
  return out;
}

export function dedupeResolutions(list: ResolutionRecord[]): ResolutionRecord[] {
  const byFp = new Map<string, ResolutionRecord>();
  for (const r of list) {
    const prev = byFp.get(r.conflictFingerprint);
    if (!prev || r.resolvedAt >= prev.resolvedAt) byFp.set(r.conflictFingerprint, r);
  }
  return Array.from(byFp.values());
}

export function pruneDeletionStamps(
  stamps: Record<string, Stamp>,
  now: number,
  maxAgeMs = WEEK_MS,
): Record<string, Stamp> {
  const cutoff = now - maxAgeMs;
  const out: Record<string, Stamp> = {};
  for (const id of Object.keys(stamps ?? {})) {
    const st = stamps[id];
    if (st && typeof st.wall === 'number' && st.wall >= cutoff) out[id] = { ...st };
  }
  return out;
}

export function collectLocalDeletionStamps(
  previous: ObservedState,
  nextTree: NodeMap,
  currentStamps: Record<string, Stamp>,
  hints: EventHint[],
  sf: StampFactory,
  now: number,
): Record<string, Stamp> {
  const merged: Record<string, Stamp> = { ...currentStamps };
  for (const id of Object.keys(previous.tree)) {
    if (id in nextTree) continue;
    const chromeId = previous.mapping.byNodeId[id];
    let wall: number | undefined;
    if (chromeId) {
      for (const h of hints) {
        if (h.kind !== 'removed' || h.chromeId !== chromeId) continue;
        if (typeof h.time !== 'number' || h.time > now + 60000) continue;
        if (wall === undefined || h.time > wall) wall = h.time;
      }
    }
    const w = wall !== undefined ? wall : now;
    const st = sf(w);
    st.wall = w;
    const existing = merged[id];
    if (!existing || existing.wall <= w) merged[id] = st;
  }
  return pruneDeletionStamps(merged, now);
}

export function ensureValidParents(input: NodeMap): NodeMap {
  const tree: NodeMap = {};
  for (const id of Object.keys(input)) {
    if (isVirtualRoot(id)) continue;
    const n = input[id];
    if (n && (n.kind === 'folder' || n.kind === 'bookmark')) tree[id] = cloneNode(n);
  }
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (n.kind === 'bookmark') n.url = n.url ?? '';
    else delete n.url;
    if (n.parentId === id) n.parentId = 'root:other';
    if (!isVirtualRoot(n.parentId)) {
      let curr: string = n.parentId;
      const seen = new Set<string>([id]);
      let ok = false;
      for (let step = 0; step < Object.keys(tree).length + 2; step++) {
        if (isVirtualRoot(curr)) {
          ok = true;
          break;
        }
        if (seen.has(curr)) break;
        seen.add(curr);
        const p = tree[curr];
        if (!p || p.kind !== 'folder') break;
        curr = p.parentId;
      }
      if (!ok) n.parentId = isVirtualRoot(n.parentId) ? n.parentId : 'root:other';
    }
  }
  return tree;
}

export function buildVerifiedTree(
  targetTree: NodeMap,
  preApplyTree: NodeMap,
  postApplyTree: NodeMap,
  unappliedNodeIds: string[],
): NodeMap {
  let merged = applyLocalObservationToBranch(preApplyTree, postApplyTree, targetTree);
  for (const id of unappliedNodeIds) {
    if (targetTree[id]) merged[id] = cloneNode(targetTree[id]);
    else delete merged[id];
  }
  merged = ensureValidParents(merged);
  return merged;
}

export function countNodeKinds(tree: NodeMap): { folders: number; bookmarks: number } {
  let folders = 0;
  let bookmarks = 0;
  for (const id of Object.keys(tree)) {
    const n = tree[id];
    if (!n) continue;
    if (n.kind === 'folder') folders += 1;
    else if (n.kind === 'bookmark') bookmarks += 1;
  }
  return { folders, bookmarks };
}

function virtualRootOfNode(tree: NodeMap, node: SyncNode): string {
  let curr: string | undefined = node.parentId;
  const seen = new Set<string>([node.id]);
  while (curr && !seen.has(curr)) {
    if (isVirtualRoot(curr)) return curr;
    seen.add(curr);
    const p: SyncNode | undefined = tree[curr];
    if (!p) break;
    curr = p.parentId;
  }
  return 'root:other';
}

function minStamp(a: Stamp, b: Stamp): Stamp {
  return compareStamp(a, b) <= 0 ? { ...a } : { ...b };
}

export function buildSmartAlignment(
  localTree: NodeMap,
  remoteTree: NodeMap,
): { syntheticBase: NodeMap; alignedLocal: NodeMap; alignedRemote: NodeMap } {
  const groupByUrl = (tree: NodeMap): Map<string, SyncNode[]> => {
    const m = new Map<string, SyncNode[]>();
    for (const id of Object.keys(tree)) {
      const n = tree[id];
      if (!n || n.kind !== 'bookmark') continue;
      const u = normalizeUrl(n.url);
      if (!u) continue;
      const arr = m.get(u);
      if (arr) arr.push(n);
      else m.set(u, [n]);
    }
    return m;
  };

  const localGroups = groupByUrl(localTree);
  const remoteGroups = groupByUrl(remoteTree);
  const remoteUnique = new Map<string, SyncNode>();
  for (const [u, arr] of remoteGroups) {
    if (arr.length === 1) remoteUnique.set(u, arr[0]);
  }

  const alignedLocal: NodeMap = cloneTree(localTree);
  const alignedRemote: NodeMap = cloneTree(remoteTree);
  const syntheticBase: NodeMap = {};

  const urls = Array.from(localGroups.keys()).sort();
  for (const u of urls) {
    const lArr = localGroups.get(u) ?? [];
    if (lArr.length !== 1) continue;
    const lNode = lArr[0];
    const rNode = remoteUnique.get(u);
    if (!rNode) continue;

    const commonId = lNode.id < rNode.id ? lNode.id : rNode.id;
    const lp = lNode.parentId;
    const rp = rNode.parentId;
    const commonParent = lp === rp && isVirtualRoot(lp) ? lp : virtualRootOfNode(localTree, lNode);

    const localCopy = cloneNode(lNode);
    localCopy.id = commonId;
    localCopy.parentId = commonParent;

    const remoteCopy = cloneNode(rNode);
    remoteCopy.id = commonId;
    remoteCopy.parentId = commonParent;

    if (lNode.id !== commonId) delete alignedLocal[lNode.id];
    if (rNode.id !== commonId) delete alignedRemote[rNode.id];
    alignedLocal[commonId] = localCopy;
    alignedRemote[commonId] = remoteCopy;

    const baseNode: SyncNode = {
      id: commonId,
      kind: 'bookmark',
      parentId: commonParent,
      orderKey: lNode.orderKey < rNode.orderKey ? lNode.orderKey : rNode.orderKey,
      title: lNode.title === rNode.title ? lNode.title : rNode.title,
      url: lNode.url ?? '',
      stamps: {
        title: minStamp(lNode.stamps.title, rNode.stamps.title),
        parent: minStamp(lNode.stamps.parent, rNode.stamps.parent),
        order: minStamp(lNode.stamps.order, rNode.stamps.order),
        url: minStamp(lNode.stamps.url ?? lNode.stamps.title, rNode.stamps.url ?? rNode.stamps.title),
      },
    };
    syntheticBase[commonId] = baseNode;
  }

  return { syntheticBase: ensureValidParents(syntheticBase), alignedLocal: ensureValidParents(alignedLocal), alignedRemote: ensureValidParents(alignedRemote) };
}

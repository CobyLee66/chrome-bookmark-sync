import type {
  CommitStats,
  MergeConflict,
  NodeMap,
  ResolutionRecord,
  Stamp,
  StampFactory,
} from '@bookmark-sync/shared/types';
import { cloneNode, isVirtualRoot } from '@bookmark-sync/shared/tree';
import { applyLocalObservationToBranch } from '@bookmark-sync/shared/localDiff';
import type { EventHint, ObservedState } from '@bookmark-sync/shared/localDiff';
import type { Settings } from '../storage/settings';
import type { SyncReport } from '../storage/db';

export {
  buildSmartAlignment,
  buildRemoteWinsOnboardingTarget,
} from '@bookmark-sync/shared/align';
export type { SmartAlignment } from '@bookmark-sync/shared/align';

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
  }

  const directParentValid = (id: string): boolean => {
    const pid = tree[id].parentId;
    if (isVirtualRoot(pid)) return true;
    if (!pid || pid === id) return false;
    const p = tree[pid];
    return Boolean(p && p.kind === 'folder');
  };

  const fallbackParentFor = (id: string): string => {
    const chainToId = (targetPid: string): boolean => {
      let curr: string | undefined = targetPid;
      const seen = new Set<string>();
      while (curr && !isVirtualRoot(curr) && !seen.has(curr)) {
        if (curr === id) return true;
        seen.add(curr);
        curr = tree[curr]?.parentId;
      }
      return false;
    };
    let anc: string | undefined = input[id]?.parentId;
    const seen = new Set<string>([id]);
    while (anc && !seen.has(anc)) {
      if (isVirtualRoot(anc)) return anc;
      seen.add(anc);
      if (tree[anc] && tree[anc].kind === 'folder' && !chainToId(anc)) return anc;
      anc = input[anc]?.parentId;
    }
    return 'root:other';
  };

  const ids = Object.keys(tree).sort();
  for (let pass = 0; pass <= ids.length; pass++) {
    let changed = false;
    for (const id of ids) {
      if (directParentValid(id)) continue;
      const fp = fallbackParentFor(id);
      if (tree[id].parentId !== fp) {
        tree[id].parentId = fp;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const done = new Set<string>();
  for (const startId of ids) {
    if (done.has(startId)) continue;
    const path: string[] = [];
    const pos = new Map<string, number>();
    let curr: string | undefined = startId;
    while (curr !== undefined && !isVirtualRoot(curr) && !done.has(curr) && tree[curr]) {
      if (pos.has(curr)) {
        const last = path[path.length - 1];
        if (last && tree[last]) {
          tree[last].parentId = isVirtualRoot(tree[last].parentId) ? tree[last].parentId : 'root:other';
        }
        break;
      }
      pos.set(curr, path.length);
      path.push(curr);
      curr = tree[curr].parentId;
    }
    for (const x of path) done.add(x);
  }

  for (const id of ids) {
    if (!directParentValid(id)) tree[id].parentId = 'root:other';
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

import type {
  Commit,
  CommitStats,
  ConflictDecision,
  MergeConflict,
  MergeOptions,
  NodeMap,
  PendingMerge,
  ResolutionRecord,
  Snapshot,
  SyncNode,
} from '@bookmark-sync/shared/types';
import { canonicalJson, createCommit, sha256Hex } from '@bookmark-sync/shared/canonical';
import {
  computeCompactionKeep,
  filterMaximalIds,
  isAncestor,
  lowestCommonAncestors,
  minimalMaximalParents,
} from '@bookmark-sync/shared/dag';
import {
  cloneNode,
  cloneTree,
  compareTreesForStats,
  getBreadcrumbPath,
  logicalTreeFingerprint,
} from '@bookmark-sync/shared/tree';
import { finalizeWithDecisions, merge } from '@bookmark-sync/shared/merge';
import { applyLocalObservationToBranch } from '@bookmark-sync/shared/localDiff';
import type { ObservedState } from '@bookmark-sync/shared/localDiff';
import { parseSnapshotBackupJson } from '@bookmark-sync/shared/backup';
import { loadSettings, toPublicSettings, updateSettings } from '../storage/settings';
import type { Settings } from '../storage/settings';
import {
  getAllResolutions,
  getBackup,
  getBranch,
  getCachedCommitIds,
  getCachedCommits,
  getMeta,
  getObserved,
  getRecentJournal,
  kvGet,
  kvPutBatch,
  kvSet,
  listBackups,
  nextStampFactory,
  pruneJournal,
  putBackup,
  saveMeta,
  saveResolutions,
} from '../storage/db';
import type { BranchState, SyncReport } from '../storage/db';
import { BridgeRpcError, formatBridgeError } from '../runtime/errors';
import { getWeiyunCallStats, isFatalWeiyunApiError } from '../weiyun/weiyunClient';
import { queryFolderPermission } from '../storage/localFolderHandle';
import { createRepoBackend, CachedRepo } from '../repo/index';
import { WeiyunRepoBackend } from '../repo/weiyun';
import { applyTreeToChrome, observeLocalChrome } from './observer';
import type {
  CompactSummary,
  ConflictPageData,
  DiffEntry,
  HistoryDiffResult,
  HistoryItem,
  OnboardingPreview,
  ViewState,
} from '../protocol';
import {
  buildRemoteWinsOnboardingTarget,
  buildSmartAlignment,
  buildVerifiedTree,
  collectLocalDeletionStamps,
  countNodeKinds,
  dedupeConflicts,
  dedupeResolutions,
  ensureValidParents,
  isBackendConfigured,
  makeSyncReport,
  pruneDeletionStamps,
  sameIdSet,
  statsSum,
  WEEK_MS,
} from './engineHelpers';

type OnboardingMode = 'remote-wins' | 'local-wins' | 'smart-merge';
type SyncOptions = { confirmLargeDelete?: boolean };

interface SmartOnboardingSession {
  syntheticBase: NodeMap;
  remoteTips: string[];
  repoId: string;
  createdAt: number;
}

let exclusiveTail: Promise<unknown> = Promise.resolve();
let queuedTaskCount = 0;
let activeTaskCount = 0;
let inFlightSync: Promise<SyncReport> | null = null;
let pendingSyncCount = 0;
let lastJournalPruneAt = 0;

const RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;

function getEffectiveRateLimitCooldownUntil(meta: {
  rateLimitCooldownUntil?: number | null;
  autoPausedUntil?: number | null;
  lastErrorKind?: string | null;
}): number {
  const explicit = Number(meta.rateLimitCooldownUntil ?? 0) || 0;
  const legacy =
    meta.lastErrorKind === 'rate-limited' ? Number(meta.autoPausedUntil ?? 0) || 0 : 0;
  return Math.max(explicit, legacy);
}

function formatRateLimitCooldownText(remainMs: number): string {
  const mins = Math.max(1, Math.ceil(remainMs / 60000));
  return `微云请求频率超限冷却中（剩余约 ${mins} 分钟），本次未发起微云网络请求以免延长限流；冷却结束后再试，上次成功同步时间不受影响。`;
}

function enqueueExclusive<T>(fn: () => Promise<T>): Promise<T> {
  queuedTaskCount += 1;
  const run = exclusiveTail.then(async () => {
    queuedTaskCount -= 1;
    activeTaskCount += 1;
    try {
      return await fn();
    } finally {
      activeTaskCount -= 1;
    }
  });
  exclusiveTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function isSyncRunning(): boolean {
  return activeTaskCount > 0 || queuedTaskCount > 0;
}

export async function refreshBadge(): Promise<void> {
  try {
    const pending = (await kvGet<PendingMerge | null>('pendingMerge')) ?? null;
    const largePending = await kvGet<unknown>('largeDeletePending');
    if (pending && pending.conflicts.length > 0) {
      await Promise.resolve(chrome.action.setBadgeBackgroundColor({ color: '#d93025' })).catch(
        () => undefined,
      );
      const text = pending.conflicts.length > 999 ? '999+' : String(pending.conflicts.length);
      await Promise.resolve(chrome.action.setBadgeText({ text })).catch(() => undefined);
    } else if (largePending) {
      await Promise.resolve(chrome.action.setBadgeBackgroundColor({ color: '#f9ab00' })).catch(
        () => undefined,
      );
      await Promise.resolve(chrome.action.setBadgeText({ text: '!' })).catch(() => undefined);
    } else {
      await Promise.resolve(chrome.action.setBadgeText({ text: '' })).catch(() => undefined);
    }
  } catch {
    // Badge APIs are optional in non-Chrome test environments.
  }
}

function mergeOptsOf(settings: Settings): MergeOptions {
  return {
    conflictPolicy: settings.conflictPolicy,
    strictNodeConflict: settings.strictNodeConflict,
    dedupeConcurrentUrl: settings.dedupeConcurrentUrl,
    reuseResolutions: settings.reuseResolutions,
  };
}

function statsMessage(prefix: string, stats: CommitStats): string {
  return `${prefix}: +${stats.added} ~${stats.modified} >${stats.moved} -${stats.deleted}`;
}

async function backupTreeQuietly(tree: NodeMap, reason: string): Promise<void> {
  try {
    await putBackup({
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      reason,
      snapshot: { nodes: cloneTree(tree) },
    });
    await saveMeta({ lastBackupAt: Date.now() });
  } catch {
    // Safety backups must never block the main operation.
  }
}

async function notifyConflictsOnce(count: number, key: string): Promise<void> {
  try {
    const meta = await getMeta();
    if (meta.notifiedConflictKey === key) return;
    await Promise.resolve(
      chrome.notifications.create('bookmark-sync-conflict-alert', {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: '书签同步有待解决冲突',
        message: `有 ${count} 个书签/文件夹存在同步分歧，点击前往处理。`,
        priority: 1,
      }),
    ).catch(() => undefined);
    await saveMeta({ notifiedConflictKey: key });
  } catch {
    // Notifications are best-effort.
  }
}

async function persistConflictPending(
  pending: PendingMerge,
  stats: CommitStats | undefined,
  startedAt: number,
  message: string,
): Promise<SyncReport> {
  const key = sha256Hex(canonicalJson(pending.conflicts.map((c) => c.fingerprint).sort()));
  await kvPutBatch([
    ['pendingMerge', pending],
    ['largeDeletePending', null],
    ['needsOnboarding', false],
  ]);
  const report = makeSyncReport(
    {
      ok: true,
      status: 'conflict',
      conflictCount: pending.conflicts.length,
      message,
      ...(stats ? { stats } : {}),
    },
    startedAt,
  );
  await saveMetaLastReport(report);
  await notifyConflictsOnce(pending.conflicts.length, key);
  await refreshBadge();
  return report;
}

async function saveMetaLastReport(report: SyncReport): Promise<void> {
  await saveMeta({ lastReport: report });
}

async function saveCleanSuccessMeta(repoId: string, report: SyncReport): Promise<void> {
  const meta = await getMeta();
  const onboardedRepoIds = Array.from(new Set([...(meta.onboardedRepoIds ?? []), repoId]));
  await saveMeta({
    repoId,
    onboardedRepoIds,
    lastSyncAt: Date.now(),
    lastReport: report,
    lastError: null,
    lastErrorKind: null,
    autoPausedUntil: 0,
    rateLimitCooldownUntil: 0,
    notifiedConflictKey: null,
  });
}

async function handleEngineError(err: unknown, startedAt: number): Promise<SyncReport> {
  const formatted = formatBridgeError(err);
  const message = formatted.message;
  const meta = await getMeta();
  let autoPausedUntil = meta.autoPausedUntil ?? 0;
  let rateLimitCooldownUntil = meta.rateLimitCooldownUntil ?? 0;
  if (formatted.kind === 'rate-limited') {
    autoPausedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
    rateLimitCooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
  } else if (formatted.kind === 'quota-exhausted') {
    autoPausedUntil = Date.now() + 30 * 60 * 1000;
  } else if (formatted.kind === 'credential-expired') {
    autoPausedUntil = Date.now() + 24 * 3600 * 1000;
  } else if (
    formatted.kind === 'folder-permission-needed' ||
    formatted.kind === 'folder-missing' ||
    formatted.kind === 'folder-permission' ||
    formatted.kind === 'needs-folder-selection'
  ) {
    autoPausedUntil = Date.now() + 15 * 60 * 1000;
  }
  const report = makeSyncReport({ ok: false, status: 'error', message }, startedAt);
  await saveMeta({
    lastError: message,
    lastErrorKind: formatted.kind,
    autoPausedUntil,
    rateLimitCooldownUntil,
    lastReport: report,
  });
  await refreshBadge();
  return report;
}

async function observeLocalIntoBranch(settings: Settings): Promise<{
  observed: ObservedState;
  branch: BranchState;
  changedItemCount: number;
}> {
  const now = Date.now();
  const previous = await getObserved();
  const prevBranch = await getBranch();
  const hints = await getRecentJournal(10 * 60 * 1000, 4000);
  const sf = await nextStampFactory(settings.clientId);
  const observed = await observeLocalChrome(settings, previous, hints, sf, now);

  let branch: BranchState;
  let changedItemCount = 0;
  if (!previous) {
    branch = {
      localBaseTree: {},
      localBaseCommits: [],
      localBranchTree: cloneTree(observed.tree),
      localDeletionStamps: pruneDeletionStamps(prevBranch.localDeletionStamps, now, WEEK_MS),
    };
    changedItemCount = Object.keys(observed.tree).length;
  } else {
    branch = {
      localBaseTree: prevBranch.localBaseTree,
      localBaseCommits: prevBranch.localBaseCommits,
      localBranchTree: applyLocalObservationToBranch(
        previous.tree,
        observed.tree,
        prevBranch.localBranchTree,
      ),
      localDeletionStamps: collectLocalDeletionStamps(
        previous,
        observed.tree,
        prevBranch.localDeletionStamps,
        hints,
        sf,
        now,
      ),
    };
    changedItemCount = statsSum(compareTreesForStats(previous.tree, observed.tree));
  }

  await kvPutBatch([
    ['branch', branch],
    ['observed', observed],
  ]);
  await pruneJournalIfDue(now);
  return { observed, branch, changedItemCount };
}

async function pruneJournalIfDue(now: number): Promise<void> {
  if (now - lastJournalPruneAt <= 60 * 60 * 1000) return;
  lastJournalPruneAt = now;
  await pruneJournal(24 * 3600 * 1000).catch(() => undefined);
}

export function observeLocalOnly(): Promise<void> {
  return enqueueExclusive(async () => {
    const settings = await loadSettings(true);
    await observeLocalIntoBranch(settings);
  });
}



async function ensureAncestry(
  ids: string[],
  cached: CachedRepo,
  targetMap?: Map<string, Commit>,
): Promise<Map<string, Commit>> {
  const map = targetMap ?? new Map<string, Commit>();
  const seen = new Set<string>();
  const frontier: string[] = [];
  let queuedTotal = 0;
  for (const id of ids) {
    if (!map.has(id) && !seen.has(id)) {
      seen.add(id);
      frontier.push(id);
      queuedTotal += 1;
    }
  }

  while (frontier.length > 0 && queuedTotal < 5000) {
    const batch = frontier.splice(0, 100);
    for (let i = 0; i < batch.length; i += 50) {
      const slice = batch.slice(i, i + 50);
      try {
        const res = await cached.ensureCommits(slice);
        for (const [id, c] of res.commits) map.set(id, c);
      } catch (err) {
        if (isFatalWeiyunApiError(err)) throw err;
        // Keep going with remaining non-fatal failed batches; missing commits stay absent.
      }
    }
    for (const id of batch) {
      const commit = map.get(id);
      if (!commit) continue;
      for (const parentId of commit.parents) {
        if (map.has(parentId) || seen.has(parentId)) continue;
        seen.add(parentId);
        frontier.push(parentId);
        queuedTotal += 1;
        if (queuedTotal >= 5000) break;
      }
    }
  }
  return map;
}

async function readSnapshotNodes(cached: CachedRepo, commit: Commit | undefined): Promise<NodeMap> {
  if (!commit) return {};
  try {
    const snap = await cached.readSnapshot(commit.treeHash);
    if (snap && snap.nodes) return cloneTree(snap.nodes);
  } catch (err) {
    if (isFatalWeiyunApiError(err)) throw err;
    // Missing snapshots fall back to empty tree for that branch.
  }
  return {};
}

function sortTipsByCommitTime(ids: string[], commitMap: Map<string, Commit>): string[] {
  return [...ids].sort((a, b) => {
    const ta = commitMap.get(a)?.createdAt ?? 0;
    const tb = commitMap.get(b)?.createdAt ?? 0;
    if (ta !== tb) return ta - tb;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

async function foldRemoteTips(
  tipIds: string[],
  commitMap: Map<string, Commit>,
  cached: CachedRepo,
  mergeOpts: MergeOptions,
  knownRes: ResolutionRecord[],
): Promise<{ tree: NodeMap; conflicts: MergeConflict[]; resolutions: ResolutionRecord[] }> {
  const ordered = sortTipsByCommitTime(tipIds, commitMap);
  if (ordered.length === 0) return { tree: {}, conflicts: [], resolutions: [] };

  const getParents = (id: string): readonly string[] | undefined => {
    const item = commitMap.get(id);
    return item ? item.parents : undefined;
  };

  let accTree = await readSnapshotNodes(cached, commitMap.get(ordered[0]));
  const conflicts: MergeConflict[] = [];
  const autoRes: ResolutionRecord[] = [];
  const baseTips: string[] = [ordered[0]];

  for (let i = 1; i < ordered.length; i++) {
    const tip = ordered[i];
    const tipTree = await readSnapshotNodes(cached, commitMap.get(tip));
    let baseTree: NodeMap = {};
    const lcas = lowestCommonAncestors(baseTips, [tip], getParents);
    if (lcas.length > 0) {
      const sortedLcas = sortTipsByCommitTime(lcas, commitMap);
      baseTree = await readSnapshotNodes(cached, commitMap.get(sortedLcas[0]));
    }
    const sub = merge(baseTree, accTree, tipTree, { ...mergeOpts, conflictPolicy: 'manual' }, knownRes);
    accTree = sub.tree;
    conflicts.push(...sub.conflicts);
    for (const r of sub.resolutions) autoRes.push(r);
    baseTips.push(tip);
  }

  return {
    tree: ensureValidParents(accTree),
    conflicts: dedupeConflicts(conflicts),
    resolutions: dedupeResolutions(autoRes),
  };
}

interface RemoteState {
  refIds: string[];
  remoteTips: string[];
  remoteMergedTree: NodeMap;
  foldConflicts: MergeConflict[];
  foldAutoRes: ResolutionRecord[];
  commitMap: Map<string, Commit>;
  mergeOpts: MergeOptions;
  knownRes: ResolutionRecord[];
  getParents: (id: string) => readonly string[] | undefined;
}

async function buildKnownResolutions(extra: ResolutionRecord[]): Promise<ResolutionRecord[]> {
  let stored: ResolutionRecord[] = [];
  try {
    stored = await getAllResolutions();
  } catch {
    stored = [];
  }
  const now = Date.now();
  const stampedExtra = extra.map((r) => ({ ...r, resolvedAt: now }));
  return dedupeResolutions([...stored, ...stampedExtra]);
}

async function loadRemoteState(
  cached: CachedRepo,
  settings: Settings,
  extraKnownResolutions: ResolutionRecord[] = [],
): Promise<RemoteState> {
  const baseOpts = mergeOptsOf(settings);
  const mergeOpts = { ...baseOpts, reuseResolutions: baseOpts.reuseResolutions || extraKnownResolutions.length > 0 };
  const commitMap = new Map<string, Commit>();
  const refIds = await cached.listRefIds(true);

  if (refIds.length > 0) {
    const res = await cached.ensureCommits(refIds);
    for (const [id, c] of res.commits) commitMap.set(id, c);
    await ensureAncestry(refIds, cached, commitMap);
  }

  let candidates = refIds.filter((id: string) => commitMap.has(id));
  if (candidates.length === 0) {
    const allIds = await cached.listCommitIds();
    if (allIds.length > 0) {
      await ensureAncestry(allIds, cached, commitMap);
      candidates = allIds.filter((id: string) => commitMap.has(id));
    }
  }

  const getParents = (id: string): readonly string[] | undefined => commitMap.get(id)?.parents;
  const remoteTips = filterMaximalIds(candidates, getParents);
  const knownRes = await buildKnownResolutions(extraKnownResolutions);

  let remoteMergedTree: NodeMap = {};
  let foldConflicts: MergeConflict[] = [];
  let foldAutoRes: ResolutionRecord[] = [];

  if (remoteTips.length === 1) {
    remoteMergedTree = await readSnapshotNodes(cached, commitMap.get(remoteTips[0]));
  } else if (remoteTips.length > 1) {
    const folded = await foldRemoteTips(remoteTips, commitMap, cached, mergeOpts, knownRes);
    remoteMergedTree = folded.tree;
    foldConflicts = folded.conflicts;
    foldAutoRes = folded.resolutions;
  }

  return {
    refIds,
    remoteTips,
    remoteMergedTree,
    foldConflicts,
    foldAutoRes,
    commitMap,
    mergeOpts,
    knownRes,
    getParents,
  };
}

interface PushResolvedArgs {
  cached: CachedRepo;
  settings: Settings;
  repoId: string;
  tree: NodeMap;
  parentCandidates: string[];
  remote: RemoteState;
  previousBaseCommits: string[];
  message: string;
  resolutions?: ResolutionRecord[];
  stats?: CommitStats;
  applyErrors?: Array<{ nodeId: string; op: string; message: string }>;
  warnings?: string[];
  startedAt: number;
}

async function pushResolvedTree(args: PushResolvedArgs): Promise<SyncReport> {
  const { cached, settings, remote } = args;
  const P = ensureValidParents(args.tree);
  await ensureAncestry(args.parentCandidates, cached, remote.commitMap);
  const parents = minimalMaximalParents(
    [...args.parentCandidates, ...args.previousBaseCommits],
    remote.getParents,
  );
  const resolutions = dedupeResolutions(args.resolutions ?? []);
  const stats = args.stats ?? compareTreesForStats({}, P);

  const treeHash = await cached.writeSnapshot({ nodes: P });
  const fields: Parameters<typeof createCommit>[0] = {
    parents,
    treeHash,
    createdAt: Date.now(),
    author: { clientId: settings.clientId, label: settings.profileLabel },
    message: args.message,
    stats,
  };
  if (resolutions.length > 0) fields.resolutions = resolutions;
  const commit = createCommit(fields);

  await cached.writeCommit(commit);
  await cached.putTipRef(commit.id);
  remote.commitMap.set(commit.id, commit);

  try {
    const gp = (id: string): readonly string[] | undefined =>
      id === commit.id ? commit.parents : remote.getParents(id);
    const candidates = Array.from(
      new Set([...remote.refIds, ...args.previousBaseCommits, ...parents]),
    );
    const staleRefs = candidates.filter(
      (id) =>
        id !== commit.id &&
        (isAncestor(id, commit.id, gp) || args.previousBaseCommits.includes(id)),
    );
    if (staleRefs.length > 0) await cached.pruneTipRefs(staleRefs);
  } catch {
    // Ref pruning is best-effort; maximal-tip filtering handles stale refs.
  }

  if (resolutions.length > 0) {
    await saveResolutions(resolutions).catch(() => undefined);
  }

  const prevBranch = await getBranch();
  const branch: BranchState = {
    localBaseTree: cloneTree(P),
    localBaseCommits: [commit.id],
    localBranchTree: cloneTree(P),
    localDeletionStamps: pruneDeletionStamps(prevBranch.localDeletionStamps, Date.now(), WEEK_MS),
  };
  await kvPutBatch([
    ['branch', branch],
    ['pendingMerge', null],
    ['smartOnboardingSession', null],
    ['largeDeletePending', null],
    ['needsOnboarding', false],
  ]);

  const report = makeSyncReport(
    {
      ok: true,
      status: 'pushed',
      stats,
      commitId: commit.id,
      message: `已推送同步版本 ${commit.id.slice(0, 8)}`,
      ...(args.applyErrors && args.applyErrors.length > 0 ? { applyErrors: args.applyErrors } : {}),
      ...(args.warnings && args.warnings.length > 0 ? { warnings: args.warnings } : {}),
    },
    args.startedAt,
  );
  await saveCleanSuccessMeta(args.repoId, report);
  await refreshBadge();
  return report;
}

async function recordPullResult(params: {
  targetTree: NodeMap;
  targetCommits: string[];
  repoId: string;
  status: 'pulled' | 'noop';
  message: string;
  startedAt: number;
  stats?: CommitStats;
  applyErrors?: Array<{ nodeId: string; op: string; message: string }>;
  warnings?: string[];
}): Promise<SyncReport> {
  const prevBranch = await getBranch();
  const nextBranch: BranchState = {
    localBaseTree: cloneTree(params.targetTree),
    localBaseCommits: [...params.targetCommits],
    localBranchTree: cloneTree(params.targetTree),
    localDeletionStamps: pruneDeletionStamps(prevBranch.localDeletionStamps, Date.now(), WEEK_MS),
  };
  await kvPutBatch([
    ['branch', nextBranch],
    ['pendingMerge', null],
    ['smartOnboardingSession', null],
    ['largeDeletePending', null],
    ['needsOnboarding', false],
  ]);

  const report = makeSyncReport(
    {
      ok: true,
      status: params.status,
      message: params.message,
      ...(params.stats ? { stats: params.stats } : {}),
      ...(params.applyErrors && params.applyErrors.length > 0
        ? { applyErrors: params.applyErrors }
        : {}),
      ...(params.warnings && params.warnings.length > 0 ? { warnings: params.warnings } : {}),
    },
    params.startedAt,
  );
  await saveCleanSuccessMeta(params.repoId, report);
  await refreshBadge();
  return report;
}

export function runSync(
  trigger: string,
  opts?: { confirmLargeDelete?: boolean },
): Promise<SyncReport> {
  if (inFlightSync && pendingSyncCount > 0 && !(trigger === 'manual' && opts?.confirmLargeDelete)) {
    return inFlightSync;
  }
  pendingSyncCount += 1;
  const p = enqueueExclusive(() => runSyncInternal(trigger, opts));
  inFlightSync = p;
  const cleanup = () => {
    pendingSyncCount -= 1;
    if (inFlightSync === p) inFlightSync = null;
  };
  void p.then(cleanup, cleanup);
  return p;
}

async function runSyncInternal(trigger: string, opts?: SyncOptions): Promise<SyncReport> {
  const startedAt = Date.now();
  const baseSettings = await loadSettings(true);
  if (!isBackendConfigured(baseSettings)) {
    return makeSyncReport(
      { ok: false, status: 'not-configured', message: '请先配置本地文件夹仓库或腾讯微云仓库' },
      startedAt,
    );
  }

  const meta0 = await getMeta();
  const rateLimitCooldownUntil = getEffectiveRateLimitCooldownUntil(meta0);
  if (rateLimitCooldownUntil > Date.now()) {
    return makeSyncReport(
      {
        ok: false,
        status: 'paused',
        message: formatRateLimitCooldownText(rateLimitCooldownUntil - Date.now()),
      },
      startedAt,
    );
  }
  if (trigger !== 'manual') {
    if ((meta0.autoPausedUntil ?? 0) > Date.now()) {
      return makeSyncReport(
        { ok: false, status: 'paused', message: '自动同步因额度或授权原因暂停中，请稍后再试' },
        startedAt,
      );
    }
    if (meta0.lastErrorKind === 'credential-expired') {
      return makeSyncReport(
        { ok: false, status: 'paused', message: '微云授权已失效，自动同步暂停中，请更新 Token 后手动同步' },
        startedAt,
      );
    }
  }

  try {
    let settings = baseSettings;
    const inner = createRepoBackend(settings);
    const cached = new CachedRepo(inner);
    const describe = await cached.ensureReady();
    const repoId = describe.repoId;

    const prevBranch = await getBranch();
    const boundRepoId =
      settings.backendType === 'local-file'
        ? settings.localRepoId
        : (settings.weiyunBinding?.repoId ?? null);
    const switchedRepo =
      (meta0.repoId !== null && meta0.repoId !== repoId) ||
      (meta0.repoId === null &&
        boundRepoId !== null &&
        boundRepoId !== repoId &&
        prevBranch.localBaseCommits.length > 0);

    if (settings.backendType === 'local-file' && settings.localRepoId !== repoId) {
      settings = await updateSettings({ localRepoId: repoId });
    } else if (settings.backendType === 'weiyun' && inner instanceof WeiyunRepoBackend) {
      const binding = inner.getBinding();
      if (binding && JSON.stringify(settings.weiyunBinding) !== JSON.stringify(binding)) {
        settings = await updateSettings({ weiyunBinding: binding });
      }
    }
    if (meta0.repoId !== repoId) {
      await saveMeta({ repoId });
    }
    await resetBranchIfRepoSwitched(switchedRepo);

    if (opts?.confirmLargeDelete) {
      await kvSet('largeDeletePending', null);
    }

    const pending = (await kvGet<PendingMerge | null>('pendingMerge')) ?? null;
    if (pending && pending.conflicts.length > 0 && trigger !== 'conflict-resolve') {
      const report = makeSyncReport(
        {
          ok: true,
          status: 'conflict',
          conflictCount: pending.conflicts.length,
          message: '有待处理的冲突，请先解决后再同步',
        },
        startedAt,
      );
      await saveMetaLastReport(report);
      await refreshBadge();
      return report;
    }

    await kvSet('needsOnboarding', false);
    return await runMergeRounds(cached, settings, repoId, startedAt, opts);
  } catch (err) {
    return handleEngineError(err, startedAt);
  }
}

async function resetBranchIfRepoSwitched(switchedRepo: boolean): Promise<void> {
  if (!switchedRepo) return;
  const observed = await getObserved();
  const branch: BranchState = {
    localBaseTree: {},
    localBaseCommits: [],
    localBranchTree: cloneTree(observed?.tree ?? {}),
    localDeletionStamps: {},
  };
  await kvPutBatch([
    ['branch', branch],
    ['pendingMerge', null],
    ['smartOnboardingSession', null],
    ['largeDeletePending', null],
    ['needsOnboarding', false],
  ]);
}

interface ProcessCleanArgs {
  cached: CachedRepo;
  settings: Settings;
  repoId: string;
  branch: BranchState;
  observed: ObservedState;
  remote: RemoteState;
  targetTree: NodeMap;
  stats: CommitStats;
  autoResolutions: ResolutionRecord[];
  startedAt: number;
  opts?: SyncOptions;
}

async function runMergeRounds(
  cached: CachedRepo,
  settings: Settings,
  repoId: string,
  startedAt: number,
  opts?: SyncOptions,
): Promise<SyncReport> {
  let lastReport: SyncReport | null = null;
  for (let round = 0; round < 3; round++) {
    const obs = await observeLocalIntoBranch(settings);
    const branch = obs.branch;
    const observed = obs.observed;
    const remote = await loadRemoteState(cached, settings);

    const gateReport = await handleOnboardingGate(
      cached,
      settings,
      repoId,
      branch,
      observed,
      remote,
      startedAt,
    );
    if (gateReport) return gateReport;

    if (
      remote.remoteTips.length === 0 &&
      branch.localBaseCommits.length === 0 &&
      Object.keys(branch.localBranchTree).length === 0
    ) {
      const report = makeSyncReport(
        { ok: true, status: 'noop', message: '本地与远端均为空，已记录接入状态' },
        startedAt,
      );
      await saveCleanSuccessMeta(repoId, report);
      await refreshBadge();
      return report;
    }

    const m = merge(
      branch.localBaseTree,
      branch.localBranchTree,
      remote.remoteMergedTree,
      remote.mergeOpts,
      remote.knownRes,
      { oursDeletionStamps: branch.localDeletionStamps },
    );
    const allConflicts = dedupeConflicts([...remote.foldConflicts, ...m.conflicts]);
    if (allConflicts.length > 0) {
      const pending: PendingMerge = {
        baseTree: cloneTree(branch.localBaseTree),
        baseCommits: [...branch.localBaseCommits],
        remoteTips: [...remote.remoteTips],
        remoteMergedTree: cloneTree(remote.remoteMergedTree),
        autoMergedTree: cloneTree(m.tree),
        conflicts: allConflicts,
        autoResolutions: dedupeResolutions([...remote.foldAutoRes, ...m.resolutions]),
        createdAt: Date.now(),
      };
      return persistConflictPending(
        pending,
        m.stats,
        startedAt,
        `发现 ${allConflicts.length} 个同步冲突，请到冲突解决页处理`,
      );
    }

    const res = await processCleanMerge({
      cached,
      settings,
      repoId,
      branch,
      observed,
      remote,
      targetTree: m.tree,
      stats: m.stats,
      autoResolutions: m.resolutions,
      startedAt,
      opts,
    });
    if ('next' in res) {
      lastReport = res.next;
      continue;
    }
    return res.done;
  }
  return (
    lastReport ??
    makeSyncReport({ ok: true, status: 'pushed', message: '本轮已推送本地合并结果' }, startedAt)
  );
}

async function handleOnboardingGate(
  cached: CachedRepo,
  settings: Settings,
  repoId: string,
  branch: BranchState,
  observed: ObservedState,
  remote: RemoteState,
  startedAt: number,
): Promise<SyncReport | null> {
  if (remote.remoteTips.length === 0) return null;
  const meta = await getMeta();
  const alreadyOnboarded =
    (meta.onboardedRepoIds ?? []).includes(repoId) || branch.localBaseCommits.length > 0;
  if (alreadyOnboarded) return null;

  const localCount = Object.keys(observed.tree).length;
  if (localCount > 0) {
    await kvSet('needsOnboarding', true);
    const report = makeSyncReport(
      {
        ok: true,
        status: 'needs-onboarding',
        message: '远端仓库已有历史版本，首次加入请先在“首次接入向导”中选择接入方式',
      },
      startedAt,
    );
    await saveMeta({ repoId, lastReport: report });
    await refreshBadge();
    return report;
  }

  const applyRes = await applyTreeToChrome(
    remote.remoteMergedTree,
    settings,
    '首次接入：新设备自动拉取远端书签',
  );
  const verified = buildVerifiedTree(
    remote.remoteMergedTree,
    observed.tree,
    applyRes.observed.tree,
    applyRes.unappliedNodeIds,
  );
  if (logicalTreeFingerprint(verified) === logicalTreeFingerprint(remote.remoteMergedTree)) {
    return recordPullResult({
      targetTree: verified,
      targetCommits: remote.remoteTips,
      repoId,
      status: 'pulled',
      message: '已自动拉取远端书签完成首次接入',
      startedAt,
      applyErrors: applyRes.errors,
      warnings: applyRes.warnings,
    });
  }
  return pushResolvedTree({
    cached,
    settings,
    repoId,
    tree: verified,
    parentCandidates: remote.remoteTips,
    remote,
    previousBaseCommits: [],
    message: 'onboarding: 新设备拉取远端书签',
    resolutions: remote.foldAutoRes,
    applyErrors: applyRes.errors,
    warnings: applyRes.warnings,
    startedAt,
  });
}

async function processCleanMerge(
  args: ProcessCleanArgs,
): Promise<{ done: SyncReport } | { next: SyncReport }> {
  const localDelta = compareTreesForStats(args.branch.localBaseTree, args.branch.localBranchTree);
  const hasLocalDelta = statsSum(localDelta) > 0;
  const sameBaseAsRemote =
    args.remote.remoteTips.length > 0 &&
    args.remote.foldConflicts.length === 0 &&
    sameIdSet(args.branch.localBaseCommits, args.remote.remoteTips);

  if (
    !hasLocalDelta &&
    sameBaseAsRemote &&
    logicalTreeFingerprint(args.targetTree) === logicalTreeFingerprint(args.remote.remoteMergedTree) &&
    logicalTreeFingerprint(args.targetTree) === logicalTreeFingerprint(args.observed.tree)
  ) {
    await kvSet('largeDeletePending', null);
    const report = makeSyncReport({ ok: true, status: 'noop', message: '已是最新，无需同步' }, args.startedAt);
    await saveCleanSuccessMeta(args.repoId, report);
    await refreshBadge();
    return { done: report };
  }

  const preApplyTree = args.observed.tree;
  let deleteCount = 0;
  for (const id of Object.keys(preApplyTree)) {
    if (!(id in args.targetTree)) deleteCount += 1;
  }

  if (
    args.settings.largeDeleteConfirmThreshold > 0 &&
    deleteCount > args.settings.largeDeleteConfirmThreshold &&
    !args.opts?.confirmLargeDelete
  ) {
    const reason = `本次合并将从本机删除 ${deleteCount} 个书签/文件夹，是否继续？`;
    await kvSet('largeDeletePending', { deleteCount, reason, createdAt: Date.now() });
    const report = makeSyncReport(
      { ok: true, status: 'needs-confirm', needsConfirmReason: reason, stats: args.stats, message: reason },
      args.startedAt,
    );
    await saveMetaLastReport(report);
    await refreshBadge();
    return { done: report };
  }

  const applyRes = await applyTreeToChrome(args.targetTree, args.settings, '同步应用远端合并结果');
  const verified = buildVerifiedTree(
    args.targetTree,
    preApplyTree,
    applyRes.observed.tree,
    applyRes.unappliedNodeIds,
  );

  if (
    args.remote.remoteTips.length === 1 &&
    logicalTreeFingerprint(verified) === logicalTreeFingerprint(args.remote.remoteMergedTree)
  ) {
    const noop = sameIdSet(args.branch.localBaseCommits, args.remote.remoteTips);
    const report = await recordPullResult({
      targetTree: verified,
      targetCommits: args.remote.remoteTips,
      repoId: args.repoId,
      status: noop ? 'noop' : 'pulled',
      message: noop ? '已是最新，无需新增提交' : '已拉取并应用远端最新书签',
      startedAt: args.startedAt,
      stats: args.stats,
      applyErrors: applyRes.errors,
      warnings: applyRes.warnings,
    });
    return { done: report };
  }

  const resolutions = dedupeResolutions([...args.remote.foldAutoRes, ...args.autoResolutions]);
  const pushReport = await pushResolvedTree({
    cached: args.cached,
    settings: args.settings,
    repoId: args.repoId,
    tree: verified,
    parentCandidates: [...args.branch.localBaseCommits, ...args.remote.remoteTips],
    remote: args.remote,
    previousBaseCommits: args.branch.localBaseCommits,
    message: statsMessage(resolutions.length > 0 ? 'resolve' : 'sync', args.stats),
    resolutions,
    stats: args.stats,
    applyErrors: applyRes.errors,
    warnings: applyRes.warnings,
    startedAt: args.startedAt,
  });

  try {
    const afterRefs = await args.cached.listRefIds();
    await ensureAncestry([...afterRefs, pushReport.commitId ?? ''], args.cached, args.remote.commitMap);
    const gp = (id: string): readonly string[] | undefined => args.remote.commitMap.get(id)?.parents;
    const maximal = filterMaximalIds(afterRefs, gp);
    if (maximal.length > 1) return { next: pushReport };
  } catch {
    // Convergence probe failure is non-fatal; next scheduled sync converges.
  }
  return { done: pushReport };
}

export function runResolveConflicts(decisions: Record<string, ConflictDecision>): Promise<SyncReport> {
  return enqueueExclusive(() => runResolveConflictsInternal(decisions));
}

async function runResolveConflictsInternal(
  decisions: Record<string, ConflictDecision>,
): Promise<SyncReport> {
  const startedAt = Date.now();
  const settings = await loadSettings(true);
  const pending = (await kvGet<PendingMerge | null>('pendingMerge')) ?? null;
  if (!pending || pending.conflicts.length === 0) {
    return runSyncInternal('manual', { confirmLargeDelete: true });
  }
  if (!isBackendConfigured(settings)) {
    return makeSyncReport(
      { ok: false, status: 'not-configured', message: '请先配置本地文件夹仓库或腾讯微云仓库' },
      startedAt,
    );
  }

  try {
    const session = (await kvGet<SmartOnboardingSession | null>('smartOnboardingSession')) ?? null;
    if (session) {
      return await resolveSmartSession(settings, pending, session, decisions, startedAt);
    }
    return await resolveNormalConflicts(settings, pending, decisions, startedAt);
  } catch (err) {
    return handleEngineError(err, startedAt);
  }
}

function buildUserDecisionRecords(
  conflicts: MergeConflict[],
  decisions: Record<string, ConflictDecision>,
  resultTree: NodeMap,
  resolvedAt: number,
  authorClientId: string,
): ResolutionRecord[] {
  return conflicts
    .map((c) => {
      const d = decisions[c.id] ?? decisions[c.fingerprint];
      return d ? { item: c, d } : null;
    })
    .filter((x): x is { item: MergeConflict; d: ConflictDecision } => x !== null)
    .map(({ item, d }) => {
      const n = resultTree[item.nodeId];
      return {
        conflictFingerprint: item.fingerprint,
        nodeId: item.nodeId,
        kind: item.kind,
        choice: d.type,
        resultNode: n ? cloneNode(n) : null,
        resolvedAt,
        resolvedBy: authorClientId,
      };
    });
}

async function resolveSmartSession(
  settings: Settings,
  pending: PendingMerge,
  session: SmartOnboardingSession,
  decisions: Record<string, ConflictDecision>,
  startedAt: number,
): Promise<SyncReport> {
  const sf = await nextStampFactory(settings.clientId);
  const fin = finalizeWithDecisions({
    base: session.syntheticBase,
    autoMergedTree: pending.autoMergedTree,
    conflicts: pending.conflicts,
    decisions,
    stampFactory: sf,
    authorClientId: settings.clientId,
    existingResolutions: pending.autoResolutions,
  });

  if (fin.unresolved.length > 0) {
    const nextPending: PendingMerge = {
      baseTree: pending.baseTree,
      baseCommits: pending.baseCommits,
      remoteTips: pending.remoteTips,
      remoteMergedTree: pending.remoteMergedTree,
      autoMergedTree: fin.tree,
      conflicts: fin.unresolved,
      autoResolutions: fin.resolutions,
      createdAt: pending.createdAt,
    };
    return persistConflictPending(
      nextPending,
      undefined,
      startedAt,
      '仍有未处理的冲突项，请完成全部冲突选择后提交',
    );
  }

  const now = Date.now();
  const userRecords = buildUserDecisionRecords(
    pending.conflicts,
    decisions,
    fin.tree,
    now,
    settings.clientId,
  );
  await saveResolutions(userRecords).catch(() => undefined);

  const preObs = (await getObserved())?.tree ?? session.syntheticBase;
  const applyRes = await applyTreeToChrome(
    fin.tree,
    settings,
    '首次智能合并：应用冲突解决结果',
  );
  const verified = buildVerifiedTree(
    fin.tree,
    preObs,
    applyRes.observed.tree,
    applyRes.unappliedNodeIds,
  );

  const cached = new CachedRepo(createRepoBackend(settings));
  const describe = await cached.ensureReady();
  const remote = await loadRemoteState(cached, settings, [...fin.resolutions, ...userRecords]);
  const commitResolutions = dedupeResolutions([...fin.resolutions, ...userRecords]);
  const pushStats = compareTreesForStats(remote.remoteMergedTree, verified);
  return pushResolvedTree({
    cached,
    settings,
    repoId: describe.repoId,
    tree: verified,
    parentCandidates: [...session.remoteTips, ...remote.remoteTips],
    remote,
    previousBaseCommits: [],
    message: statsMessage('resolve', pushStats),
    resolutions: commitResolutions,
    stats: pushStats,
    applyErrors: applyRes.errors,
    warnings: applyRes.warnings,
    startedAt,
  });
}

async function resolveNormalConflicts(
  settings: Settings,
  pending: PendingMerge,
  decisions: Record<string, ConflictDecision>,
  startedAt: number,
): Promise<SyncReport> {
  const sf = await nextStampFactory(settings.clientId);
  const fin = finalizeWithDecisions({
    base: pending.baseTree,
    autoMergedTree: pending.autoMergedTree,
    conflicts: pending.conflicts,
    decisions,
    stampFactory: sf,
    authorClientId: settings.clientId,
    existingResolutions: pending.autoResolutions,
  });
  const now = Date.now();
  const userRecords = buildUserDecisionRecords(
    pending.conflicts,
    decisions,
    fin.tree,
    now,
    settings.clientId,
  );
  await saveResolutions(userRecords).catch(() => undefined);

  const obs = await observeLocalIntoBranch(settings);
  let branch = obs.branch;
  const cached = new CachedRepo(createRepoBackend(settings));
  const describe = await cached.ensureReady();
  const repoId = describe.repoId;

  const meta = await getMeta();
  if (meta.repoId !== null && meta.repoId !== repoId) {
    branch = {
      localBaseTree: {},
      localBaseCommits: [],
      localBranchTree: cloneTree(obs.observed.tree),
      localDeletionStamps: {},
    };
    await kvSet('branch', branch);
    await kvSet('pendingMerge', null);
  }
  if (meta.repoId !== repoId) {
    await saveMeta({ repoId });
  }

  const remote = await loadRemoteState(cached, settings, [
    ...pending.autoResolutions,
    ...userRecords,
  ]);
  const m = merge(
    branch.localBaseTree,
    branch.localBranchTree,
    remote.remoteMergedTree,
    { ...remote.mergeOpts, reuseResolutions: true },
    remote.knownRes,
    { oursDeletionStamps: branch.localDeletionStamps },
  );
  const allConflicts = dedupeConflicts([...remote.foldConflicts, ...m.conflicts]);

  if (allConflicts.length > 0) {
    const nextPending: PendingMerge = {
      baseTree: cloneTree(branch.localBaseTree),
      baseCommits: [...branch.localBaseCommits],
      remoteTips: [...remote.remoteTips],
      remoteMergedTree: cloneTree(remote.remoteMergedTree),
      autoMergedTree: cloneTree(m.tree),
      conflicts: allConflicts,
      autoResolutions: dedupeResolutions([...remote.foldAutoRes, ...m.resolutions]),
      createdAt: Date.now(),
    };
    await kvSet('smartOnboardingSession', null);
    return persistConflictPending(
      nextPending,
      m.stats,
      startedAt,
      '解决期间检测到新的变更或分歧，请确认剩余冲突后再提交',
    );
  }

  await kvSet('smartOnboardingSession', null);
  const applyRes = await applyTreeToChrome(m.tree, settings, '应用冲突解决结果');
  const verified = buildVerifiedTree(m.tree, obs.observed.tree, applyRes.observed.tree, applyRes.unappliedNodeIds);
  const commitResolutions = dedupeResolutions([
    ...remote.foldAutoRes,
    ...m.resolutions,
    ...userRecords,
  ]);

  if (
    remote.remoteTips.length === 1 &&
    logicalTreeFingerprint(verified) === logicalTreeFingerprint(remote.remoteMergedTree)
  ) {
    const report = await recordPullResult({
      targetTree: verified,
      targetCommits: remote.remoteTips,
      repoId,
      status: sameIdSet(branch.localBaseCommits, remote.remoteTips) ? 'noop' : 'pulled',
      message: '冲突解决方案与远端一致，已快进基线',
      startedAt,
    });
    return report;
  }

  return pushResolvedTree({
    cached,
    settings,
    repoId,
    tree: verified,
    parentCandidates: [...branch.localBaseCommits, ...remote.remoteTips],
    remote,
    previousBaseCommits: branch.localBaseCommits,
    message: statsMessage('resolve', m.stats),
    resolutions: commitResolutions,
    stats: m.stats,
    applyErrors: applyRes.errors,
    warnings: applyRes.warnings,
    startedAt,
  });
}

let envStatusCache: { at: number; value: ViewState['env'] } | null = null;

async function getEnvStatus(settings: Settings, forceCheck: boolean): Promise<ViewState['env']> {
  if (!forceCheck && envStatusCache && Date.now() - envStatusCache.at < 3000) {
    return envStatusCache.value;
  }
  let value: ViewState['env'];
  if (settings.backendType === 'local-file') {
    const perm = await queryFolderPermission().catch(() => 'none' as const);
    value = {
      ok: perm === 'granted',
      mode: 'in-extension',
      folderPermission: perm,
      ...(perm === 'granted' ? {} : { message: perm === 'none' ? '尚未选择本地仓库文件夹' : '本地文件夹需要授予读写权限后同步' }),
    };
  } else {
    const hasToken = Boolean(settings.weiyunToken && settings.weiyunToken.trim());
    value = {
      ok: hasToken,
      mode: 'in-extension',
      ...(hasToken ? {} : { message: '尚未配置微云 API Key' }),
    };
  }
  envStatusCache = { at: Date.now(), value };
  return value;
}

export async function getViewState(forceCheck = false): Promise<ViewState> {
  const settings = await loadSettings(false);
  const env = await getEnvStatus(settings, forceCheck);
  const meta = await getMeta();
  const branch = await getBranch();
  const pending = (await kvGet<PendingMerge | null>('pendingMerge')) ?? null;

  let observed = await getObserved();
  if (!observed) {
    try {
      const sf = await nextStampFactory(settings.clientId);
      const hints = await getRecentJournal(10 * 60 * 1000, 4000);
      const treeObs = await observeLocalChrome(settings, null, hints, sf, Date.now());
      observed = treeObs;
    } catch {
      observed = null;
    }
  }

  const localCounts = countNodeKinds(observed?.tree ?? {});
  const conflicts = pending ? pending.conflicts : [];
  const groupCount = new Set(conflicts.map((c) => c.groupFolderId ?? c.id)).size;
  const diffStats = compareTreesForStats(branch.localBaseTree, branch.localBranchTree);
  const needsOnboarding = Boolean(await kvGet<boolean>('needsOnboarding'));

  const backendSummary =
    settings.backendType === 'local-file'
      ? settings.localRepoDir || '未选择本地文件夹'
      : `微云:/${settings.weiyunCloudPath}`;

  return {
    settings: toPublicSettings(settings),
    env,
    sync: {
      inProgress: isSyncRunning(),
      lastSyncAt: meta.lastSyncAt,
      lastReport: meta.lastReport,
      lastError: meta.lastError,
      lastErrorKind: meta.lastErrorKind,
      rateLimitCooldownUntil: meta.rateLimitCooldownUntil ?? 0,
      needsOnboarding,
      repoId: meta.repoId,
      onboardedRepoIds: meta.onboardedRepoIds ?? [],
    },
    conflicts: {
      count: conflicts.length,
      createdAt: pending ? pending.createdAt : null,
      groupCount,
    },
    localCounts: {
      folders: localCounts.folders,
      bookmarks: localCounts.bookmarks,
    },
    branch: {
      baseCommitIds: branch.localBaseCommits,
      localBranchDiffItems: statsSum(diffStats),
    },
    backendSummary,
  };
}

export async function getConflictPageData(): Promise<ConflictPageData> {
  const settings = await loadSettings(false);
  const pending = (await kvGet<PendingMerge | null>('pendingMerge')) ?? null;
  if (!pending) {
    return {
      pending: null,
      conflicts: [],
      commitAuthorLabel: settings.profileLabel,
    };
  }
  return {
    pending: {
      createdAt: pending.createdAt,
      remoteTips: [...pending.remoteTips],
      baseCommits: [...pending.baseCommits],
    },
    conflicts: pending.conflicts,
    commitAuthorLabel: settings.profileLabel,
  };
}

export async function getOnboardingPreview(opts?: {
  localOnly?: boolean;
}): Promise<OnboardingPreview> {
  const settings = await loadSettings(true);
  const meta = await getMeta();
  const branch = await getBranch();
  const localRepoConfigured = isBackendConfigured(settings);

  let localBookmarkCount = 0;
  let localFolderCount = 0;
  try {
    const sf = await nextStampFactory(settings.clientId);
    const hints = await getRecentJournal(10 * 60 * 1000, 4000);
    const prev = await getObserved();
    const live = await observeLocalChrome(settings, prev, hints, sf, Date.now());
    const counts = countNodeKinds(live.tree);
    localBookmarkCount = counts.bookmarks;
    localFolderCount = counts.folders;
  } catch {
    const prev = await getObserved();
    const counts = countNodeKinds(prev?.tree ?? {});
    localBookmarkCount = counts.bookmarks;
    localFolderCount = counts.folders;
  }

  let repoId: string | null =
    settings.backendType === 'local-file'
      ? settings.localRepoId
      : settings.weiyunBinding?.repoId ?? meta.repoId;

  if (opts?.localOnly) {
    const needsOnboarding =
      localRepoConfigured && Boolean(await kvGet<boolean>('needsOnboarding'));
    return {
      needsOnboarding,
      reason: needsOnboarding
        ? '当前浏览器尚未完成接入确认；点击「刷新预览」读取远端历史后选择接入方式'
        : '当前仅显示本机状态（未请求远端）；点击右上角「刷新预览」可读取远端仓库统计',
      remoteLoaded: false,
      repoId,
      localRepoConfigured,
      localBookmarkCount,
      localFolderCount,
      remoteCommitCount: 0,
      remoteBookmarkCount: 0,
      remoteFolderCount: 0,
      remoteTipCount: 0,
      recommendedMode: localBookmarkCount === 0 ? 'remote-wins' : 'smart-merge',
    };
  }

  let remoteCommitCount = 0;
  let remoteBookmarkCount = 0;
  let remoteFolderCount = 0;
  let remoteTipCount = 0;
  let remoteError = '';
  let remoteLoaded = false;

  const rateLimitCooldownUntil = getEffectiveRateLimitCooldownUntil(meta);
  if (rateLimitCooldownUntil > Date.now()) {
    remoteError = formatRateLimitCooldownText(rateLimitCooldownUntil - Date.now());
  } else if (localRepoConfigured) {
    try {
      const cached = new CachedRepo(createRepoBackend(settings));
      const describe = await cached.ensureReady();
      repoId = describe.repoId;
      const allCommitIds = await cached.listCommitIds();
      remoteCommitCount = allCommitIds.length;
      const remote = await loadRemoteState(cached, settings);
      remoteTipCount = remote.remoteTips.length;
      const rc = countNodeKinds(remote.remoteMergedTree);
      remoteBookmarkCount = rc.bookmarks;
      remoteFolderCount = rc.folders;
      remoteLoaded = true;
    } catch (err) {
      remoteError = err instanceof Error ? err.message : String(err);
    }
  }

  const onboardedIds = meta.onboardedRepoIds ?? [];
  const alreadyOnboarded =
    (repoId !== null && onboardedIds.includes(repoId)) ||
    branch.localBaseCommits.length > 0;
  const needsOnboarding = !remoteError && remoteTipCount > 0 && !alreadyOnboarded;

  let reason = '';
  if (!localRepoConfigured) {
    reason = '尚未配置仓库，请先在设置页配置本地文件夹或微云仓库';
  } else if (remoteError) {
    reason = '读取远端仓库信息失败：' + remoteError;
  } else if (needsOnboarding) {
    reason = '远端仓库已有版本历史，且当前浏览器尚未完成接入确认';
  } else if (remoteTipCount === 0) {
    reason = '远端仓库为空，可直接以本机书签初始化或进行首次同步';
  } else {
    reason = '当前浏览器已完成该仓库接入，可正常同步';
  }

  let recommendedMode: 'remote-wins' | 'local-wins' | 'smart-merge' = 'smart-merge';
  if (remoteError) recommendedMode = 'remote-wins';
  else if (remoteTipCount === 0) recommendedMode = 'local-wins';
  else if (localBookmarkCount === 0) recommendedMode = 'remote-wins';

  if (!remoteError) {
    await kvSet('needsOnboarding', needsOnboarding).catch(() => undefined);
  }
  return {
    needsOnboarding,
    reason,
    ...(remoteError ? { remoteError } : {}),
    remoteLoaded,
    repoId,
    localRepoConfigured,
    localBookmarkCount,
    localFolderCount,
    remoteCommitCount,
    remoteBookmarkCount,
    remoteFolderCount,
    remoteTipCount,
    recommendedMode,
  };
}

async function pushTreeNow(
  cached: CachedRepo,
  settings: Settings,
  repoId: string,
  tree: NodeMap,
  parentCandidates: string[],
  previousBaseCommits: string[],
  remote: RemoteState,
  message: string,
  resolutions: ResolutionRecord[],
  applyErrors: Array<{ nodeId: string; op: string; message: string }>,
  warnings: string[],
  startedAt: number,
  stats?: CommitStats,
): Promise<SyncReport> {
  return pushResolvedTree({
    cached,
    settings,
    repoId,
    tree,
    parentCandidates,
    remote,
    previousBaseCommits,
    message,
    resolutions,
    stats: stats ?? compareTreesForStats(remote.remoteMergedTree, tree),
    applyErrors,
    warnings,
    startedAt,
  });
}

export function runOnboarding(mode: OnboardingMode): Promise<SyncReport> {
  return enqueueExclusive(() => runOnboardingInternal(mode));
}

async function runOnboardingInternal(mode: OnboardingMode): Promise<SyncReport> {
  const startedAt = Date.now();
  const settings = await loadSettings(true);
  if (!isBackendConfigured(settings)) {
    return makeSyncReport(
      { ok: false, status: 'not-configured', message: '请先配置本地文件夹仓库或腾讯微云仓库' },
      startedAt,
    );
  }

  const metaOb = await getMeta();
  const obCooldownUntil = getEffectiveRateLimitCooldownUntil(metaOb);
  if (obCooldownUntil > Date.now()) {
    return makeSyncReport(
      {
        ok: false,
        status: 'paused',
        message: formatRateLimitCooldownText(obCooldownUntil - Date.now()),
      },
      startedAt,
    );
  }

  try {
    const cached = new CachedRepo(createRepoBackend(settings));
    const describe = await cached.ensureReady();
    const repoId = describe.repoId;

    const prevObs = await getObserved();
    const hints = await getRecentJournal(10 * 60 * 1000, 4000);
    const sf = await nextStampFactory(settings.clientId);
    const preObs = await observeLocalChrome(settings, prevObs, hints, sf, Date.now());
    await backupTreeQuietly(preObs.tree, `首次接入前自动备份（${mode}）`);
    await kvPutBatch([
      ['pendingMerge', null],
      ['smartOnboardingSession', null],
      ['largeDeletePending', null],
    ]);

    const obs = await observeLocalIntoBranch(settings);
    const branch = obs.branch;
    const remote = await loadRemoteState(cached, settings);

    if (remote.remoteTips.length === 0) {
      const target = ensureValidParents(branch.localBranchTree);
      return pushTreeNow(
        cached,
        settings,
        repoId,
        target,
        [],
        branch.localBaseCommits,
        remote,
        statsMessage('init', compareTreesForStats({}, target)),
        [],
        [],
        [],
        startedAt,
      );
    }
    if (mode === 'local-wins') {
      await backupTreeQuietly(obs.observed.tree, '首次接入：以本机为准覆盖远端前备份本机书签');
      const target = ensureValidParents(obs.observed.tree);
      return pushTreeNow(
        cached,
        settings,
        repoId,
        target,
        remote.remoteTips,
        branch.localBaseCommits,
        remote,
        'onboarding(local-wins): 以本机为准写入主干（其它端将按三方合并拉取）',
        remote.foldAutoRes,
        [],
        [],
        startedAt,
      );
    }
    if (mode === 'remote-wins') {
      return runOnboardingRemoteWins(cached, settings, repoId, branch, obs.observed, remote, startedAt);
    }
    return runOnboardingSmartMerge(cached, settings, repoId, branch, obs.observed, remote, startedAt);
  } catch (err) {
    return handleEngineError(err, startedAt);
  }
}

async function runOnboardingRemoteWins(
  cached: CachedRepo,
  settings: Settings,
  repoId: string,
  branch: BranchState,
  observed: ObservedState,
  remote: RemoteState,
  startedAt: number,
): Promise<SyncReport> {
  const target = buildRemoteWinsOnboardingTarget(remote.remoteMergedTree, observed.tree);
  const applyRes = await applyTreeToChrome(
    target,
    settings,
    '首次接入：以远端为主应用书签并保留本机额外项',
  );
  const verified = buildVerifiedTree(
    target,
    observed.tree,
    applyRes.observed.tree,
    applyRes.unappliedNodeIds,
  );
  return pushTreeNow(
    cached,
    settings,
    repoId,
    verified,
    remote.remoteTips,
    [],
    remote,
    'onboarding(remote-wins): 拉取远端并保留本机额外书签后同步',
    remote.foldAutoRes,
    applyRes.errors,
    applyRes.warnings,
    startedAt,
  );
}

async function runOnboardingSmartMerge(
  cached: CachedRepo,
  settings: Settings,
  repoId: string,
  branch: BranchState,
  observed: ObservedState,
  remote: RemoteState,
  startedAt: number,
): Promise<SyncReport> {
  const aligned = buildSmartAlignment(observed.tree, remote.remoteMergedTree);
  const m = merge(
    aligned.syntheticBase,
    aligned.alignedLocal,
    aligned.alignedRemote,
    mergeOptsOf(settings),
    [],
  );

  if (m.conflicts.length > 0) {
    const createdAt = Date.now();
    const pending: PendingMerge = {
      baseTree: aligned.syntheticBase,
      baseCommits: [...branch.localBaseCommits],
      remoteTips: [...remote.remoteTips],
      remoteMergedTree: cloneTree(remote.remoteMergedTree),
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      autoResolutions: m.resolutions,
      createdAt,
    };
    const session: SmartOnboardingSession = {
      syntheticBase: aligned.syntheticBase,
      remoteTips: [...remote.remoteTips],
      repoId,
      createdAt,
    };
    await kvSet('smartOnboardingSession', session);
    return persistConflictPending(
      pending,
      m.stats,
      startedAt,
      `智能合并有 ${m.conflicts.length} 处分歧需要确认，请在冲突页完成选择`,
    );
  }

  const applyRes = await applyTreeToChrome(m.tree, settings, '首次接入：智能合并应用结果');
  const verified = buildVerifiedTree(
    m.tree,
    observed.tree,
    applyRes.observed.tree,
    applyRes.unappliedNodeIds,
  );
  const pushStats = compareTreesForStats(remote.remoteMergedTree, verified);
  return pushTreeNow(
    cached,
    settings,
    repoId,
    verified,
    remote.remoteTips,
    [],
    remote,
    statsMessage('smart-merge', pushStats),
    dedupeResolutions([...remote.foldAutoRes, ...m.resolutions]),
    applyRes.errors,
    applyRes.warnings,
    startedAt,
    pushStats,
  );
}

function toHistoryItem(
  c: Commit,
  currentTipIds: string[],
  localBaseCommits: string[],
): HistoryItem {
  const item: HistoryItem = {
    id: c.id,
    parents: [...c.parents],
    createdAt: c.createdAt,
    author: { clientId: c.author.clientId, label: c.author.label },
    message: c.message,
    treeHash: c.treeHash,
    resolutionCount: c.resolutions?.length ?? 0,
    isCurrentTip: currentTipIds.includes(c.id),
    isLocalBase: localBaseCommits.includes(c.id),
  };
  if (c.stats) item.stats = { ...c.stats };
  return item;
}

function sortCommitsDesc(list: Commit[]): Commit[] {
  return [...list].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export async function listHistory(
  limit = 100,
  opts?: { localOnly?: boolean },
): Promise<HistoryItem[]> {
  const settings = await loadSettings(true);
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const branch = await getBranch();

  if (opts?.localOnly) {
    const ids = await getCachedCommitIds();
    const map = await getCachedCommits(ids);
    const sorted = sortCommitsDesc(Array.from(map.values())).slice(0, safeLimit);
    return sorted.map((c) => toHistoryItem(c, [], branch.localBaseCommits));
  }

  const meta = await getMeta();
  const rateLimitCooldownUntil = getEffectiveRateLimitCooldownUntil(meta);
  if (rateLimitCooldownUntil > Date.now()) {
    throw new BridgeRpcError(
      formatRateLimitCooldownText(rateLimitCooldownUntil - Date.now()),
      'rate-limited',
      190054,
    );
  }

  if (isBackendConfigured(settings)) {
    try {
      const cached = new CachedRepo(createRepoBackend(settings));
      return await listHistoryFromRepo(cached, safeLimit, branch.localBaseCommits);
    } catch (err) {
      if (isFatalWeiyunApiError(err)) throw err;
      // Non-fatal backend errors still fall back to local IndexedDB cache below.
    }
  }

  const ids = await getCachedCommitIds();
  const map = await getCachedCommits(ids);
  const sorted = sortCommitsDesc(Array.from(map.values())).slice(0, safeLimit);
  const byParentMap = new Map<string, Commit>();
  for (const c of map.values()) byParentMap.set(c.id, c);
  const gp = (id: string): readonly string[] | undefined => byParentMap.get(id)?.parents;
  const tips = filterMaximalIds(sorted.map((c) => c.id), gp);
  return sorted.map((c) => toHistoryItem(c, tips, branch.localBaseCommits));
}

async function listHistoryFromRepo(
  cached: CachedRepo,
  limit: number,
  localBaseCommits: string[],
): Promise<HistoryItem[]> {
  await cached.ensureReady();
  const refIds = await cached.listRefIds();
  const cap = Math.max(limit * 3, 200);
  const collected = new Map<string, Commit>();
  const seen = new Set<string>(refIds);
  const queue: string[] = [...refIds];

  while (queue.length > 0 && collected.size < cap) {
    const batch = queue.splice(0, 100);
    try {
      const res = await cached.ensureCommits(batch);
      for (const [id, c] of res.commits) {
        if (!collected.has(id)) collected.set(id, c);
      }
      for (const c of res.commits.values()) {
        for (const p of c.parents) {
          if (!seen.has(p)) {
            seen.add(p);
            queue.push(p);
          }
        }
      }
    } catch (err) {
      if (isFatalWeiyunApiError(err)) throw err;
      break;
    }
  }

  if (collected.size === 0) {
    const ids = await cached.listCommitIds();
    if (ids.length > 0) {
      const res = await cached.ensureCommits(ids.slice(0, cap)).catch((err) => {
        if (isFatalWeiyunApiError(err)) throw err;
        return null;
      });
      if (res) {
        for (const [id, c] of res.commits) collected.set(id, c);
      }
    }
  }

  const sorted = sortCommitsDesc(Array.from(collected.values())).slice(0, limit);
  const gpFn = (id: string): readonly string[] | undefined => collected.get(id)?.parents;
  const tips = filterMaximalIds(sorted.map((c) => c.id), gpFn);
  return sorted.map((c) => toHistoryItem(c, tips, localBaseCommits));
}

export async function getHistoryDiff(commitId: string): Promise<HistoryDiffResult> {
  const settings = await loadSettings(true);
  const cached = new CachedRepo(createRepoBackend(settings));
  await cached.ensureReady();

  const res = await cached.ensureCommits([commitId]);
  const commit = res.commits.get(commitId);
  if (!commit) throw new Error('未找到指定的历史版本：' + commitId.slice(0, 12));

  const branch = await getBranch();
  const refIds = await cached.listRefIds().catch(() => [] as string[]);

  let before: NodeMap = {};
  if (commit.parents.length > 0) {
    const pRes = await cached.ensureCommits([commit.parents[0]]).catch(() => null);
    const pCommit = pRes ? pRes.commits.get(commit.parents[0]) : undefined;
    before = await readSnapshotNodes(cached, pCommit);
  }
  const after = await readSnapshotNodes(cached, commit);

  const allIds = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  const entries: DiffEntry[] = [];
  for (const id of allIds) {
    const b = before[id];
    const n = after[id];
    if (!b && !n) continue;

    if (n && !b) {
      const entry: DiffEntry = {
        kind: 'added',
        nodeId: id,
        title: n.title,
        afterPath: getBreadcrumbPath(after, id),
        changes: ['新增：' + getBreadcrumbPath(after, id)],
      };
      if (n.kind === 'bookmark') entry.url = n.url ?? '';
      entries.push(entry);
      continue;
    }
    if (b && !n) {
      const entry: DiffEntry = {
        kind: 'deleted',
        nodeId: id,
        title: b.title,
        beforePath: getBreadcrumbPath(before, id),
        changes: ['删除自：' + getBreadcrumbPath(before, id)],
      };
      if (b.kind === 'bookmark') entry.url = b.url ?? '';
      entries.push(entry);
      continue;
    }
    if (!b || !n) continue;

    const posChanged = b.parentId !== n.parentId;
    const titleChanged = b.title !== n.title;
    const urlChanged =
      (n.kind === 'bookmark' || b.kind === 'bookmark') && (b.url ?? '') !== (n.url ?? '');
    const changes: string[] = [];
    if (posChanged) {
      changes.push(`位置：${getBreadcrumbPath(before, id)} → ${getBreadcrumbPath(after, id)}`);
    }
    if (titleChanged) changes.push(`标题：${b.title} → ${n.title}`);
    if (urlChanged) changes.push(`URL：${b.url ?? ''} → ${n.url ?? ''}`);
    if (changes.length === 0) continue;

    const entry: DiffEntry = {
      kind: posChanged ? 'moved' : 'modified',
      nodeId: id,
      title: n.title,
      beforePath: getBreadcrumbPath(before, id),
      afterPath: getBreadcrumbPath(after, id),
      changes,
    };
    if (n.kind === 'bookmark') entry.url = n.url ?? '';
    entries.push(entry);
  }

  return {
    commit: toHistoryItem(commit, refIds, branch.localBaseCommits),
    baseCommitIds: [...commit.parents],
    entries,
  };
}

export function rollbackToCommit(commitId: string): Promise<SyncReport> {
  return enqueueExclusive(() => rollbackToCommitInternal(commitId));
}

async function rollbackToCommitInternal(commitId: string): Promise<SyncReport> {
  const startedAt = Date.now();
  const settings = await loadSettings(true);
  if (!isBackendConfigured(settings)) {
    return makeSyncReport(
      { ok: false, status: 'not-configured', message: '请先配置本地文件夹仓库或腾讯微云仓库' },
      startedAt,
    );
  }

  try {
    const cached = new CachedRepo(createRepoBackend(settings));
    const describe = await cached.ensureReady();
    const repoId = describe.repoId;

    const res = await cached.ensureCommits([commitId]);
    const targetCommit = res.commits.get(commitId);
    if (!targetCommit) {
      return makeSyncReport(
        { ok: false, status: 'error', message: '未找到要回滚的历史版本：' + commitId },
        startedAt,
      );
    }

    const targetTree = await readSnapshotNodes(cached, targetCommit);
    const obs = await observeLocalIntoBranch(settings);
    await backupTreeQuietly(obs.observed.tree, '回滚前自动备份');
    const applyRes = await applyTreeToChrome(
      targetTree,
      settings,
      '回滚到历史版本 ' + commitId.slice(0, 8),
    );
    const P = ensureValidParents(applyRes.observed.tree);
    const remote = await loadRemoteState(cached, settings);

    return await pushTreeNow(
      cached,
      settings,
      repoId,
      P,
      remote.remoteTips,
      [],
      remote,
      'rollback: 恢复到 ' + commitId.slice(0, 8),
      [],
      applyRes.errors,
      applyRes.warnings,
      startedAt,
    );
  } catch (err) {
    return handleEngineError(err, startedAt);
  }
}

export async function compactHistory(
  keepDays: number,
  minKeepCount: number,
  preview: boolean,
): Promise<{ preview?: CompactSummary; applied?: { ok: number; failed: number } }> {
  const settings = await loadSettings(true);
  if (!isBackendConfigured(settings)) {
    throw new Error('请先配置仓库后再执行历史压缩');
  }
  const cached = new CachedRepo(createRepoBackend(settings));
  await cached.ensureReady();

  const allIds = await cached.listCommitIds();
  const commitMap = new Map<string, Commit>();
  for (let i = 0; i < allIds.length; i += 100) {
    const slice = allIds.slice(i, i + 100);
    const res = await cached.ensureCommits(slice).catch((err) => {
      if (isFatalWeiyunApiError(err)) throw err;
      return null;
    });
    if (res) {
      for (const [id, c] of res.commits) commitMap.set(id, c);
    }
  }
  await ensureAncestry(allIds, cached, commitMap);

  const refIds = await cached.listRefIds(true).catch(() => [] as string[]);
  const getParents = (id: string): readonly string[] | undefined => commitMap.get(id)?.parents;
  const currentTipIds = filterMaximalIds(refIds, getParents);
  const availableIds = allIds.filter((id) => commitMap.has(id));

  const safeDays = Math.max(0, Number(keepDays) || 0);
  const safeMinKeep = Math.max(0, Math.floor(Number(minKeepCount) || 0));
  const kept = computeCompactionKeep({
    allCommitIds: availableIds,
    now: Date.now(),
    keepDays: safeDays,
    minKeepCount: safeMinKeep,
    currentTipIds,
    getParents,
    getCreatedAt: (id: string) => commitMap.get(id)?.createdAt,
  });

  const keepSnapshotSet = new Set<string>();
  for (const id of kept.keepIds) {
    const th = commitMap.get(id)?.treeHash;
    if (th) keepSnapshotSet.add(th);
  }
  const pruneSnapshotIds = Array.from(
    new Set(
      kept.pruneIds
        .map((id) => commitMap.get(id)?.treeHash)
        .filter((h): h is string => Boolean(h)),
    ),
  ).filter((h) => !keepSnapshotSet.has(h));

  const counts = await cached.inspectCounts().catch(() => ({ commits: allIds.length, snapshots: 0, refs: 0 }));
  const summary: CompactSummary = {
    totalCommits: availableIds.length,
    totalSnapshots: counts.snapshots,
    keepCommits: kept.keepIds.length,
    pruneCommits: kept.pruneIds.length,
    pruneSnapshots: pruneSnapshotIds.length,
    keepDays: safeDays,
    minKeepCount: safeMinKeep,
  };

  if (preview) {
    return { preview: summary };
  }

  await cached.pruneTipRefs(kept.pruneIds).catch(() => undefined);
  const applied = await cached.trashOrArchiveObjects({
    commits: kept.pruneIds,
    snapshots: pruneSnapshotIds,
  });
  return { applied };
}

export async function getExportSnapshot(backupId?: string): Promise<Snapshot> {
  if (backupId) {
    const entry = await getBackup(backupId);
    if (!entry) throw new Error('未找到指定的本地备份，可能已被轮换清理');
    return entry.snapshot;
  }
  const settings = await loadSettings(true);
  const prev = await getObserved();
  const sf = await nextStampFactory(settings.clientId);
  const hints = await getRecentJournal(10 * 60 * 1000, 4000);
  const obs = await observeLocalChrome(settings, prev, hints, sf, Date.now());
  return { nodes: obs.tree };
}

export function restoreFromBackup(backupId?: string, jsonText?: string): Promise<SyncReport> {
  return enqueueExclusive(() => restoreFromBackupInner(backupId, jsonText));
}

async function restoreFromBackupInner(backupId?: string, jsonText?: string): Promise<SyncReport> {
  const startedAt = Date.now();
  const settings = await loadSettings(true);
  if (!isBackendConfigured(settings)) {
    return makeSyncReport(
      { ok: false, status: 'not-configured', message: '请先配置本地文件夹仓库或腾讯微云仓库' },
      startedAt,
    );
  }

  let backupNodes: NodeMap | null = null;
  try {
    if (jsonText) {
      backupNodes = parseSnapshotBackupJson(jsonText).nodes;
    } else if (backupId) {
      const entry = await getBackup(backupId);
      if (!entry) {
        return makeSyncReport({ ok: false, status: 'error', message: '未找到指定的本地备份' }, startedAt);
      }
      backupNodes = entry.snapshot.nodes;
    } else {
      return makeSyncReport({ ok: false, status: 'error', message: '请提供备份 ID 或备份 JSON 内容' }, startedAt);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeSyncReport({ ok: false, status: 'error', message: msg }, startedAt);
  }

  try {
    const obs = await observeLocalIntoBranch(settings);
    const branchBefore = obs.branch;
    await backupTreeQuietly(obs.observed.tree, '从备份恢复前自动备份');

    const applyRes = await applyTreeToChrome(backupNodes, settings, '从备份恢复书签');
    const mergedLocal = applyLocalObservationToBranch(
      obs.observed.tree,
      applyRes.observed.tree,
      branchBefore.localBranchTree,
    );
    const sf = await nextStampFactory(settings.clientId);
    const hints = await getRecentJournal(10 * 60 * 1000, 4000);
    const deletionStamps = collectLocalDeletionStamps(
      obs.observed,
      applyRes.observed.tree,
      branchBefore.localDeletionStamps,
      hints,
      sf,
      Date.now(),
    );
    const updatedBranch: BranchState = {
      localBaseTree: branchBefore.localBaseTree,
      localBaseCommits: branchBefore.localBaseCommits,
      localBranchTree: mergedLocal,
      localDeletionStamps: deletionStamps,
    };
    await kvPutBatch([
      ['branch', updatedBranch],
      ['largeDeletePending', null],
    ]);

    return await runSyncInternal('manual', { confirmLargeDelete: true });
  } catch (err) {
    return handleEngineError(err, startedAt);
  }
}

export async function getDiagnostics(): Promise<Record<string, unknown>> {
  const settings = await loadSettings(false);
  const meta = await getMeta();
  const branch = await getBranch();
  const observed = await getObserved();
  const pending = (await kvGet<PendingMerge | null>('pendingMerge')) ?? null;
  const cachedIds = await getCachedCommitIds().catch(() => [] as string[]);
  const backups = await listBackups().catch(() => []);

  return {
    generatedAt: Date.now(),
    clientId: settings.clientId,
    profileLabel: settings.profileLabel,
    backendType: settings.backendType,
    repoId: meta.repoId,
    localRepoId: settings.localRepoId,
    weiyunCloudPath: settings.weiyunCloudPath,
    hasWeiyunToken: Boolean(settings.weiyunToken && settings.weiyunToken.trim()),
    baseCommitIds: branch.localBaseCommits,
    counts: {
      cachedCommits: cachedIds.length,
      backups: backups.length,
      observedNodes: Object.keys(observed?.tree ?? {}).length,
      localBaseNodes: Object.keys(branch.localBaseTree).length,
      localBranchNodes: Object.keys(branch.localBranchTree).length,
      deletionStamps: Object.keys(branch.localDeletionStamps).length,
    },
    pendingConflicts: pending ? pending.conflicts.length : 0,
    needsLargeDeleteConfirm: Boolean(await kvGet('largeDeletePending')),
    lastSyncAt: meta.lastSyncAt,
    lastError: meta.lastError,
    lastErrorKind: meta.lastErrorKind,
    lastReport: meta.lastReport ?? null,
    weiyunCallStats: getWeiyunCallStats(),
    autoPausedUntil: meta.autoPausedUntil,
    onboardedRepoIds: meta.onboardedRepoIds ?? [],
    mergeOptions: mergeOptsOf(settings),
    largeDeleteConfirmThreshold: settings.largeDeleteConfirmThreshold,
    syncRoots: { bar: settings.syncBar, other: settings.syncOther, mobile: settings.syncMobile },
  };
}

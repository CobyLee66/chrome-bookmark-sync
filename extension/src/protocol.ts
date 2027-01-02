import type { MergeConflict, ConflictDecision, ResolutionRecord } from '@bookmark-sync/shared/types';
import type { Settings, PublicSettings } from './storage/settings';
import type { SyncReport } from './storage/db';

export interface SyncStatsView {
  added: number;
  modified: number;
  moved: number;
  deleted: number;
}

export interface ViewState {
  settings: PublicSettings;
  env: {
    ok: boolean;
    mode: 'in-extension';
    folderPermission?: 'granted' | 'prompt' | 'denied' | 'none';
    message?: string;
  };
  sync: {
    inProgress: boolean;
    lastSyncAt: number | null;
    lastReport: SyncReport | null;
    lastError: string | null;
    lastErrorKind: string | null;
    rateLimitCooldownUntil?: number;
    needsOnboarding: boolean;
    repoId: string | null;
    onboardedRepoIds: string[];
  };
  conflicts: {
    count: number;
    createdAt: number | null;
    groupCount: number;
  };
  localCounts: {
    folders: number;
    bookmarks: number;
  };
  branch: {
    baseCommitIds: string[];
    localBranchDiffItems: number;
  };
  backendSummary: string;
}

export interface HistoryItem {
  id: string;
  parents: string[];
  createdAt: number;
  author: { clientId: string; label: string };
  message: string;
  treeHash: string;
  stats?: SyncStatsView;
  resolutionCount: number;
  isCurrentTip: boolean;
  isLocalBase: boolean;
}

export interface DiffEntry {
  kind: 'added' | 'deleted' | 'modified' | 'moved';
  nodeId: string;
  title: string;
  url?: string;
  beforePath?: string;
  afterPath?: string;
  changes: string[];
}

export interface HistoryDiffResult {
  commit: HistoryItem;
  baseCommitIds: string[];
  entries: DiffEntry[];
}

export interface ConflictPageData {
  pending: {
    createdAt: number;
    remoteTips: string[];
    baseCommits: string[];
  } | null;
  conflicts: MergeConflict[];
  commitAuthorLabel: string;
}

export interface OnboardingPreview {
  needsOnboarding: boolean;
  reason: string;
  remoteError?: string;
  remoteLoaded?: boolean;
  repoId: string | null;
  localRepoConfigured: boolean;
  localBookmarkCount: number;
  localFolderCount: number;
  remoteCommitCount: number;
  remoteBookmarkCount: number;
  remoteFolderCount: number;
  remoteTipCount: number;
  recommendedMode: 'remote-wins' | 'local-wins' | 'smart-merge';
}

export interface CompactSummary {
  totalCommits: number;
  totalSnapshots: number;
  keepCommits: number;
  pruneCommits: number;
  pruneSnapshots: number;
  keepDays: number;
  minKeepCount: number;
}

export interface LocalRepoInspectView {
  exists: boolean;
  initialized: boolean;
  repoId: string | null;
  writable: boolean;
  commitCount: number;
  snapshotCount: number;
  refCount: number;
}

export interface WeiyunTestView {
  ok: boolean;
  rootPdirKey: string;
  tokenFingerprint: string;
}

export interface BackupMetaItem {
  id: string;
  createdAt: number;
  reason: string;
}

export interface ProfileDetectResult {
  email: string | null;
  profileLabel: string;
  applied: boolean;
}

export type UiRequest =
  | { type: 'state.get' }
  | { type: 'profile.detectAccount' }
  | { type: 'settings.update'; patch: Partial<Settings> }
  | { type: 'repo.inspectLocal'; repoDir?: string }
  | { type: 'repo.testWeiyun'; token: string; endpoint?: string }
  | { type: 'repo.bindLocal'; repoDir?: string }
  | { type: 'repo.bindWeiyun'; token: string; cloudPath: string; endpoint?: string; rebind?: boolean }
  | { type: 'sync.now'; confirmLargeDelete?: boolean }
  | { type: 'sync.dismissError' }
  | { type: 'conflicts.get' }
  | { type: 'conflicts.resolve'; decisions: Record<string, ConflictDecision> }
  | { type: 'onboarding.preview'; localOnly?: boolean }
  | { type: 'onboarding.run'; mode: 'remote-wins' | 'local-wins' | 'smart-merge' }
  | { type: 'history.list'; limit?: number; localOnly?: boolean }
  | { type: 'history.diff'; commitId: string }
  | { type: 'history.rollback'; commitId: string }
  | { type: 'history.compact'; keepDays: number; minKeepCount: number; preview: boolean }
  | { type: 'backup.list' }
  | { type: 'backup.exportHtml'; backupId?: string }
  | { type: 'backup.exportJson'; backupId?: string }
  | { type: 'backup.restore'; backupId: string }
  | { type: 'backup.restoreJson'; text: string }
  | { type: 'diagnostics.get' };

export interface UiResultMap {
  'state.get': ViewState;
  'profile.detectAccount': ProfileDetectResult;
  'settings.update': PublicSettings;
  'repo.inspectLocal': LocalRepoInspectView;
  'repo.testWeiyun': WeiyunTestView;
  'repo.bindLocal': { repoId: string; created: boolean; view: ViewState };
  'repo.bindWeiyun': { repoId: string; tokenFingerprint: string; rootPdirKey: string; view: ViewState };
  'sync.now': SyncReport;
  'sync.dismissError': { ok: true };
  'conflicts.get': ConflictPageData;
  'conflicts.resolve': SyncReport;
  'onboarding.preview': OnboardingPreview;
  'onboarding.run': SyncReport;
  'history.list': HistoryItem[];
  'history.diff': HistoryDiffResult;
  'history.rollback': SyncReport;
  'history.compact': { preview?: CompactSummary; applied?: { ok: number; failed: number } };
  'backup.list': BackupMetaItem[];
  'backup.exportHtml': { html: string; filename: string };
  'backup.exportJson': { json: string; filename: string };
  'backup.restore': SyncReport;
  'backup.restoreJson': SyncReport;
  'diagnostics.get': Record<string, unknown>;
}

export type UiResponse<T> = { ok: true; data: T } | { ok: false; error: { kind: string; message: string } };

export type ResponseFor<R extends UiRequest> = UiResponse<UiResultMap[R['type']]>;

export async function sendUi<R extends UiRequest>(req: R): Promise<UiResultMap[R['type']]> {
  const resp = (await chrome.runtime.sendMessage(req)) as ResponseFor<R> | undefined;
  if (!resp) throw new Error('后台服务未响应，请稍后重试');
  if (!resp.ok) {
    const err = new Error(resp.error.message) as Error & { kind?: string };
    err.kind = resp.error.kind;
    throw err;
  }
  return resp.data;
}

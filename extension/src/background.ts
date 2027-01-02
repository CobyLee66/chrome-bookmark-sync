import type { EventHint } from '@bookmark-sync/shared/localDiff';
import { exportSnapshotToHtml, snapshotToBackupJson } from '@bookmark-sync/shared/backup';
import {
  detectChromeAccountEmail,
  loadSettings,
  refreshProfileLabelFromChrome,
  toPublicSettings,
  updateSettings,
} from './storage/settings';
import { addJournalEvents, getBackup, kvSet, listBackups, saveMeta } from './storage/db';
import { BridgeRpcError, formatBridgeError } from './runtime/errors';
import { sha256Hex } from '@bookmark-sync/shared/canonical';
import { WeiyunClient } from './weiyun/weiyunClient';
import { isApplyingTreeToChrome } from './sync/observer';
import { LocalFileRepoBackend } from './repo/localFile';
import { WeiyunRepoBackend } from './repo/weiyun';
import type { UiRequest, UiResultMap, UiResponse } from './protocol';
import {
  compactHistory,
  getConflictPageData,
  getDiagnostics,
  getExportSnapshot,
  getHistoryDiff,
  getOnboardingPreview,
  getViewState,
  isSyncRunning,
  listHistory,
  observeLocalOnly,
  refreshBadge,
  restoreFromBackup,
  rollbackToCommit,
  runOnboarding,
  runResolveConflicts,
  runSync,
} from './sync/engine';

const ALARM_NAME = 'bookmark-sync-pull';
const CONFLICTS_URL_PATH = 'conflicts.html';

export function computeAutoSyncJitterMs(): number {
  return Math.floor(Math.random() * 8000);
}

function sleepJitter(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function refreshAlarms(): Promise<void> {
  try {
    const settings = await loadSettings(false);
    const period =
      settings.backendType === 'weiyun'
        ? Math.max(2, Number(settings.pullIntervalMinutes) || 5)
        : Math.max(0.5, Number(settings.pullIntervalMinutes) || 1);
    const existing = await Promise.resolve(chrome.alarms.get(ALARM_NAME));
    const currentPeriod = existing && typeof existing.periodInMinutes === 'number' ? existing.periodInMinutes: 0;
    if (!existing || currentPeriod !== period) {
      await Promise.resolve(chrome.alarms.create(ALARM_NAME, { periodInMinutes: period })).catch(
        () => undefined,
      );
    }
  } catch {
    // Alarm APIs are unavailable in some test environments.
  }
}

let pendingHints: EventHint[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let importing = false;
let flushChain: Promise<void> = Promise.resolve();

function flushHints(): Promise<void> {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingHints.length === 0) return flushChain;
  const batch = pendingHints.splice(0, pendingHints.length);
  flushChain = flushChain
    .then(() => addJournalEvents(batch))
    .catch(() => undefined);
  return flushChain;
}

function scheduleLocalDebounce(): void {
  void loadSettings(false)
    .then((settings) => {
      const seconds = Math.max(1, Number(settings.autoPushDebounceSeconds) || 5);
      const delayMs = Math.min(seconds * 1000, 600000);
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void runDebouncedLocalSync();
      }, delayMs);
    })
    .catch(() => undefined);
}

async function runDebouncedLocalSync(): Promise<void> {
  if (importing) {
    scheduleLocalDebounce();
    return;
  }
  try {
    await flushHints();
    await observeLocalOnly();
    const settings = await loadSettings(false);
    if (settings.autoSync) await runSync('auto');
  } catch {
    // Local debounce runs never throw back into Chrome event callbacks.
  }
}

function recordBookmarkHint(hint: EventHint): void {
  pendingHints.push(hint);
  if (pendingHints.length >= 50) {
    void flushHints();
  } else if (flushTimer === null) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushHints();
    }, 200);
  }
  if (!importing && !isApplyingTreeToChrome()) scheduleLocalDebounce();
}

chrome.bookmarks.onCreated.addListener((id) => {
  recordBookmarkHint({ kind: 'created', chromeId: id, time: Date.now() });
});

chrome.bookmarks.onChanged.addListener((id, changeInfo) => {
  const fields: string[] = [];
  if (changeInfo && typeof changeInfo.title === 'string') fields.push('title');
  if (changeInfo && changeInfo.url !== undefined) fields.push('url');
  recordBookmarkHint({ kind: 'changed', chromeId: id, time: Date.now(), fields });
});

chrome.bookmarks.onMoved.addListener((id) => {
  recordBookmarkHint({ kind: 'moved', chromeId: id, time: Date.now() });
});

chrome.bookmarks.onRemoved.addListener((id) => {
  recordBookmarkHint({ kind: 'removed', chromeId: id, time: Date.now() });
});

chrome.bookmarks.onChildrenReordered.addListener((id) => {
  recordBookmarkHint({ kind: 'reordered', chromeId: id, time: Date.now() });
});

chrome.bookmarks.onImportBegan.addListener(() => {
  importing = true;
});

chrome.bookmarks.onImportEnded.addListener(() => {
  importing = false;
  scheduleLocalDebounce();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== ALARM_NAME) return;
  void (async () => {
    const settings = await loadSettings(false);
    if (!settings.autoSync) return;
    const jitterMs = computeAutoSyncJitterMs();
    if (jitterMs > 0) await sleepJitter(jitterMs);
    const latest = await loadSettings(false);
    if (latest.autoSync) await runSync('alarm');
  })().catch(() => undefined);
});

chrome.notifications.onClicked.addListener((notificationId) => {
  try {
    void Promise.resolve(
      chrome.tabs.create({ url: chrome.runtime.getURL(CONFLICTS_URL_PATH) }),
    ).catch(() => undefined);
  } catch {
    // Ignore tab opening failures.
  }
  try {
    void Promise.resolve(chrome.notifications.clear(notificationId)).catch(() => undefined);
  } catch {
    // Ignore notification cleanup failures.
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await loadSettings(true);
    await refreshAlarms();
    await refreshBadge();
    if (!isSyncRunning()) {
      await sleepJitter(computeAutoSyncJitterMs());
      if (!isSyncRunning()) await runSync('startup');
    }
  })().catch(() => undefined);
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await refreshAlarms();
    await refreshBadge();
    if (!isSyncRunning()) {
      await sleepJitter(computeAutoSyncJitterMs());
      if (!isSyncRunning()) await runSync('startup');
    }
  })().catch(() => undefined);
});

chrome.identity?.onSignInChanged?.addListener(() => {
  void (async () => {
    await loadSettings(true);
    await refreshBadge();
  })().catch(() => {});
});

function respond<K extends UiRequest['type']>(type: K, data: UiResultMap[K]): UiResultMap[K] {
  return data;
}

async function handleUiRequest(msg: UiRequest): Promise<UiResultMap[UiRequest['type']]> {
  switch (msg.type) {
    case 'state.get':
      return respond('state.get', await getViewState(false));
    case 'profile.detectAccount': {
      const email = await detectChromeAccountEmail();
      const next = await refreshProfileLabelFromChrome();
      return respond('profile.detectAccount', {
        email,
        profileLabel: next.profileLabel,
        applied: Boolean(email),
      });
    }
    case 'settings.update': {
      const next = await updateSettings(msg.patch);
      await saveMeta({ autoPausedUntil: 0, lastError: null, lastErrorKind: null });
      await kvSet('needsOnboarding', false);
      await refreshAlarms();
      return respond('settings.update', toPublicSettings(next));
    }
    case 'repo.inspectLocal': {
      const view = await new LocalFileRepoBackend(msg.repoDir ?? '', null).inspectLocal();
      return respond('repo.inspectLocal', view);
    }
    case 'repo.testWeiyun': {
      const settings = await loadSettings(false);
      const token = (msg.token ?? '').trim() || settings.weiyunToken;
      if (!token) {
        throw new BridgeRpcError('请先粘贴微云 API Key', 'auth');
      }
      const endpoint = msg.endpoint !== undefined ? msg.endpoint.trim() || undefined : undefined;
      const client = new WeiyunClient(token, endpoint ? { endpoint } : {});
      const res = await client.testConnection();
      return respond('repo.testWeiyun', {
        ok: true,
        rootPdirKey: res.rootPdirKey,
        tokenFingerprint: sha256Hex(token.trim()),
      });
    }
    case 'repo.bindLocal': {
      const local = new LocalFileRepoBackend(msg.repoDir ?? '', null);
      const inspect = await local.inspectLocal().catch(() => null);
      const created = !inspect || !inspect.initialized;
      const describe = await local.ensureReady();
      await updateSettings({
        backendType: 'local-file',
        localRepoDir: (msg.repoDir && msg.repoDir.trim()) || describe.locationLabel,
        localRepoId: describe.repoId,
      });
      await saveMeta({ autoPausedUntil: 0, lastError: null, lastErrorKind: null });
      await kvSet('needsOnboarding', false);
      await refreshAlarms();
      return respond('repo.bindLocal', {
        repoId: describe.repoId,
        created,
        view: await getViewState(true),
      });
    }
    case 'repo.bindWeiyun': {
      const settings = await loadSettings(true);
      const token = msg.token.trim();
      const cloudPath = msg.cloudPath.trim();
      if (!token) throw new BridgeRpcError('请先粘贴微云 API Key', 'auth');
      if (!cloudPath) throw new BridgeRpcError('请填写微云云端目录路径', 'bad-request');
      const inner = new WeiyunRepoBackend(
        token,
        msg.cloudPath,
        msg.endpoint || undefined,
        msg.rebind ? null : settings.weiyunBinding,
      );
      const describe = await inner.ensureReady();
      const binding = inner.getBinding();
      if (!binding) throw new BridgeRpcError('获取微云仓库绑定信息失败', 'internal');

      const wasWeiyun = settings.backendType === 'weiyun';
      await updateSettings({
        backendType: 'weiyun',
        weiyunToken: token,
        weiyunCloudPath: msg.cloudPath,
        weiyunEndpoint: msg.endpoint ?? settings.weiyunEndpoint,
        weiyunBinding: binding,
        pullIntervalMinutes: wasWeiyun ? settings.pullIntervalMinutes : 5,
        autoPushDebounceSeconds: wasWeiyun ? settings.autoPushDebounceSeconds : 30,
      });
      await saveMeta({
        autoPausedUntil: 0,
        rateLimitCooldownUntil: 0,
        lastError: null,
        lastErrorKind: null,
      });
      await kvSet('needsOnboarding', false);
      await refreshAlarms();
      return respond('repo.bindWeiyun', {
        repoId: describe.repoId,
        tokenFingerprint: binding.tokenFingerprint,
        rootPdirKey: binding.rootPdirKey,
        view: await getViewState(true),
      });
    }
    case 'sync.now':
      return respond(
        'sync.now',
        await runSync('manual', { confirmLargeDelete: msg.confirmLargeDelete }),
      );
    case 'sync.dismissError':
      await saveMeta({ lastError: null, lastErrorKind: null });
      return respond('sync.dismissError', { ok: true });
    case 'conflicts.get':
      return respond('conflicts.get', await getConflictPageData());
    case 'conflicts.resolve':
      return respond('conflicts.resolve', await runResolveConflicts(msg.decisions));
    case 'onboarding.preview':
      return respond('onboarding.preview', await getOnboardingPreview({ localOnly: msg.localOnly === true }));
    case 'onboarding.run':
      return respond('onboarding.run', await runOnboarding(msg.mode));
    case 'history.list':
      return respond(
        'history.list',
        await listHistory(msg.limit, { localOnly: msg.localOnly === true }),
      );
    case 'history.diff':
      return respond('history.diff', await getHistoryDiff(msg.commitId));
    case 'history.rollback':
      return respond('history.rollback', await rollbackToCommit(msg.commitId));
    case 'history.compact': {
      const r = await compactHistory(msg.keepDays, msg.minKeepCount, msg.preview);
      return respond('history.compact', {
        ...(r.preview ? { preview: r.preview } : {}),
        ...(r.applied ? { applied: r.applied } : {}),
      });
    }
    case 'backup.list': {
      const all = await listBackups();
      return respond(
        'backup.list',
        all.map((b) => ({ id: b.id, createdAt: b.createdAt, reason: b.reason })),
      );
    }
    case 'backup.exportHtml': {
      const snap = await getExportSnapshot(msg.backupId);
      const html = exportSnapshotToHtml(snap);
      const dateStr = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      return respond('backup.exportHtml', { html, filename: `bookmarks-backup-${dateStr}.html` });
    }
    case 'backup.exportJson': {
      const settings = await loadSettings(false);
      const snap = await getExportSnapshot(msg.backupId);
      const json = snapshotToBackupJson(snap, { label: settings.profileLabel });
      const dateStr = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      return respond('backup.exportJson', { json, filename: `bookmarks-backup-${dateStr}.json` });
    }
    case 'backup.restore':
      return respond('backup.restore', await restoreFromBackup(msg.backupId, undefined));
    case 'backup.restoreJson':
      return respond('backup.restoreJson', await restoreFromBackup(undefined, msg.text));
    case 'diagnostics.get':
      return respond('diagnostics.get', await getDiagnostics());
    default:
      throw new Error('未知的请求类型');
  }
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!message || typeof (message as { type?: unknown }).type !== 'string') {
    const badResp: UiResponse<unknown> = {
      ok: false,
      error: { kind: 'bad-request', message: '非法的后台请求格式' },
    };
    try {
      sendResponse(badResp);
    } catch {
      // Ignore sendResponse errors if the caller already disconnected.
    }
    return true;
  }

  void handleUiRequest(message as UiRequest)
    .then((data) => {
      const resp: UiResponse<unknown> = { ok: true, data };
      try {
        sendResponse(resp);
      } catch {
        // Caller port already closed.
      }
    })
    .catch((err: unknown) => {
      const resp: UiResponse<unknown> = { ok: false, error: formatBridgeError(err) };
      try {
        sendResponse(resp);
      } catch {
        // Caller port already closed.
      }
    });
  return true;
});

void loadSettings(false).catch(() => undefined);
void refreshAlarms().catch(() => undefined);
void refreshBadge().catch(() => undefined);

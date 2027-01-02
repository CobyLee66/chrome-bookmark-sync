import type {
  Commit,
  NodeMap,
  ResolutionRecord,
  Snapshot,
  Stamp,
  StampFactory,
} from '@bookmark-sync/shared/types';
import type { EventHint, ObservedState } from '@bookmark-sync/shared/localDiff';

const DB_NAME = 'bookmark-sync-db';
const DB_VERSION = 2;
const REQUIRED_STORES = ['kv', 'journal', 'commits', 'snapshots', 'resolutions', 'backups'] as const;
const OPEN_DB_TIMEOUT_MS = 10000;

export interface BranchState {
  localBaseTree: NodeMap;
  localBaseCommits: string[];
  localBranchTree: NodeMap;
  localDeletionStamps: Record<string, Stamp>;
}

export interface SyncReport {
  ok: boolean;
  status:
    | 'ok'
    | 'pushed'
    | 'pulled'
    | 'noop'
    | 'conflict'
    | 'needs-onboarding'
    | 'needs-confirm'
    | 'not-configured'
    | 'paused'
    | 'error';
  startedAt: number;
  finishedAt: number;
  message: string;
  stats?: { added: number; modified: number; moved: number; deleted: number };
  conflictCount?: number;
  commitId?: string;
  applyErrors?: { nodeId: string; op: string; message: string }[];
  warnings?: string[];
  needsConfirmReason?: string;
}

export interface MetaState {
  lastSyncAt: number | null;
  lastReport: SyncReport | null;
  lastError: string | null;
  lastErrorKind: string | null;
  autoPausedUntil: number;
  rateLimitCooldownUntil: number;
  repoId: string | null;
  onboardedRepoIds: string[];
  notifiedConflictKey: string | null;
  stampSeqCounter: number;
  lastBackupAt: number | null;
}

export interface BackupEntry {
  id: string;
  createdAt: number;
  reason: string;
  snapshot: Snapshot;
}

const DEFAULT_BRANCH: BranchState = {
  localBaseTree: {},
  localBaseCommits: [],
  localBranchTree: {},
  localDeletionStamps: {},
};

export const DEFAULT_META: MetaState = {
  lastSyncAt: null,
  lastReport: null,
  lastError: null,
  lastErrorKind: null,
  autoPausedUntil: 0,
  rateLimitCooldownUntil: 0,
  repoId: null,
  onboardedRepoIds: [],
  notifiedConflictKey: null,
  stampSeqCounter: 0,
  lastBackupAt: null,
};

let dbPromise: Promise<IDBDatabase> | null = null;
let openedDb: IDBDatabase | null = null;

function missingRequiredStores(db: IDBDatabase): string[] {
  return REQUIRED_STORES.filter((name) => !db.objectStoreNames.contains(name));
}

function openDatabaseOnce(version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = indexedDB.open(DB_NAME, version);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`打开 IndexedDB 超时（版本 ${version}，可能被其它标签页阻塞）`));
    }, OPEN_DB_TIMEOUT_MS);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('journal')) {
        db.createObjectStore('journal', { keyPath: 'seq', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('commits')) db.createObjectStore('commits');
      if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots');
      if (!db.objectStoreNames.contains('resolutions')) db.createObjectStore('resolutions');
      if (!db.objectStoreNames.contains('backups')) db.createObjectStore('backups');
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      db.onversionchange = () => {
        db.close();
        if (openedDb === db) {
          openedDb = null;
          dbPromise = null;
        }
      };
      db.onclose = () => {
        if (openedDb === db) {
          openedDb = null;
          dbPromise = null;
        }
      };
      resolve(db);
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(req.error ?? new Error(`打开 IndexedDB 失败（版本 ${version}）`));
    };
    req.onblocked = () => {
      // 等待旧连接关闭；超过 OPEN_DB_TIMEOUT_MS 由计时器拒绝
    };
  });
}

async function openDbInternal(version: number, retriesLeft: number): Promise<IDBDatabase> {
  const db = await openDatabaseOnce(version);
  const missing = missingRequiredStores(db);
  if (missing.length === 0) {
    openedDb = db;
    return db;
  }
  const nextVersion = Math.max(version + 1, db.version + 1);
  db.close();
  if (retriesLeft <= 0) {
    throw new Error(`IndexedDB 缺少必需的对象存储（${missing.join(', ')}），自动修复失败`);
  }
  return openDbInternal(nextVersion, retriesLeft - 1);
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const p = openDbInternal(DB_VERSION, 1);
  dbPromise = p;
  p.catch(() => {
    if (dbPromise === p) dbPromise = null;
  });
  return p;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 请求失败'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
  });
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  const tx = db.transaction('kv', 'readonly');
  return reqToPromise(tx.objectStore('kv').get(key)) as Promise<T | undefined>;
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('kv', 'readwrite');
  tx.objectStore('kv').put(value, key);
  await txDone(tx);
}

export async function kvPutBatch(entries: Array<[string, unknown]>): Promise<void> {
  if (!entries.length) return;
  const db = await openDb();
  const tx = db.transaction('kv', 'readwrite');
  const store = tx.objectStore('kv');
  for (const [key, value] of entries) store.put(value, key);
  await txDone(tx);
}

export { kvPutBatch as kvBatchPut };

export async function getBranch(): Promise<BranchState> {
  const saved = await kvGet<Partial<BranchState>>('branch');
  if (!saved) return structuredClone(DEFAULT_BRANCH);
  return {
    localBaseTree: saved.localBaseTree ?? {},
    localBaseCommits: saved.localBaseCommits ?? [],
    localBranchTree: saved.localBranchTree ?? {},
    localDeletionStamps: saved.localDeletionStamps ?? {},
  };
}

export async function saveBranch(branch: BranchState): Promise<void> {
  await kvSet('branch', branch);
}

export async function getMeta(): Promise<MetaState> {
  return { ...DEFAULT_META, ...((await kvGet<Partial<MetaState>>('meta')) ?? {}) };
}

let metaWriteChain: Promise<unknown> = Promise.resolve();

export function saveMeta(patch: Partial<MetaState>): Promise<MetaState> {
  const run = metaWriteChain.then(async () => {
    const next = { ...(await getMeta()), ...patch };
    await kvSet('meta', next);
    return next;
  });
  metaWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

let maxStampSeq = 0;

export async function nextStampFactory(clientId: string): Promise<StampFactory> {
  const meta = await getMeta();
  maxStampSeq = Math.max(maxStampSeq, meta.stampSeqCounter || 0, Date.now());
  let calls = 0;
  return (wallTime?: number): Stamp => {
    const wall = wallTime ?? Date.now();
    maxStampSeq = Math.max(maxStampSeq + 1, Date.now());
    const seq = maxStampSeq;
    calls += 1;
    if (calls % 20 === 0) {
      void saveMeta({ stampSeqCounter: maxStampSeq }).catch(() => {});
    }
    return { wall, seq, clientId };
  };
}

export async function getObserved(): Promise<ObservedState | null> {
  return (await kvGet<ObservedState>('observed')) ?? null;
}

export async function saveObserved(state: ObservedState): Promise<void> {
  await kvSet('observed', state);
}

export async function addJournalEvents(events: EventHint[]): Promise<void> {
  if (!events.length) return;
  const db = await openDb();
  const tx = db.transaction('journal', 'readwrite');
  const store = tx.objectStore('journal');
  for (const e of events) store.add(e);
  await txDone(tx);
}

export async function getRecentJournal(
  maxAgeMs = 10 * 60 * 1000,
  limit = 4000,
): Promise<EventHint[]> {
  const db = await openDb();
  const tx = db.transaction('journal', 'readonly');
  const store = tx.objectStore('journal');
  const cutoff = Date.now() - maxAgeMs;
  const collected: Array<EventHint & { seq?: number }> = [];

  await new Promise<void>((resolve, reject) => {
    const req = store.openCursor(null, 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor || collected.length >= limit) {
        resolve();
        return;
      }
      const val = cursor.value as EventHint & { seq?: number };
      if (val && typeof val.time === 'number' && val.time >= cutoff) {
        collected.push(val);
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error('读取事件日志失败'));
  });

  return collected.reverse().map(({ seq: _seq, ...rest }) => rest as EventHint);
}

export async function pruneJournal(maxAgeMs = 24 * 3600 * 1000): Promise<void> {
  const db = await openDb();
  const cutoff = Date.now() - maxAgeMs;
  const tx = db.transaction('journal', 'readwrite');
  const store = tx.objectStore('journal');
  const req = store.openCursor();
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    const val = cursor.value as EventHint;
    if (val.time < cutoff) cursor.delete();
    cursor.continue();
  };
  await txDone(tx);
}

export async function getCachedCommit(id: string): Promise<Commit | undefined> {
  const db = await openDb();
  const tx = db.transaction('commits', 'readonly');
  return reqToPromise(tx.objectStore('commits').get(id)) as Promise<Commit | undefined>;
}

export async function getCachedCommits(ids: string[]): Promise<Map<string, Commit>> {
  const out = new Map<string, Commit>();
  if (!ids.length) return out;
  const db = await openDb();
  const tx = db.transaction('commits', 'readonly');
  const store = tx.objectStore('commits');
  const uniq = [...new Set(ids)];
  const results = await Promise.all(uniq.map((id) => reqToPromise(store.get(id))));
  uniq.forEach((id, i) => {
    const val = results[i] as Commit | undefined;
    if (val) out.set(id, val);
  });
  return out;
}

export async function getAllCachedCommits(): Promise<Map<string, Commit>> {
  const db = await openDb();
  const tx = db.transaction('commits', 'readonly');
  const store = tx.objectStore('commits');
  const [keys, values] = await Promise.all([
    reqToPromise(store.getAllKeys()),
    reqToPromise(store.getAll()),
  ]);
  const out = new Map<string, Commit>();
  for (let i = 0; i < keys.length; i++) {
    out.set(String(keys[i]), values[i] as Commit);
  }
  return out;
}

export async function putCachedCommits(commits: Commit[]): Promise<void> {
  if (!commits.length) return;
  const db = await openDb();
  const tx = db.transaction('commits', 'readwrite');
  const store = tx.objectStore('commits');
  for (const c of commits) store.put(c, c.id);
  await txDone(tx);
}

export async function getCachedCommitIds(): Promise<string[]> {
  const db = await openDb();
  const tx = db.transaction('commits', 'readonly');
  const keys = await reqToPromise(tx.objectStore('commits').getAllKeys());
  return keys.map(String);
}

export async function getCachedSnapshot(treeHash: string): Promise<Snapshot | undefined> {
  const db = await openDb();
  const tx = db.transaction('snapshots', 'readonly');
  return reqToPromise(tx.objectStore('snapshots').get(treeHash)) as Promise<Snapshot | undefined>;
}

export async function putCachedSnapshot(treeHash: string, snapshot: Snapshot): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('snapshots', 'readwrite');
  tx.objectStore('snapshots').put(snapshot, treeHash);
  await txDone(tx);
}

export async function saveResolutions(records: ResolutionRecord[]): Promise<void> {
  if (!records.length) return;
  const existingList = await getAllResolutions();
  const merged = new Map<string, ResolutionRecord>();
  for (const r of existingList) merged.set(r.conflictFingerprint, r);
  const changed = new Map<string, ResolutionRecord>();

  for (const r of records) {
    if (!r || typeof r.conflictFingerprint !== 'string') continue;
    const prev = merged.get(r.conflictFingerprint);
    if (!prev || r.resolvedAt >= prev.resolvedAt) {
      merged.set(r.conflictFingerprint, r);
      changed.set(r.conflictFingerprint, r);
    }
  }

  if (!changed.size) return;
  const db = await openDb();
  const tx = db.transaction('resolutions', 'readwrite');
  const store = tx.objectStore('resolutions');
  for (const r of changed.values()) {
    store.put(r, r.conflictFingerprint);
  }
  await txDone(tx);
}

export async function getAllResolutions(): Promise<ResolutionRecord[]> {
  const db = await openDb();
  const tx = db.transaction('resolutions', 'readonly');
  return (await reqToPromise(tx.objectStore('resolutions').getAll())) as ResolutionRecord[];
}

export async function putBackup(backup: BackupEntry): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction('backups', 'readwrite');
    tx.objectStore('backups').put(backup, backup.id);
    await txDone(tx);
    const all = await listBackups();
    if (all.length > 20) {
      const toDelete = all.slice(20).map((b) => b.id);
      const tx2 = db.transaction('backups', 'readwrite');
      const s2 = tx2.objectStore('backups');
      for (const id of toDelete) s2.delete(id);
      await txDone(tx2);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`保存本地自动备份失败（${backup.reason || backup.id}）：${msg}`);
  }
}

export async function listBackups(): Promise<BackupEntry[]> {
  try {
    const db = await openDb();
    const tx = db.transaction('backups', 'readonly');
    const all = (await reqToPromise(tx.objectStore('backups').getAll())) as BackupEntry[];
    return all.sort((a, b) => b.createdAt - a.createdAt);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`读取本地自动备份列表失败：${msg}`);
  }
}

export async function getBackup(id: string): Promise<BackupEntry | undefined> {
  const db = await openDb();
  const tx = db.transaction('backups', 'readonly');
  return reqToPromise(tx.objectStore('backups').get(id)) as Promise<BackupEntry | undefined>;
}

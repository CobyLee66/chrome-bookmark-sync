import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommit, computeTreeHash, sha256Hex } from '@bookmark-sync/shared/canonical';
import type { Commit } from '@bookmark-sync/shared/types';
import { BridgeRpcError } from '../runtime/errors';

const h = vi.hoisted(() => {
  return {
    kv: new Map<string, unknown>(),
    commits: new Map<string, unknown>(),
    snapshots: new Map<string, unknown>(),
    resolutions: new Map<string, unknown>(),
    backups: new Map<string, unknown>(),
    storageLocal: new Map<string, unknown>(),
    chromeNodes: new Map<string, Record<string, unknown>>(),
    nextChromeId: 100,
    counters: {
      ensureReady: 0,
      listRefIds: 0,
      listCommitIds: 0,
      fetchCommits: 0,
      fetchSnapshot: 0,
      writeSnapshot: 0,
      writeCommit: 0,
      putTipRef: 0,
    },
    fetchBatches: [] as string[][],
    handlers: {
      ensureReady: null as null | (() => Promise<unknown>),
      listRefIds: null as null | (() => Promise<string[]>),
      listCommitIds: null as null | (() => Promise<string[]>),
      fetchCommits: null as null | ((ids: string[]) => Promise<unknown>),
      fetchSnapshot: null as null | ((hash: string) => Promise<unknown>),
    },
  };
});

vi.mock('../storage/db', () => {
  const clone = <T,>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
  const defaultMeta = () => ({
    lastSyncAt: null,
    lastReport: null,
    lastError: null,
    lastErrorKind: null,
    autoPausedUntil: 0,
    repoId: null,
    onboardedRepoIds: [],
    notifiedConflictKey: null,
    stampSeqCounter: 0,
    lastBackupAt: null,
  });
  let stampSeq = 0;
  return {
    DEFAULT_META: defaultMeta(),
    kvGet: vi.fn(async (k: string) => clone(h.kv.get(k))),
    kvSet: vi.fn(async (k: string, v: unknown) => {
      h.kv.set(k, clone(v));
    }),
    kvPutBatch: vi.fn(async (entries: Array<[string, unknown]>) => {
      for (const [k, v] of entries) h.kv.set(k, clone(v));
    }),
    getMeta: vi.fn(async () => ({ ...defaultMeta(), ...(clone(h.kv.get('meta')) ?? {}) })),
    saveMeta: vi.fn(async (patch: Record<string, unknown>) => {
      const next = { ...defaultMeta(), ...(clone(h.kv.get('meta')) ?? {}), ...patch };
      h.kv.set('meta', clone(next));
      return next;
    }),
    getBranch: vi.fn(async () =>
      clone(
        h.kv.get('branch') ?? {
          localBaseTree: {},
          localBaseCommits: [],
          localBranchTree: {},
          localDeletionStamps: {},
        },
      ),
    ),
    getObserved: vi.fn(async () => clone(h.kv.get('observed') ?? null)),
    saveObserved: vi.fn(async (s: unknown) => {
      h.kv.set('observed', clone(s));
    }),
    getRecentJournal: vi.fn(async () => []),
    addJournalEvents: vi.fn(async () => {}),
    pruneJournal: vi.fn(async () => {}),
    nextStampFactory: vi.fn(async (clientId: string) => {
      return (wall?: number) => ({ wall: wall ?? Date.now(), seq: ++stampSeq, clientId });
    }),
    getAllResolutions: vi.fn(async () => [...h.resolutions.values()].map(clone)),
    saveResolutions: vi.fn(async (list: Array<{ conflictFingerprint: string }>) => {
      for (const r of list) h.resolutions.set(r.conflictFingerprint, clone(r));
    }),
    getCachedCommit: vi.fn(async (id: string) => clone(h.commits.get(id))),
    getCachedCommits: vi.fn(async (ids: string[]) => {
      const m = new Map<string, unknown>();
      for (const id of ids) if (h.commits.has(id)) m.set(id, clone(h.commits.get(id)));
      return m;
    }),
    getAllCachedCommits: vi.fn(async () => new Map([...h.commits.entries()].map(([k, v]) => [k, clone(v)]))),
    putCachedCommits: vi.fn(async (list: Array<{ id: string }>) => {
      for (const c of list) h.commits.set(c.id, clone(c));
    }),
    getCachedCommitIds: vi.fn(async () => [...h.commits.keys()]),
    getCachedSnapshot: vi.fn(async (hash: string) => clone(h.snapshots.get(hash))),
    putCachedSnapshot: vi.fn(async (hash: string, s: unknown) => {
      h.snapshots.set(hash, clone(s));
    }),
    putBackup: vi.fn(async (b: { id: string }) => {
      h.backups.set(b.id, clone(b));
    }),
    getBackup: vi.fn(async (id: string) => clone(h.backups.get(id))),
    listBackups: vi.fn(async () => [...h.backups.values()]),
  };
});

vi.mock('../repo/index', async () => {
  const { CachedRepo } = await import('../repo/cached');
  const backend = {
    kind: 'weiyun' as const,
    ensureReady: async () => {
      h.counters.ensureReady += 1;
      if (h.handlers.ensureReady) return h.handlers.ensureReady();
      return { kind: 'weiyun', locationLabel: 'fake-cloud', repoId: 'repo-test-1' };
    },
    listRefIds: async () => {
      h.counters.listRefIds += 1;
      return h.handlers.listRefIds ? h.handlers.listRefIds() : [];
    },
    listCommitIds: async () => {
      h.counters.listCommitIds += 1;
      return h.handlers.listCommitIds ? h.handlers.listCommitIds() : [];
    },
    fetchCommits: async (ids: string[]) => {
      h.counters.fetchCommits += 1;
      h.fetchBatches.push([...ids]);
      if (h.handlers.fetchCommits) return h.handlers.fetchCommits(ids);
      return { commits: [], missingIds: ids, errors: [] };
    },
    fetchSnapshot: async (hash: string) => {
      h.counters.fetchSnapshot += 1;
      if (h.handlers.fetchSnapshot) return h.handlers.fetchSnapshot(hash);
      return null;
    },
    writeSnapshot: async () => {
      h.counters.writeSnapshot += 1;
    },
    writeCommit: async (c: { id: string }) => {
      h.counters.writeCommit += 1;
      h.commits.set(c.id, JSON.parse(JSON.stringify(c)));
    },
    putTipRef: async () => {
      h.counters.putTipRef += 1;
    },
    pruneTipRefs: async () => {},
    trashOrArchiveObjects: async () => ({ ok: 0, failed: 0 }),
    inspectCounts: async () => ({ commits: 0, snapshots: 0, refs: 0 }),
  };
  return {
    CachedRepo,
    createRepoBackend: () => backend,
  };
});

function rebuildChromeChildren(ids: string[]): unknown[] {
  return ids.map((id) => {
    const n = h.chromeNodes.get(id)!;
    const kids = (n.children ?? []) as string[];
    const out: Record<string, unknown> = { id: n.id, title: n.title, parentId: n.parentId };
    if (n.url !== undefined) out.url = n.url;
    if (n.folderType) out.folderType = n.folderType;
    if (kids.length) out.children = rebuildChromeChildren(kids);
    return out;
  });
}

function seedChromeBookmarks(count: number): void {
  h.chromeNodes.clear();
  h.nextChromeId = 100;
  h.chromeNodes.set('0', { id: '0', title: '', children: ['1', '2'] });
  h.chromeNodes.set('1', { id: '1', title: '书签栏', parentId: '0', folderType: 'bookmarks-bar', children: [] });
  h.chromeNodes.set('2', { id: '2', title: '其他书签', parentId: '0', folderType: 'other', children: [] });
  for (let i = 0; i < count; i++) {
    const id = String(++h.nextChromeId);
    h.chromeNodes.set(id, { id, title: `书签${i}`, url: `https://local${i}.example/`, parentId: '1' });
    (h.chromeNodes.get('1')!.children as string[]).push(id);
  }
}

function setupChromeGlobal(): void {
  const local = {
    get: vi.fn(async (keys?: string | string[]) => {
      if (typeof keys === 'string') {
        return h.storageLocal.has(keys) ? { [keys]: h.storageLocal.get(keys) } : {};
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of h.storageLocal) out[k] = v;
      return out;
    }),
    set: vi.fn(async (obj: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(obj)) h.storageLocal.set(k, v);
    }),
  };
  vi.stubGlobal('chrome', {
    storage: { local, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    identity: { getProfileUserInfo: vi.fn(async () => ({ email: '' })) },
    runtime: { id: 'test-ext', getURL: (p: string) => p },
    action: {
      setBadgeBackgroundColor: vi.fn(async () => {}),
      setBadgeText: vi.fn(async () => {}),
    },
    notifications: { create: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
    bookmarks: {
      getTree: vi.fn(async () => [{ id: '0', title: '', children: rebuildChromeChildren(['1', '2']) }]),
      get: vi.fn(async (id: string) => (h.chromeNodes.has(id) ? [h.chromeNodes.get(id)] : [])),
      getChildren: vi.fn(async (id: string) => ((h.chromeNodes.get(id)?.children ?? []) as string[]).map((c) => h.chromeNodes.get(c))),
      getSubTree: vi.fn(async (id: string) => [rebuildChromeChildren([id])[0]]),
      create: vi.fn(async (details: { parentId?: string; title?: string; url?: string }) => {
        const id = String(++h.nextChromeId);
        const parentId = details.parentId ?? '1';
        h.chromeNodes.set(id, { id, title: details.title ?? '', url: details.url, parentId, children: details.url ? undefined : [] });
        (h.chromeNodes.get(parentId)!.children as string[]).push(id);
        return h.chromeNodes.get(id);
      }),
      update: vi.fn(async (id: string, changes: Record<string, unknown>) => {
        const n = h.chromeNodes.get(id)!;
        Object.assign(n, changes);
        return n;
      }),
      move: vi.fn(async (id: string, pos: { parentId?: string; index?: number }) => {
        const n = h.chromeNodes.get(id)!;
        const oldKids = h.chromeNodes.get(String(n.parentId))!.children as string[];
        const idxOld = oldKids.indexOf(id);
        if (idxOld >= 0) oldKids.splice(idxOld, 1);
        const newParent = String(pos.parentId ?? n.parentId);
        const kids = h.chromeNodes.get(newParent)!.children as string[];
        kids.splice(pos.index ?? kids.length, 0, id);
        n.parentId = newParent;
        return n;
      }),
      remove: vi.fn(async (id: string) => {
        const n = h.chromeNodes.get(id)!;
        const kids = h.chromeNodes.get(String(n.parentId))!.children as string[];
        const idx = kids.indexOf(id);
        if (idx >= 0) kids.splice(idx, 1);
        h.chromeNodes.delete(id);
      }),
      removeTree: vi.fn(async (id: string) => {
        h.chromeNodes.delete(id);
      }),
    },
  });
}

async function loadEngine() {
  return await import('./engine');
}

async function getStoredMeta(): Promise<Record<string, unknown>> {
  const db = await import('../storage/db');
  return (await db.getMeta()) as unknown as Record<string, unknown>;
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  h.kv.clear();
  h.commits.clear();
  h.snapshots.clear();
  h.resolutions.clear();
  h.backups.clear();
  h.storageLocal.clear();
  h.fetchBatches.length = 0;
  for (const k of Object.keys(h.counters) as Array<keyof typeof h.counters>) h.counters[k] = 0;
  for (const k of Object.keys(h.handlers) as Array<keyof typeof h.handlers>) {
    (h.handlers as Record<string, unknown>)[k] = null;
  }
  seedChromeBookmarks(0);
  h.storageLocal.set('settings', {
    backendType: 'weiyun',
    weiyunToken: 'test-engine-weiyun-token',
    weiyunCloudPath: 'EngineMetaTest',
    autoSync: false,
    profileLabelCustom: true,
    clientId: 'engine-meta-client',
  });
  setupChromeGlobal();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('engine lastSyncAt 只记成功同步与限流冷却', () => {
  it('rate-limited 失败：lastSyncAt 不变、写友好 lastError/lastErrorKind、10 分钟 autoPausedUntil、60 秒手动 0 网络熔断', async () => {
    seedChromeBookmarks(2);
    h.kv.set('meta', { lastSyncAt: 1_000_000, lastError: null, lastErrorKind: null, autoPausedUntil: 0 });
    h.handlers.fetchSnapshot = null;
    h.handlers.listRefIds = async () => {
      throw new BridgeRpcError('微云请求频率超限（190054）', 'rate-limited', 190054);
    };

    const engine = await loadEngine();
    const r1 = await engine.runSync('manual', { confirmLargeDelete: true });
    expect(r1.status).toBe('error');
    expect(r1.ok).toBe(false);
    expect(r1.message).toBe(
      '腾讯微云请求频率超限（190054），已临时暂停自动同步冷却；请几分钟后手动重试，或考虑增大同步间隔。',
    );
    expect(r1.message).not.toContain('type:business');

    const m1 = await getStoredMeta();
    expect(m1.lastSyncAt).toBe(1_000_000);
    expect(m1.lastErrorKind).toBe('rate-limited');
    expect(m1.lastError).toBe(r1.message);
    expect(Number(m1.autoPausedUntil)).toBeGreaterThan(Date.now() + 9 * 60 * 1000);

    const readyCallsAfterFirst = h.counters.ensureReady;
    const refCallsAfterFirst = h.counters.listRefIds;

    // 10 分钟自动冷却内 alarm 触发：0 远端调用，不改 lastSyncAt / lastError
    const rAlarm = await engine.runSync('alarm');
    expect(rAlarm.status).toBe('paused');
    expect(rAlarm.ok).toBe(false);
    expect(rAlarm.message).toBe('微云请求频率超限冷却中，自动同步已临时暂停，请稍后再试');
    expect(h.counters.ensureReady).toBe(readyCallsAfterFirst);
    expect(h.counters.listRefIds).toBe(refCallsAfterFirst);
    const mAlarm = await getStoredMeta();
    expect(mAlarm.lastSyncAt).toBe(1_000_000);
    expect(mAlarm.lastError).toBe(r1.message);
    expect(mAlarm.lastReport).toMatchObject({ status: 'error' });

    // 60 秒手动熔断内手动触发：0 远端调用，返回 paused 友好提示
    const rManual2 = await engine.runSync('manual', { confirmLargeDelete: true });
    expect(rManual2.status).toBe('paused');
    expect(rManual2.ok).toBe(false);
    expect(rManual2.message).toBe('刚触发微云频率限制，请冷却约 1 分钟后再手动重试（本次未发起网络请求）');
    expect(h.counters.ensureReady).toBe(readyCallsAfterFirst);
    expect(h.counters.listRefIds).toBe(refCallsAfterFirst);
    expect((await getStoredMeta()).lastSyncAt).toBe(1_000_000);
  });

  it('限流冷却过期后干净 noop 成功会更新 lastSyncAt 并清除 lastError / autoPausedUntil', async () => {
    h.kv.set('meta', {
      lastSyncAt: 1_000_000,
      lastError: 'old rate limit',
      lastErrorKind: 'rate-limited',
      autoPausedUntil: Date.now() + 10 * 60 * 1000,
    });
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 11 * 60 * 1000);

    const engine = await loadEngine();
    const r = await engine.runSync('manual');
    nowSpy.mockRestore();

    expect(r.ok).toBe(true);
    expect(r.status).toBe('noop');
    const m = await getStoredMeta();
    expect(m.lastSyncAt).toBe(realNow + 11 * 60 * 1000);
    expect(m.lastError).toBeNull();
    expect(m.lastErrorKind).toBeNull();
    expect(m.autoPausedUntil).toBe(0);
  });

  it('冲突挂起（saveMetaLastReport）与 needs-onboarding 路径均不刷新 lastSyncAt', async () => {
    seedChromeBookmarks(1);
    h.kv.set('meta', { lastSyncAt: 1_000_000, repoId: null, onboardedRepoIds: [] });
    h.kv.set('pendingMerge', {
      baseTree: {},
      baseCommits: [],
      remoteTips: [],
      remoteMergedTree: {},
      autoMergedTree: {},
      autoResolutions: [],
      conflicts: [{ fingerprint: 'fp-conflict-1', id: 'c-1' }],
      createdAt: Date.now(),
    });
    let engine = await loadEngine();
    const rConflict = await engine.runSync('manual');
    expect(rConflict.status).toBe('conflict');
    let m = await getStoredMeta();
    expect(m.lastSyncAt).toBe(1_000_000);
    expect(m.lastReport).toMatchObject({ status: 'conflict' });

    // needs-onboarding 分支
    h.kv.set('pendingMerge', null);
    const nodes = {};
    const treeHash = computeTreeHash({ nodes });
    const tip = createCommit({
      parents: [],
      treeHash,
      createdAt: Date.now(),
      author: { clientId: 'remote-dev', label: 'remote' },
      message: 'remote init',
    });
    h.handlers.listRefIds = async () => [tip.id];
    h.handlers.fetchCommits = async (ids: string[]) => ({
      commits: ids.includes(tip.id) ? [tip] : [],
      missingIds: ids.filter((i) => i !== tip.id),
      errors: [],
    });
    h.handlers.fetchSnapshot = async () => ({ nodes });

    vi.resetModules();
    engine = await loadEngine();
    const rOb = await engine.runSync('manual');
    expect(rOb.status).toBe('needs-onboarding');
    m = await getStoredMeta();
    expect(m.lastSyncAt).toBe(1_000_000);
    expect(m.lastReport).toMatchObject({ status: 'needs-onboarding' });
  });

  it('ensureAncestry 单批遇 rate-limited 立即 rethrow，不再请求后续批次', async () => {
    h.kv.set('meta', { lastSyncAt: 1_000_000 });
    const ids120 = Array.from({ length: 120 }, (_, i) => sha256Hex(`parent-hash-${i}`));
    h.handlers.listRefIds = async () => [];
    h.handlers.listCommitIds = async () => ids120;
    h.handlers.fetchCommits = async (ids: string[]) => {
      if (ids.includes(ids120[50])) {
        throw new BridgeRpcError('微云请求频率超限（190054）', 'rate-limited', 190054);
      }
      return { commits: [], missingIds: ids, errors: [] };
    };

    const engine = await loadEngine();
    const r = await engine.runSync('manual', { confirmLargeDelete: true });
    expect(r.status).toBe('error');
    expect((await getStoredMeta()).lastErrorKind).toBe('rate-limited');
    expect((await getStoredMeta()).lastSyncAt).toBe(1_000_000);
    // 只发了第 1 批（成功但空结果）和第 2 批（190054），第 3 批 ids[100..119] 未发出。
    expect(h.counters.fetchCommits).toBe(2);
    expect(h.fetchBatches[1]).toEqual(ids120.slice(50, 100));
    expect(h.fetchBatches.some((b) => b.includes(ids120[100]))).toBe(false);
  });

  it('readSnapshotNodes 遇 rate-limited 立即上抛为错误，不吞成空树继续 merge/push', async () => {
    seedChromeBookmarks(3);
    h.kv.set('meta', { lastSyncAt: 1_000_000 });
    const nodes = {};
    const treeHash = computeTreeHash({ nodes });
    const tip: Commit = createCommit({
      parents: [],
      treeHash,
      createdAt: Date.now(),
      author: { clientId: 'remote-dev', label: 'remote' },
      message: 'tip',
    });
    h.handlers.listRefIds = async () => [tip.id];
    h.handlers.fetchCommits = async () => ({ commits: [tip], missingIds: [], errors: [] });
    h.handlers.fetchSnapshot = async () => {
      throw new BridgeRpcError('微云请求频率超限（190054）', 'rate-limited', 190054);
    };

    const engine = await loadEngine();
    const r = await engine.runSync('manual', { confirmLargeDelete: true });
    expect(r.status).toBe('error');
    const m = await getStoredMeta();
    expect(m.lastErrorKind).toBe('rate-limited');
    expect(m.lastSyncAt).toBe(1_000_000);
    expect(h.counters.writeSnapshot).toBe(0);
    expect(h.counters.writeCommit).toBe(0);
    expect(h.counters.putTipRef).toBe(0);
    // 本地 3 个书签未被覆盖删除
    expect((h.chromeNodes.get('1')!.children as string[]).length).toBe(3);
  });

  it('CachedRepo.ensureReady 实例内幂等：重复调用只调一次 inner.ensureReady', async () => {
    const { CachedRepo } = await import('../repo/cached');
    let innerCalls = 0;
    const inner = {
      kind: 'weiyun' as const,
      ensureReady: async () => {
        innerCalls += 1;
        return { kind: 'weiyun' as const, locationLabel: 'x', repoId: 'r1' };
      },
    };
    const cached = new CachedRepo(inner as never);
    const d1 = await cached.ensureReady();
    const d2 = await cached.ensureReady();
    expect(d1).toBe(d2);
    expect(innerCalls).toBe(1);
  });
});

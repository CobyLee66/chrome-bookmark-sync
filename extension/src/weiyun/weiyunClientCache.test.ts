import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
// @ts-expect-error Local untyped ESM mock MCP server used by E2E and integration tests.
import { startMockWeiyun } from '../../../e2e/mock-mcp-server.mjs';
import { WeiyunClient } from './weiyunClient';
import type { DownloadWithCookieFn } from './weiyunClient';

interface MockWeiyunHandle {
  url: string;
  rootPdirKey: string;
  stats: {
    toolCalls: Record<string, number>;
    mcpRequests: number;
    securityViolations: number;
    downloadGets: number;
    resetCounters(): void;
  };
  getDirectories(): Array<{ dir_key: string; dir_name: string; parent_key: string }>;
  listFilesInDirPath(pathSegments: string[]): Array<{ fileId: string; filename: string; fileSize: number }>;
  close(): Promise<void>;
}

const startMock = startMockWeiyun as (opts?: Record<string, unknown>) => Promise<MockWeiyunHandle>;

const nodeFetchWithCookie: DownloadWithCookieFn = (url, cookie, signal) => {
  return new Promise<Response>((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      target,
      { method: 'GET', headers: { Cookie: cookie }, signal: signal ?? undefined, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('error', reject);
        res.on('end', () => {
          resolve(
            new Response(new Uint8Array(Buffer.concat(chunks)), { status: res.statusCode ?? 200 }),
          );
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
};

let seq = 0;
function freshToken(): string {
  seq += 1;
  return `cache-test-token-${Date.now()}-${seq}`;
}

function makeClient(token: string, endpoint: string, extra?: Record<string, unknown>): WeiyunClient {
  return new WeiyunClient(token, {
    endpoint,
    downloadWithCookie: nodeFetchWithCookie,
    sleep: async () => {},
    ...(extra ?? {}),
  });
}

function listCalls(mock: MockWeiyunHandle): number {
  return mock.stats.toolCalls['weiyun.list'] ?? 0;
}

const openMocks: MockWeiyunHandle[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (openMocks.length) {
    const m = openMocks.pop();
    await m?.close().catch(() => undefined);
  }
});

async function startFreshMock(token: string): Promise<MockWeiyunHandle> {
  const m = await startMock({ validTokens: [token] });
  openMocks.push(m);
  return m;
}

describe('WeiyunClient 目录/列表缓存、写时更新与上传去复核', () => {
  it('跨实例共享 dirCache 与 rootPdirKey：同 token 新实例 ensureDir/getRootPdirKey 0 次 weiyun.list', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    const a = makeClient(token, mock.url);

    const rootKey = await a.getRootPdirKey();
    expect(rootKey).toBe(mock.rootPdirKey);
    const commitsA = await a.ensureDir('SharedRepo/commits');
    expect(commitsA.key).toBeTruthy();

    const beforeB = listCalls(mock);
    const b = makeClient(token, mock.url);
    expect(await b.getRootPdirKey()).toBe(rootKey);
    const commitsB = await b.ensureDir('SharedRepo/commits');
    expect(commitsB.key).toBe(commitsA.key);
    expect(commitsB.parentKey).toBe(commitsA.parentKey);
    expect(listCalls(mock) - beforeB).toBe(0);
  });

  it('ensureDir 遇到 31061（目录外部被删/失效）清空 dirCache 自愈重试一次并成功', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    const seed = makeClient(token, mock.url);
    await seed.ensureDir('HealRepo');
    await seed.ensureDir('HealRepo/sub');

    let injected = 0;
    const rawFetch = globalThis.fetch.bind(globalThis);
    const interceptFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        params?: { name?: string; arguments?: { dir_key?: string } };
      };
      const targetDirKey = parsed.params?.arguments?.dir_key;
      if (injected < 1 && parsed.params?.name === 'weiyun.list' && targetDirKey) {
        const dirs = mock.getDirectories();
        const healRoot = dirs.find((d) => d.dir_name === 'HealRepo');
        if (healRoot && targetDirKey === healRoot.dir_key) {
          injected += 1;
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: (parsed as { id?: unknown }).id ?? 1,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ error: { code: 31061, msg: '目录不存在' } }) }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      return rawFetch(input, init);
    }) as typeof fetch;

    // 先缓存 HealRepo（此时 deepestCachedDir 会命中 HealRepo，触发对其 listDirsOnly）。
    // 由于子路径 HealRepo/child 未缓存，ensureDirInternal 会对 HealRepo 调 listDirsOnly。
    const c = makeClient(token, mock.url, { fetchImpl: interceptFetch });
    const child = await c.ensureDir('HealRepo/child');
    expect(injected).toBe(1);
    expect(child.key).toBeTruthy();
    const dirs = mock.getDirectories();
    expect(dirs.some((d) => d.dir_key === child.key && d.dir_name === 'child')).toBe(true);
  });

  it('listDir 5s TTL + 并发合并 + 根 key 归一 + 返回拷贝隔离 + bypassCache 刷新缓存', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    const a = makeClient(token, mock.url);
    const dir = await a.ensureDir('ListCacheRepo');

    mock.stats.resetCounters();
    const b = makeClient(token, mock.url);
    const [r1, r2, r3] = await Promise.all([b.listDir(dir), b.listDir(dir), b.listDir(dir)]);
    expect(listCalls(mock)).toBe(1);

    r1.files.push({ fileId: 'fake', filename: 'fake', fileSize: 1, fileMtime: 0, fileCtime: 0 });
    r2.dirs.push({ dirName: 'mutated', dirKey: 'fake-dk' });
    const r4 = await b.listDir(dir);
    expect(r4.files.some((f) => f.fileId === 'fake')).toBe(false);
    expect(r4.dirs.some((d) => d.dirName === 'mutated')).toBe(false);
    expect(listCalls(mock)).toBe(1);

    mock.stats.resetCounters();
    await b.listDir(null);
    await b.listDir({ key: mock.rootPdirKey, path: '' });
    await b.listDir(undefined);
    expect(listCalls(mock)).toBe(1);

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 5_100);
    await b.listDir(dir);
    expect(listCalls(mock)).toBe(2);
    nowSpy.mockRestore();

    await b.listDir(dir, { bypassCache: true });
    expect(listCalls(mock)).toBe(3);
    await b.listDir(dir);
    expect(listCalls(mock)).toBe(3);
  });

  it('uploadBytes 不再做全目录 findUploadedFile 复核，写时更新缓存；deleteFilesBatch 同步移除缓存项；create_dir 失效父缓存', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    const a = makeClient(token, mock.url);
    const dir = await a.ensureDir('UploadRepo');
    await a.listDir(dir);

    mock.stats.resetCounters();
    const b = makeClient(token, mock.url);

    const smallBytes = randomBytes(32 * 1024);
    const upSmall = await b.uploadBytes(smallBytes, {
      parentDirKey: dir.key,
      parentKey: dir.parentKey,
      remoteName: 'small.bin',
    });
    expect(upSmall.fileId).toBeTruthy();
    expect(upSmall.fileSize).toBe(smallBytes.byteLength);
    expect(upSmall.renamed).toBe(false);
    expect(listCalls(mock)).toBe(0);

    const listedAfterSmall = await b.listDir(dir);
    expect(listCalls(mock)).toBe(0);
    expect(listedAfterSmall.files.some((f) => f.fileId === upSmall.fileId)).toBe(true);

    // 300KB 随机数据上传并通过 readObjectsBytes 下载逐字节比对（300KB < 512KiB 单块）
    const bytes300k = randomBytes(300 * 1024);
    const up300 = await b.uploadBytes(bytes300k, dir.key, 'rand-300k.bin');
    expect(up300.fileId).toBeTruthy();
    expect(up300.fileSize).toBe(bytes300k.byteLength);
    expect(listCalls(mock)).toBe(0);

    const rawBack = await b.downloadFileBytes(
      { fileId: up300.fileId, fileName: up300.filename, fileSize: up300.fileSize },
      dir.key,
    );
    expect(Buffer.from(rawBack).equals(bytes300k)).toBe(true);

    // 700KB 跨 512KiB 多块 + 多 channel 上传完整性与下载一致性
    const bytes700k = randomBytes(700 * 1024);
    const up700 = await b.uploadBytes(bytes700k, dir.key, 'rand-700k.bin');
    expect(up700.fileSize).toBe(bytes700k.byteLength);
    expect(listCalls(mock)).toBe(0);
    const back700 = await b.downloadFileBytes(
      { fileId: up700.fileId, fileName: up700.filename, fileSize: up700.fileSize },
      dir.key,
    );
    expect(Buffer.from(back700).equals(bytes700k)).toBe(true);

    // deleteFilesBatch 写时移除：5s 内 listDir 非 bypass 立即看不到已删文件且不重新发 weiyun.list
    const listsBeforeDelete = listCalls(mock);
    await b.deleteFilesBatch([{ file_id: upSmall.fileId, pdir_key: dir.key }], false);
    const afterDel = await b.listDir(dir);
    expect(listCalls(mock)).toBe(listsBeforeDelete);
    expect(afterDel.files.some((f) => f.fileId === upSmall.fileId)).toBe(false);
    expect(afterDel.files.some((f) => f.fileId === up300.fileId)).toBe(true);

    // create_dir 后父目录列表缓存被失效：下一次 listDir 重列并看到新子目录
    const parentCacheKeyDir = await b.listDir(dir);
    expect(parentCacheKeyDir.dirs.some((d) => d.dirName === 'newsub')).toBe(false);
    const sub = await b.ensureDir('UploadRepo/newsub');
    expect(sub.key).toBeTruthy();
    const listsBeforeReList = listCalls(mock);
    const afterCreateDirList = await b.listDir(dir);
    expect(listCalls(mock)).toBe(listsBeforeReList + 1);
    expect(afterCreateDirList.dirs.some((d) => d.dirName === 'newsub')).toBe(true);

    expect(mock.stats.securityViolations).toBe(0);
  });

  it('listFilesOf / 秒传重复上传 0 额外 weiyun.list 且 repo 层 listDir 使用共享缓存', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    const { WeiyunRepoBackend } = await import('../repo/weiyun');

    const r1 = new WeiyunRepoBackend(token, 'RepoBackendCache', mock.url, null, {
      downloadWithCookie: nodeFetchWithCookie,
      sleep: async () => {},
    });
    await r1.ensureReady();
    await r1.listFilesOf('refs', false);
    const listsBefore = listCalls(mock);
    const r2 = new WeiyunRepoBackend(token, 'RepoBackendCache', mock.url, r1.getBinding(), {
      downloadWithCookie: nodeFetchWithCookie,
      sleep: async () => {},
    });
    await r2.listFilesOf('refs', false);
    await r2.listFilesOf('refs', false);
    expect(listCalls(mock)).toBe(listsBefore);
  });
});


describe('微云服务端 limit 1–50 真实约束回归（防 limit:100 漏到真实环境）', () => {
  it('分页 limit 为 50，65 个文件跨 2 页完整取回不重不漏，mock 强制拒绝 limit>50', async () => {
    const { WEIYUN_LIST_PAGE_LIMIT } = await import('./weiyunClient');
    expect(WEIYUN_LIST_PAGE_LIMIT).toBeGreaterThanOrEqual(1);
    expect(WEIYUN_LIST_PAGE_LIMIT).toBeLessThanOrEqual(50);

    const token = freshToken();
    const mock = await startFreshMock(token);
    const client = makeClient(token, mock.url);
    const dir = await client.ensureDir('PageLimitRepo');

    for (let start = 0; start < 65; start += 10) {
      await Promise.all(
        Array.from({ length: Math.min(10, 65 - start) }, (_, k) => {
          const i = start + k;
          const bytes = new TextEncoder().encode(`{"index":${i},"pad":"${'x'.repeat(i % 17)}"}`);
          return client.uploadBytes(bytes, { parentDirKey: dir.key, parentKey: dir.parentKey, remoteName: `obj-${i}.json` });
        }),
      );
    }

    mock.stats.resetCounters();
    const res = await client.listDir(dir, { bypassCache: true });
    expect(res.files.length).toBe(65);
    expect(new Set(res.files.map((f) => f.fileId)).size).toBe(65);
    expect(listCalls(mock)).toBe(2);
  });

  it('mock 服务端本身拒绝 limit:100 与 limit:0，错误消息与真实微云一致', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    for (const badLimit of [100, 0, 51]) {
      const resp = await fetch(mock.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', WyHeader: 'mcp_token=' + token },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'weiyun.list', arguments: { limit: badLimit, offset: 0, get_type: 0 } },
        }),
      });
      const text = await resp.text();
      expect(text).toContain('limit must be between 1 and 50');
    }
  });
});


describe('上传通道 len=0 重新预上传真实多轮回传回归', () => {
  it('3MB 跨 6 个分片（mock 第 3 次数据分片返回 len=0）多轮预上传后下载逐字节一致', async () => {
    const token = freshToken();
    const mock = await startFreshMock(token);
    const client = makeClient(token, mock.url, { minCallIntervalMs: 0 });
    const dir = await client.ensureDir('LenZeroMultiRoundRepo');

    const bytes3m = randomBytes(3 * 1024 * 1024);
    const up = await client.uploadBytes(bytes3m, {
      parentDirKey: dir.key,
      parentKey: dir.parentKey,
      remoteName: 'rand-3m-multi-round.bin',
    });
    expect(up.fileId).toBeTruthy();
    expect(up.fileSize).toBe(bytes3m.byteLength);
    expect(up.renamed).toBe(false);

    // 3MB = 6 个 512KiB 分片：通道中途遇 len=0 必须触发额外预上传轮次（>2 次预上传请求）。
    expect(mock.stats.toolCalls['weiyun.upload']).toBeGreaterThan(2);

    const back = await client.downloadFileBytes(
      { fileId: up.fileId, fileName: up.filename, fileSize: up.fileSize },
      dir.key,
    );
    expect(Buffer.from(back).equals(bytes3m)).toBe(true);
    expect(mock.stats.securityViolations).toBe(0);
  });
});

describe('WeiyunRepoBackend format.json repoId 持久缓存（跨 SW 重启）', () => {
  it('首次 ensureReady 记录 fileId→repoId 到 storage.local，模块重载后二次 ensureReady 0 次 weiyun.download', async () => {
    const store = new Map<string, unknown>();
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store.get(key) }),
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
        },
      },
    });

    const token = freshToken();
    const mock = await startFreshMock(token);
    vi.resetModules();
    const { WeiyunRepoBackend: R1 } = await import('../repo/weiyun');
    const opts = {
      downloadWithCookie: nodeFetchWithCookie,
      sleep: async () => {},
      minCallIntervalMs: 0,
    };
    const r1 = new R1(token, 'FormatCacheRepo', mock.url, null, opts);
    const d1 = await r1.ensureReady();
    expect(d1.repoId).toBeTruthy();
    const dlFirst = mock.stats.toolCalls['weiyun.download'] ?? 0;
    expect(dlFirst).toBe(1);
    const storedMap = store.get('weiyunFormatRepoIdByFileId') as Record<string, string>;
    expect(storedMap && Object.values(storedMap).includes(d1.repoId)).toBe(true);

    vi.resetModules();
    const { WeiyunRepoBackend: R2 } = await import('../repo/weiyun');
    const r2 = new R2(token, 'FormatCacheRepo', mock.url, r1.getBinding(), opts);
    mock.stats.resetCounters();
    const d2 = await r2.ensureReady();
    expect(d2.repoId).toBe(d1.repoId);
    expect(mock.stats.toolCalls['weiyun.download'] ?? 0).toBe(0);
  });
});

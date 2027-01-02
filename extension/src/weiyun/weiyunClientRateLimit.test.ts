import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeRpcError, ERROR_KINDS, formatBridgeError } from '../runtime/errors';
import {
  WeiyunClient,
  WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS,
  WEIYUN_DEFAULT_MIN_CALL_INTERVAL_MS,
  WEIYUN_UPLOAD_MAX_ROUNDS,
  DOWNLOAD_PREFETCH_BATCH_SIZE,
  getWeiyunRateLimitCooldownRemainingMs,
  getWeiyunCallStats,
  resetWeiyunCallStatsForTests,
  isFatalWeiyunApiError,
  isCredentialOrQuotaError,
} from './weiyunClient';

let tokenSeq = 0;
function uniqueToken(): string {
  tokenSeq += 1;
  return `rate-limit-test-token-${Date.now()}-${tokenSeq}-${Math.random().toString(36).slice(2)}`;
}

function rpcResponse(body: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: body }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function rateLimitIsErrorPayload(): unknown {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: { code: 190054, msg: '请求次数超限' } }) }],
  };
}

function rateLimitTextPayload(): unknown {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code: 190054, msg: '(190054)请求次数超限' } }) }],
  };
}

function okPayload(): unknown {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, value: 42 }) }] };
}

const instantSleep = async () => {};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WeiyunClient 190054 限流与客户端熔断', () => {
  it('190054 不重试：单次请求只发 1 次 fetch，抛 rate-limited 且格式化消息干净', async () => {
    const fetchImpl = vi.fn(async () => rpcResponse(rateLimitIsErrorPayload()));
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: instantSleep,
    });

    let caught: unknown = null;
    try {
      await client.callTool('weiyun.list', { limit: 100, offset: 0 });
    } catch (err) {
      caught = err;
    }

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(BridgeRpcError);
    expect((caught as BridgeRpcError).kind).toBe(ERROR_KINDS.rateLimited);
    expect((caught as BridgeRpcError).code).toBe(190054);

    const formatted = formatBridgeError(caught);
    expect(formatted.kind).toBe('rate-limited');
    expect(formatted.message).toBe(
      '微云请求频率超限（190054），已进入本地冷却（剩余约 10 分钟），冷却期内不会发送微云请求以免延长限流',
    );
    expect(formatted.message).not.toContain('type:business');
    expect(formatted.message).not.toContain('代码=');
    expect(getWeiyunRateLimitCooldownRemainingMs(client.tokenFingerprint)).toBeGreaterThan(0);
    expect(getWeiyunRateLimitCooldownRemainingMs(client.tokenFingerprint)).toBeLessThanOrEqual(
      WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS,
    );
  });

  it('非 isError 标志但 text 内含 190054 error 同样只请求 1 次并进入熔断', async () => {
    const fetchImpl = vi.fn(async () => rpcResponse(rateLimitTextPayload()));
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: instantSleep,
    });
    await expect(client.callTool('weiyun.upload', {})).rejects.toMatchObject({
      kind: 'rate-limited',
      code: 190054,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('同一 token 冷却期内同实例与新实例均 0 次网络请求，冷却结束后恢复；不同 token 互不影响', async () => {
    const tokenA = uniqueToken();
    const tokenB = uniqueToken();
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);

    const fetchA = vi
      .fn()
      .mockResolvedValueOnce(rpcResponse(rateLimitIsErrorPayload()))
      .mockResolvedValue(rpcResponse(okPayload()));
    const fetchB = vi.fn(async () => rpcResponse(okPayload()));

    const clientA1 = new WeiyunClient(tokenA, {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchA as unknown as typeof fetch,
      sleep: instantSleep,
    });
    const clientA2 = new WeiyunClient(tokenA, {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchA as unknown as typeof fetch,
      sleep: instantSleep,
    });
    const clientB = new WeiyunClient(tokenB, {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchB as unknown as typeof fetch,
      sleep: instantSleep,
    });

    await expect(clientA1.callTool('weiyun.list')).rejects.toMatchObject({ kind: 'rate-limited' });
    expect(fetchA).toHaveBeenCalledTimes(1);

    await expect(clientA1.callTool('weiyun.list')).rejects.toMatchObject({
      kind: 'rate-limited',
      code: 190054,
    });
    await expect(clientA2.callTool('weiyun.download', {})).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    expect(fetchA).toHaveBeenCalledTimes(1);

    nowSpy.mockReturnValue(baseNow + WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS - 1000);
    expect(getWeiyunRateLimitCooldownRemainingMs(clientA1.tokenFingerprint)).toBeGreaterThan(0);
    await expect(clientA2.callTool('weiyun.list')).rejects.toMatchObject({ kind: 'rate-limited' });
    expect(fetchA).toHaveBeenCalledTimes(1);

    await expect(clientB.callTool('weiyun.list')).resolves.toMatchObject({ ok: true });
    expect(fetchB).toHaveBeenCalledTimes(1);

    nowSpy.mockReturnValue(baseNow + WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS + 1000);
    expect(getWeiyunRateLimitCooldownRemainingMs(clientA1.tokenFingerprint)).toBe(0);
    await expect(clientA2.callTool('weiyun.list')).resolves.toMatchObject({ ok: true, value: 42 });
    expect(fetchA).toHaveBeenCalledTimes(2);
  });

  it('isFatalWeiyunApiError 覆盖 rate-limited / quota / credential，不误判普通 mcp-error；保留 isCredentialOrQuotaError 原语义', () => {
    const rl = new BridgeRpcError('rate', ERROR_KINDS.rateLimited, 190054);
    const quota = new BridgeRpcError('quota', ERROR_KINDS.quotaExhausted, 117401);
    const cred = new BridgeRpcError('cred', ERROR_KINDS.credentialExpired, 117402);
    const mcp = new BridgeRpcError('mcp', ERROR_KINDS.mcpError, 50000);

    expect(isFatalWeiyunApiError(rl)).toBe(true);
    expect(isFatalWeiyunApiError(quota)).toBe(true);
    expect(isFatalWeiyunApiError(cred)).toBe(true);
    expect(isFatalWeiyunApiError(mcp)).toBe(false);
    expect(isFatalWeiyunApiError(new Error('plain'))).toBe(false);

    expect(isCredentialOrQuotaError(rl)).toBe(false);
    expect(isCredentialOrQuotaError(quota)).toBe(true);
    expect(isCredentialOrQuotaError(cred)).toBe(true);
  });

  it('prefetchDownloadLinks 遇到 190054 立即停止后续批次，不再发后续批次请求', async () => {
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { params?: { arguments?: { items?: unknown[] } } };
      const items = body.params?.arguments?.items ?? [];
      if (items.length === DOWNLOAD_PREFETCH_BATCH_SIZE) return rpcResponse(rateLimitIsErrorPayload());
      return rpcResponse({ content: [{ type: 'text', text: JSON.stringify({ items: [] }) }] });
    });
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: instantSleep,
    });

    const files = Array.from({ length: 130 }, (_, i) => `file-${i}`);
    await expect(client.prefetchDownloadLinks(files, 'pdir-1')).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('批量预取返回空 items 时不回退逐个 getDownloadLink，40 项最多 2 次批量取链请求', async () => {
    let downloadCalls = 0;
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        params?: { name?: string; arguments?: { items?: unknown[] } };
      };
      if (body.params?.name === 'weiyun.download') {
        downloadCalls += 1;
        return rpcResponse({ content: [{ type: 'text', text: JSON.stringify({ items: [] }) }] });
      }
      return rpcResponse(okPayload());
    });
    const downloadWithCookie = vi.fn();
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      downloadWithCookie,
      sleep: instantSleep,
      minCallIntervalMs: 0,
    });

    const items = Array.from({ length: 40 }, (_, i) => ({ fileId: `fid-${i}`, fileSize: 10 }));
    const out = await client.readObjectsBytes(items, 'pdir-1');
    expect(out).toHaveLength(40);
    expect(out.every((it) => it.text === null && typeof it.error === 'string')).toBe(true);
    expect(downloadCalls).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(downloadWithCookie).not.toHaveBeenCalled();
  });

  it('readObjectsBytes 首批 weiyun.download 撞 190054 立即整体熔断，40 项只发 1 次取链请求', async () => {
    let downloadCalls = 0;
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } };
      if (body.params?.name === 'weiyun.download') {
        downloadCalls += 1;
        return rpcResponse(rateLimitIsErrorPayload());
      }
      return rpcResponse(okPayload());
    });
    const downloadWithCookie = vi.fn();
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      downloadWithCookie,
      sleep: instantSleep,
      minCallIntervalMs: 0,
    });

    const items = Array.from({ length: 40 }, (_, i) => ({ fileId: `fid-${i}`, fileSize: 10 }));
    await expect(client.readObjectsBytes(items, 'pdir-1')).rejects.toMatchObject({
      kind: 'rate-limited',
      code: 190054,
    });
    expect(downloadCalls).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(downloadWithCookie).not.toHaveBeenCalled();
  });

  it('190054 冷却写入 chrome.storage.local，模块重载（模拟 SW 重启）后 hydrate 继续 0 fetch 拦截', async () => {
    const storeMap = new Map<string, unknown>();
    const fakeStorageLocal = {
      get: async (key: string) => ({ [key]: storeMap.get(key) }),
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) storeMap.set(k, v);
      },
    };
    vi.stubGlobal('chrome', { storage: { local: fakeStorageLocal } });

    const token = uniqueToken();
    const fetchFirst = vi.fn(async () => rpcResponse(rateLimitIsErrorPayload()));
    const client1 = new WeiyunClient(token, {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchFirst as unknown as typeof fetch,
      sleep: instantSleep,
      minCallIntervalMs: 0,
    });
    await expect(client1.callTool('weiyun.download', { items: [] })).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    expect(fetchFirst).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(storeMap.has('weiyunRateLimitCooldownByToken')).toBe(true);

    vi.resetModules();
    const mod2 = await import('./weiyunClient');
    const fetchSecond = vi.fn(async () => rpcResponse(okPayload()));
    const client2 = new mod2.WeiyunClient(token, {
      endpoint: 'http://127.0.0.1:1/mcp',
      fetchImpl: fetchSecond as unknown as typeof fetch,
      sleep: instantSleep,
      minCallIntervalMs: 0,
    });
    await expect(client2.callTool('weiyun.download', { items: [] })).rejects.toMatchObject({
      kind: 'rate-limited',
      code: 190054,
    });
    expect(fetchSecond).not.toHaveBeenCalled();
    expect(mod2.getWeiyunRateLimitCooldownRemainingMs(client2.tokenFingerprint)).toBeGreaterThan(8 * 60_000);
  });
});


interface CapturedRpcBody {
  id?: number;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

function parseRpcBody(init?: RequestInit): CapturedRpcBody {
  return JSON.parse(String(init?.body ?? '{}')) as CapturedRpcBody;
}

describe('WeiyunClient 全局串行排期限速器与 req_header', () => {
  it('默认常量：minCallIntervalMs 默认 200、DOWNLOAD_PREFETCH_BATCH_SIZE 为 20、上传并发默认 2', () => {
    expect(WEIYUN_DEFAULT_MIN_CALL_INTERVAL_MS).toBe(200);
    expect(DOWNLOAD_PREFETCH_BATCH_SIZE).toBe(20);

    const cDefault = new WeiyunClient(uniqueToken(), { endpoint: 'http://127.0.0.1:1/mcp', sleep: instantSleep });
    expect(cDefault.minCallIntervalMs).toBe(200);
    expect(cDefault.uploadChannelConcurrency).toBe(2);

    const cExplicit = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      uploadChannelConcurrency: 5,
      sleep: instantSleep,
    });
    expect(cExplicit.minCallIntervalMs).toBe(0);
    expect(cExplicit.uploadChannelConcurrency).toBe(5);

    const cClamp = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: -10,
      uploadChannelConcurrency: -3,
      sleep: instantSleep,
    });
    expect(cClamp.minCallIntervalMs).toBe(0);
    expect(cClamp.uploadChannelConcurrency).toBe(1);
  });

  it('并发 5 个 callTool 跨两个实例共享同 token 队列：逻辑时钟 nextAt 按 50ms 递增，sleep 记录 50/100/150/200 且不死循环', async () => {
    const token = uniqueToken();
    const baseNow = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const slept: number[] = [];
    const events: string[] = [];
    const fetchImpl = vi.fn(async () => {
      events.push('fetch');
      return rpcResponse(okPayload());
    });
    const sleep = async (ms: number) => {
      slept.push(ms);
      events.push(`sleep:${ms}`);
    };

    const opts = { endpoint: 'http://127.0.0.1:1/mcp', minCallIntervalMs: 50, sleep, fetchImpl: fetchImpl as unknown as typeof fetch };
    const c1 = new WeiyunClient(token, opts);
    const c2 = new WeiyunClient(token, opts);

    const results = await Promise.all([
      c1.callTool('weiyun.list', { seq: 1 }),
      c1.callTool('weiyun.list', { seq: 2 }),
      c2.callTool('weiyun.list', { seq: 3 }),
      c2.callTool('weiyun.list', { seq: 4 }),
      c1.callTool('weiyun.list', { seq: 5 }),
    ]);

    expect(results).toHaveLength(5);
    for (const r of results) expect(r).toMatchObject({ ok: true, value: 42 });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(slept).toEqual([50, 100, 150, 200]);
    // 排期登记同步完成：前 4 个 sleep 在任意 fetch 发出前已依次占位。
    expect(events.slice(0, 4)).toEqual(['sleep:50', 'sleep:100', 'sleep:150', 'sleep:200']);
  });

  it('真实 sleep 下物理 fetch 起点间隔受控平滑（performance.now 单调计时，容忍 Windows 计时器粒度）', async () => {
    const token = uniqueToken();
    const startTimes: number[] = [];
    const fetchImpl = vi.fn(async () => {
      startTimes.push(performance.now());
      return rpcResponse(okPayload());
    });
    const client = new WeiyunClient(token, {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 40,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await Promise.all([
      client.callTool('weiyun.list'),
      client.callTool('weiyun.list'),
      client.callTool('weiyun.list'),
      client.callTool('weiyun.list'),
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(startTimes).toHaveLength(4);
    for (let i = 1; i < startTimes.length; i++) {
      expect(startTimes[i] - startTimes[i - 1]).toBeGreaterThanOrEqual(20);
    }
    expect(startTimes[3] - startTimes[0]).toBeGreaterThanOrEqual(90);
  });

  it('minCallIntervalMs <= 0 时完全跳过排期 sleep', async () => {
    const slept: number[] = [];
    const fetchImpl = vi.fn(async () => rpcResponse(okPayload()));
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: async (ms) => {
        slept.push(ms);
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await Promise.all([
      client.callTool('weiyun.list'),
      client.callTool('weiyun.list'),
      client.callTool('weiyun.list'),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([]);
  });

  it('排期等待期间同 token 另一请求触发 190054：睡眠醒来后 0 fetch 立即抛 rate-limited', async () => {
    const token = uniqueToken();
    const baseNow = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(baseNow);

    let gateUsed = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
      if (!gateUsed) {
        gateUsed = true;
        await gate;
      }
    };

    let nextFetchIsRateLimit = false;
    const fetchImpl = vi.fn(async () => {
      if (nextFetchIsRateLimit) {
        nextFetchIsRateLimit = false;
        return rpcResponse(rateLimitIsErrorPayload());
      }
      return rpcResponse(okPayload());
    });
    const opts = {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 50,
      sleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    };
    const c1 = new WeiyunClient(token, opts);
    const c2 = new WeiyunClient(token, opts);

    await c1.callTool('weiyun.list');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const p2 = c1.callTool('weiyun.download');
    const p2Settled = p2.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    for (let i = 0; i < 50 && !gateUsed; i++) {
      await Promise.resolve();
    }
    expect(gateUsed).toBe(true);
    expect(slept).toEqual([50]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nextFetchIsRateLimit = true;
    await expect(c2.callTool('weiyun.upload', {})).rejects.toMatchObject({
      kind: 'rate-limited',
      code: 190054,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    releaseGate();
    const outcome = await p2Settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.err).toBeInstanceOf(BridgeRpcError);
      expect((outcome.err as BridgeRpcError).kind).toBe(ERROR_KINDS.rateLimited);
    }
    // p2 醒来后冷却检查直接拦截，未发出第 3 次 fetch。
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('req_header 默认注入 qua/version 且无空格、不改原 args、显式 req_header 不覆盖，并支持 chrome.runtime.getManifest', async () => {
    const seenArgs: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = parseRpcBody(init);
      seenArgs.push(body.params?.arguments ?? {});
      return rpcResponse(okPayload());
    });
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: instantSleep,
    });

    const originalArgs: Record<string, unknown> = { limit: 50, offset: 0 };
    await client.callTool('weiyun.list', originalArgs);
    expect('req_header' in originalArgs).toBe(false);
    expect(originalArgs).toEqual({ limit: 50, offset: 0 });

    const defaultHeader = seenArgs[0].req_header as { qua: string; version: string };
    expect(defaultHeader).toBeDefined();
    expect(typeof defaultHeader.qua).toBe('string');
    expect(typeof defaultHeader.version).toBe('string');
    expect(defaultHeader.qua).not.toMatch(/\s/);
    expect(defaultHeader.version).not.toMatch(/\s/);
    expect(defaultHeader).toEqual({
      qua: 'WINDOWS_10.0.0_BOOKMARK_SYNC_1.0.0',
      version: '1.0.0',
    });

    const customHeader = { qua: 'CUSTOM_QA', version: '9.9.9' };
    const explicitArgs: Record<string, unknown> = { limit: 10, req_header: customHeader };
    await client.callTool('weiyun.list', explicitArgs);
    expect(seenArgs[1].req_header).toEqual(customHeader);
    expect(explicitArgs.req_header).toBe(customHeader);

    vi.stubGlobal('chrome', { runtime: { getManifest: () => ({ version: '3.2.1' }) } });
    await client.callTool('weiyun.list', { limit: 10 });
    const manifestHeader = seenArgs[2].req_header as { qua: string; version: string };
    expect(manifestHeader).toEqual({
      qua: 'WINDOWS_10.0.0_BOOKMARK_SYNC_3.2.1',
      version: '3.2.1',
    });
  });
});

describe('WeiyunClient 上传分片 len=0 重预上传与轮数上限', () => {
  function uploadOkPayload(result: Record<string, unknown>) {
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  }

  it('切片返回 state=1 且本通道 nextLen=0 时直接结束通道并重新预上传，绝不编造分片长度', async () => {
    const bytes = new Uint8Array(300);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 256;

    const script: string[] = [];
    let preCount = 0;
    let sliceCount = 0;
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = parseRpcBody(init);
      const args = body.params?.arguments ?? {};
      if (!('file_data' in args)) {
        preCount += 1;
        script.push(`pre:${preCount}`);
        const preIndex = preCount - 1;
        return rpcResponse(
          uploadOkPayload({
            upload_state: 1,
            upload_key: `uk-${preCount}`,
            ex: `ex-${preCount}`,
            channel_list: [{ id: 0, offset: preIndex * 100, len: 100 }],
          }),
        );
      }
      sliceCount += 1;
      const buf = Buffer.from(String(args.file_data), 'base64');
      expect(buf.equals(Buffer.from(bytes.slice((sliceCount - 1) * 100, sliceCount * 100)))).toBe(true);
      script.push(`slice:${(sliceCount - 1) * 100}`);
      if (sliceCount >= 3) {
        return rpcResponse(uploadOkPayload({ upload_state: 2, file_id: 'fid-len0-done', channel_list: [] }));
      }
      return rpcResponse(
        uploadOkPayload({
          upload_state: 1,
          upload_key: `uk-${sliceCount}`,
          ex: `ex-${sliceCount}`,
          channel_list: [{ id: 0, offset: sliceCount * 100, len: 0 }],
        }),
      );
    });

    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      uploadChannelConcurrency: 1,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const res = await client.uploadBytes(bytes, { parentDirKey: 'pdir-1', remoteName: 'chunks.bin' });
    expect(res).toEqual({ fileId: 'fid-len0-done', filename: 'chunks.bin', fileSize: 300, renamed: false });
    expect(script).toEqual(['pre:1', 'slice:0', 'pre:2', 'slice:100', 'pre:3', 'slice:200']);
    expect(preCount).toBe(3);
    expect(sliceCount).toBe(3);
  });

  it('预上传一次性返回全 len=0 时不误抛错，继续下一轮重新预上传直至完成', async () => {
    const bytes = new Uint8Array(120).fill(7);
    let preCount = 0;
    let sliceCount = 0;
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const args = parseRpcBody(init).params?.arguments ?? {};
      if (!('file_data' in args)) {
        preCount += 1;
        return rpcResponse(
          uploadOkPayload(
            preCount === 1
              ? { upload_state: 1, upload_key: 'uk-a', ex: 'ex-a', channel_list: [{ id: 0, offset: 0, len: 0 }] }
              : { upload_state: 1, upload_key: 'uk-b', ex: 'ex-b', channel_list: [{ id: 0, offset: 0, len: 120 }] },
          ),
        );
      }
      sliceCount += 1;
      expect(Buffer.from(String(args.file_data), 'base64').equals(Buffer.from(bytes))).toBe(true);
      return rpcResponse(uploadOkPayload({ upload_state: 2, file_id: 'fid-empty-round-ok', channel_list: [] }));
    });

    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const res = await client.uploadBytes(bytes, 'pdir-1', 'empty-then-ok.bin');
    expect(res.fileId).toBe('fid-empty-round-ok');
    expect(preCount).toBe(2);
    expect(sliceCount).toBe(1);
  });

  it('连续空轮超过 5 次无进展时抛错终止，避免无限预上传', async () => {
    let preCount = 0;
    const fetchImpl = vi.fn(async () => {
      preCount += 1;
      return rpcResponse(
        uploadOkPayload({
          upload_state: 1,
          upload_key: 'uk-empty',
          ex: 'ex-empty',
          channel_list: [{ id: 0, offset: 0, len: 0 }],
        }),
      );
    });
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.uploadBytes(new Uint8Array(50), 'pdir-1', 'always-empty.bin')).rejects.toMatchObject({
      kind: ERROR_KINDS.mcpError,
      message: expect.stringContaining('没有可用分片'),
    });
    expect(preCount).toBe(6);
  });

  it(`上传轮数超过 maxRounds（${WEIYUN_UPLOAD_MAX_ROUNDS}）仍未完成时抛「上传轮数超限仍未完成」`, async () => {
    expect(WEIYUN_UPLOAD_MAX_ROUNDS).toBe(50);
    const bytes = new Uint8Array(WEIYUN_UPLOAD_MAX_ROUNDS * 10).fill(3);
    let preCount = 0;
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const args = parseRpcBody(init).params?.arguments ?? {};
      if (!('file_data' in args)) {
        preCount += 1;
        return rpcResponse(
          uploadOkPayload({
            upload_state: 1,
            upload_key: `uk-r-${preCount}`,
            ex: `ex-r-${preCount}`,
            channel_list: [{ id: 0, offset: (preCount - 1) * 10, len: 10 }],
          }),
        );
      }
      return rpcResponse(uploadOkPayload({ upload_state: 3, channel_list: [] }));
    });
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.uploadBytes(bytes, 'pdir-1', 'never-done.bin')).rejects.toMatchObject({
      kind: ERROR_KINDS.mcpError,
      message: '上传轮数超限仍未完成',
    });
    expect(preCount).toBe(WEIYUN_UPLOAD_MAX_ROUNDS);
  });
});

describe('WeiyunClient 下载预取批量 20 与调用统计观测', () => {
  it('prefetchDownloadLinks 将 130 项切为 20×6+10 共 7 批，链接缓存后不再重复请求', async () => {
    const batchSizes: number[] = [];
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const args = parseRpcBody(init).params?.arguments ?? {};
      const items = Array.isArray(args.items) ? (args.items as Array<{ file_id: string }>) : [];
      batchSizes.push(items.length);
      return rpcResponse({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              items: items.map((it) => ({
                file_id: it.file_id,
                https_download_url: `https://cdn.example.com/${it.file_id}`,
                cookie: `ck-${it.file_id}`,
              })),
            }),
          },
        ],
      });
    });
    const client = new WeiyunClient(uniqueToken(), {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const files = Array.from({ length: 130 }, (_, i) => `fid-prefetch-${i}`);
    await client.prefetchDownloadLinks(files, 'pdir-1');
    expect(batchSizes).toEqual([20, 20, 20, 20, 20, 20, 10]);
    expect(fetchImpl).toHaveBeenCalledTimes(7);

    await client.prefetchDownloadLinks(files, 'pdir-1');
    expect(fetchImpl).toHaveBeenCalledTimes(7);
  });

  it('getWeiyunCallStats 统计物理 fetch、最终错误、190054、本地熔断拦截与脱敏 lastFailure', async () => {
    resetWeiyunCallStatsForTests();
    const token = uniqueToken();
    let mode: 'ok' | 'rate-limit' | 'retry-exhaust' = 'ok';
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const tool = parseRpcBody(init).params?.name ?? '';
      if (mode === 'rate-limit') return rpcResponse(rateLimitIsErrorPayload());
      if (mode === 'retry-exhaust') {
        return rpcResponse({
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: { code: 50000, msg: `busy token=${token} ` + 'x'.repeat(400) } }),
            },
          ],
        });
      }
      return rpcResponse({
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tool }) }],
      });
    });
    const client = new WeiyunClient(token, {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await client.callTool('weiyun.list', { limit: 50 });
    let s = getWeiyunCallStats();
    expect(s.startedAt).toBeGreaterThan(0);
    expect(s.callsByTool['weiyun.list']).toBe(1);
    expect(s.errorsByTool['weiyun.list'] ?? 0).toBe(0);
    expect(s.cooldownBlockedCalls).toBe(0);
    expect(s.lastFailure).toBeNull();

    mode = 'rate-limit';
    await expect(client.callTool('weiyun.download', { items: [] })).rejects.toMatchObject({
      kind: 'rate-limited',
      code: 190054,
    });
    s = getWeiyunCallStats();
    expect(s.callsByTool['weiyun.download']).toBe(1);
    expect(s.errorsByTool['weiyun.download']).toBe(1);
    expect(s.rateLimitByTool['weiyun.download']).toBe(1);
    expect(s.lastFailure?.tool).toBe('weiyun.download');
    expect(s.lastFailure?.code).toBe(190054);
    expect(s.lastFailure?.kind).toBe('rate-limited');

    // 同 token 冷却期内再调 weiyun.list：本地直接拦截，不增加物理 fetch 计数。
    await expect(client.callTool('weiyun.list', { limit: 50 })).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    s = getWeiyunCallStats();
    expect(s.callsByTool['weiyun.list']).toBe(1);
    expect(s.errorsByTool['weiyun.list']).toBe(1);
    expect(s.cooldownBlockedCalls).toBe(1);

    // 换 token 测试 50000 重试耗尽：4 次物理 fetch 只计 1 次最终 error，lastFailure 脱敏且 <=200 字。
    resetWeiyunCallStatsForTests();
    const token2 = uniqueToken();
    mode = 'retry-exhaust';
    const client2 = new WeiyunClient(token2, {
      endpoint: 'http://127.0.0.1:1/mcp',
      minCallIntervalMs: 0,
      sleep: instantSleep,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client2.callTool('weiyun.upload', {})).rejects.toMatchObject({ kind: ERROR_KINDS.mcpError });
    s = getWeiyunCallStats();
    expect(s.callsByTool['weiyun.upload']).toBe(4);
    expect(s.errorsByTool['weiyun.upload']).toBe(1);
    expect(s.rateLimitByTool['weiyun.upload'] ?? 0).toBe(0);
    expect(s.lastFailure?.tool).toBe('weiyun.upload');
    expect(s.lastFailure?.code).toBe(50000);
    expect(s.lastFailure?.message.length ?? 999).toBeLessThanOrEqual(200);
    expect(s.lastFailure?.message).not.toContain(token2);

    // 快照隔离：修改返回值不影响内部统计。
    s.callsByTool['weiyun.upload'] = 9999;
    expect(getWeiyunCallStats().callsByTool['weiyun.upload']).toBe(4);
  });
});

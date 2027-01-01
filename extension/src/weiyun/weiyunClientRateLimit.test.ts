import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeRpcError, ERROR_KINDS, formatBridgeError } from '../runtime/errors';
import {
  WeiyunClient,
  WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS,
  getWeiyunRateLimitCooldownRemainingMs,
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
      '腾讯微云请求频率超限（190054），已临时暂停自动同步冷却；请几分钟后手动重试，或考虑增大同步间隔。',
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
      if (items.length <= 50) return rpcResponse(rateLimitIsErrorPayload());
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

  it('readObjectsBytes 的下载 worker 遇 190054 设为 fatal 并停止所有 worker，不吞成单条下载失败', async () => {
    let downloadCalls = 0;
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        params?: { name?: string; arguments?: { items?: unknown[] } };
      };
      if (body.params?.name === 'weiyun.download') {
        downloadCalls += 1;
        const items = body.params?.arguments?.items ?? [];
        if (items.length > 1) {
          return rpcResponse({ content: [{ type: 'text', text: JSON.stringify({ items: [] }) }] });
        }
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
    });

    const items = Array.from({ length: 40 }, (_, i) => ({ fileId: `fid-${i}`, fileSize: 10 }));
    await expect(client.readObjectsBytes(items, 'pdir-1')).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    // 并发宽度最多 3 个 worker：1 次 prefetch + 至多 3 个已在飞的单文件取链请求，其余 36+ 项全部被熔断拦截。
    expect(downloadCalls).toBeGreaterThanOrEqual(2);
    expect(downloadCalls).toBeLessThanOrEqual(4);
    expect(fetchImpl).toHaveBeenCalledTimes(downloadCalls);
    expect(downloadWithCookie).not.toHaveBeenCalled();
  });
});

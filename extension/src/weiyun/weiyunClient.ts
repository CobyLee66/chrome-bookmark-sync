import { sha256Hex } from '@bookmark-sync/shared/canonical';
import {
  calcUploadParamsFromBytes,
  WEIYUN_BLOCK_SIZE,
} from '@bookmark-sync/shared/weiyunProtocol';
import { BridgeRpcError, cleanErrorMessage, ERROR_KINDS } from '../runtime/errors';
import { toBase64 } from './encodeHelpers';

export { WEIYUN_BLOCK_SIZE };

export const DEFAULT_WEIYUN_ENDPOINT = 'https://www.weiyun.com/api/v3/mcpserver';
export const DOWNLOAD_LINK_TTL_MS = 240_000;
export const DOWNLOAD_PREFETCH_BATCH_SIZE = 20;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS = 10 * 60_000;
export const WEIYUN_LIST_CACHE_TTL_MS = 5_000;
export const WEIYUN_DEFAULT_MIN_CALL_INTERVAL_MS = 200;
export const WEIYUN_UPLOAD_MAX_ROUNDS = 50;
// Real Weiyun server rejects limit outside [1, 50] instead of clamping ("limit must be between 1 and 50").
export const WEIYUN_LIST_PAGE_LIMIT = 50;

export interface WeiyunCallStats {
  startedAt: number;
  callsByTool: Record<string, number>;
  errorsByTool: Record<string, number>;
  rateLimitByTool: Record<string, number>;
  cooldownBlockedCalls: number;
  cooldownUntil: number;
  lastFailure: {
    tool: string;
    kind: string;
    code: number | null;
    at: number;
    message: string;
  } | null;
}

function createEmptyCallStats(): WeiyunCallStats {
  return {
    startedAt: Date.now(),
    callsByTool: {},
    errorsByTool: {},
    rateLimitByTool: {},
    cooldownBlockedCalls: 0,
    cooldownUntil: 0,
    lastFailure: null,
  };
}

let callStatsState = createEmptyCallStats();

export function getWeiyunCallStats(): WeiyunCallStats {
  const now = Date.now();
  let cooldownUntil = 0;
  for (const until of rateLimitCooldownUntil.values()) {
    if (until > now && until > cooldownUntil) cooldownUntil = until;
  }
  return {
    startedAt: callStatsState.startedAt,
    callsByTool: { ...callStatsState.callsByTool },
    errorsByTool: { ...callStatsState.errorsByTool },
    rateLimitByTool: { ...callStatsState.rateLimitByTool },
    cooldownBlockedCalls: callStatsState.cooldownBlockedCalls,
    cooldownUntil,
    lastFailure: callStatsState.lastFailure ? { ...callStatsState.lastFailure } : null,
  };
}

export function resetWeiyunCallStatsForTests(): void {
  callStatsState = createEmptyCallStats();
}

function resolveExtensionVersion(): string {
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime &&
      typeof chrome.runtime.getManifest === 'function'
    ) {
      const version = chrome.runtime.getManifest()?.version;
      if (typeof version === 'string' && version.trim()) return version.trim();
    }
  } catch {
    // Fall back below when chrome.runtime.getManifest is unavailable.
  }
  return '1.0.0';
}

function buildDefaultReqHeader(): { qua: string; version: string } {
  const version = resolveExtensionVersion();
  return { qua: `WINDOWS_10.0.0_BOOKMARK_SYNC_${version}`, version };
}

const RETRYABLE_BUSINESS_CODES = new Set([117406, 50000]);
const rateLimitCooldownUntil = new Map<string, number>();
const WEIYUN_COOLDOWN_STORAGE_KEY = 'weiyunRateLimitCooldownByToken';
let cooldownHydrated = false;
let cooldownHydratePromise: Promise<void> | null = null;

function getChromeStorageLocal(): {
  get: (keys: string) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
} | null {
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.storage &&
      chrome.storage.local &&
      typeof chrome.storage.local.get === 'function' &&
      typeof chrome.storage.local.set === 'function'
    ) {
      return chrome.storage.local;
    }
  } catch {
    // Non-extension runtime or storage unavailable.
  }
  return null;
}

function persistRateLimitCooldowns(): void {
  const area = getChromeStorageLocal();
  if (!area) return;
  const now = Date.now();
  const obj: Record<string, number> = {};
  for (const [fp, until] of rateLimitCooldownUntil.entries()) {
    if (until > now) obj[fp] = until;
  }
  try {
    void Promise.resolve(area.set({ [WEIYUN_COOLDOWN_STORAGE_KEY]: obj })).catch(() => undefined);
  } catch {
    // Storage persistence is best-effort.
  }
}

async function hydrateRateLimitCooldowns(): Promise<void> {
  if (cooldownHydrated) return;
  if (!cooldownHydratePromise) {
    cooldownHydratePromise = (async () => {
      const area = getChromeStorageLocal();
      if (area) {
        try {
          const res = await area.get(WEIYUN_COOLDOWN_STORAGE_KEY);
          const stored = res?.[WEIYUN_COOLDOWN_STORAGE_KEY];
          if (stored && typeof stored === 'object') {
            const now = Date.now();
            for (const [fp, rawUntil] of Object.entries(stored as Record<string, unknown>)) {
              const until = Number(rawUntil);
              if (Number.isFinite(until) && until > now && (rateLimitCooldownUntil.get(fp) ?? 0) < until) {
                rateLimitCooldownUntil.set(fp, until);
              }
            }
          }
        } catch {
          // Ignore storage read failures; fall back to in-memory cooldowns.
        }
      }
      cooldownHydrated = true;
    })();
  }
  await cooldownHydratePromise;
}

const sharedCallScheduleByToken = new Map<string, { nextAt: number }>();
const sharedDirCaches = new Map<string, Map<string, DirInfo>>();
const sharedRootPdirKeys = new Map<string, string>();
const sharedListDirCaches = new Map<
  string,
  Map<string, { at: number; data: WeiyunListResult }>
>();
const sharedInflightLists = new Map<string, Map<string, Promise<WeiyunListResult>>>();

export function getWeiyunRateLimitCooldownRemainingMs(tokenFingerprint: string): number {
  const until = rateLimitCooldownUntil.get(tokenFingerprint) ?? 0;
  const remaining = until - Date.now();
  return remaining > 0 ? remaining : 0;
}
const SECRET_KV_RE =
  /((?:mcp_token|token|cookie|authorization)["']?\s*[:=]\s*["']?)((?:[Bb]earer\s+)?[^\s,;"'}\]&]+)/gi;

let nextDnrRuleId = 500_000;
const activeDnrRuleIds = new Set<number>();

class RetryableTransportError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'RetryableTransportError';
  }
}

export interface DirInfo {
  key: string;
  parentKey: string;
  path: string;
}

export type WeiyunDirInfo = DirInfo;

export interface DirInfoLike {
  key?: string;
  dirKey?: string;
  parentKey?: string;
  parent_key?: string;
  path?: string;
}

export interface WeiyunDirEntry {
  dirName: string;
  dirKey: string;
}

export interface WeiyunFileEntryRaw {
  fileId: string;
  filename: string;
  fileSize: number;
  fileMtime: number;
  fileCtime: number;
}

export interface WeiyunListResult {
  pdirKey: string;
  dirs: WeiyunDirEntry[];
  files: WeiyunFileEntryRaw[];
}

export interface UploadBytesOptions {
  parentDirKey: string;
  parentKey?: string;
  remoteName: string;
}

export interface WeiyunUploadResult {
  fileId: string;
  filename: string;
  fileSize: number;
  renamed: boolean;
}

export interface WeiyunDownloadFileInput {
  fileId: string;
  fileName?: string;
  filename?: string;
  fileSize?: number;
  pdirKey?: string;
}

export type DownloadLinkTestFile = WeiyunDownloadFileInput;

export interface ReadObjectsBytesItem {
  fileId: string;
  filename?: string;
  text: string | null;
  error?: string;
}

export type DownloadWithCookieFn = (
  url: string,
  cookie: string,
  signal?: AbortSignal,
) => Promise<Response>;

export interface WeiyunClientOptions {
  endpoint?: string;
  timeoutMs?: number;
  uploadChannelConcurrency?: number;
  minCallIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  downloadWithCookie?: DownloadWithCookieFn;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLoopbackHttpHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function isAllowedWeiyunUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && Boolean(u.hostname)) return true;
    if (u.protocol === 'http:' && isLoopbackHttpHost(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function isCredentialOrQuotaError(err: unknown): boolean {
  const kind =
    err && typeof err === 'object' ? (err as { kind?: unknown }).kind : undefined;
  return kind === ERROR_KINDS.credentialExpired || kind === ERROR_KINDS.quotaExhausted;
}

export function isFatalWeiyunApiError(err: unknown): boolean {
  if (isCredentialOrQuotaError(err)) return true;
  const kind =
    err && typeof err === 'object' ? (err as { kind?: unknown }).kind : undefined;
  return kind === ERROR_KINDS.rateLimited;
}

function toInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function allocateDnrRuleId(): number {
  for (let i = 0; i < 1_000_000; i++) {
    const id = nextDnrRuleId;
    nextDnrRuleId = nextDnrRuleId >= 899_999_999 ? 500_000 : nextDnrRuleId + 1;
    if (!activeDnrRuleIds.has(id)) {
      activeDnrRuleIds.add(id);
      return id;
    }
  }
  throw new BridgeRpcError('无法分配下载请求规则编号', 'mcp-error');
}

export function normalizeDirInfo(input?: DirInfoLike | null): DirInfo | null {
  if (!input || typeof input !== 'object') return null;
  const key = String(input.key ?? input.dirKey ?? '');
  if (!key) return null;
  const parentKey = String(input.parentKey ?? input.parent_key ?? '');
  const path = input.path !== undefined ? String(input.path) : 'd';
  return { key, parentKey, path };
}

function cloneWeiyunListResult(data: WeiyunListResult): WeiyunListResult {
  return {
    pdirKey: data.pdirKey,
    dirs: data.dirs.map((d) => ({ ...d })),
    files: data.files.map((f) => ({ ...f })),
  };
}

export class WeiyunClient {
  readonly token: string;
  readonly endpoint: string;
  readonly tokenFingerprint: string;
  readonly timeoutMs: number;
  readonly uploadChannelConcurrency: number;
  readonly minCallIntervalMs: number;

  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly downloadWithCookieFn: DownloadWithCookieFn;
  private readonly fetchImpl: typeof fetch;
  private readonly externalSignal?: AbortSignal;

  private requestId = 0;
  private readonly dirCache: Map<string, DirInfo>;
  private readonly listDirCache: Map<string, { at: number; data: WeiyunListResult }>;
  private readonly inflightLists: Map<string, Promise<WeiyunListResult>>;
  private dirCreateChain: Promise<unknown> = Promise.resolve();
  private readonly downloadLinks = new Map<string, { url: string; cookie: string; time: number }>();

  constructor(
    token: string,
    endpointOrOptions?: string | WeiyunClientOptions | null,
    maybeOptions?: WeiyunClientOptions,
  ) {
    if (typeof token !== 'string') {
      throw new BridgeRpcError('微云 Token 为空或格式不正确', ERROR_KINDS.credentialExpired);
    }
    const cleanToken = token.trim();
    if (!cleanToken || /\s/.test(cleanToken)) {
      throw new BridgeRpcError('微云 Token 为空或格式不正确', ERROR_KINDS.credentialExpired);
    }

    let opts: WeiyunClientOptions;
    if (endpointOrOptions && typeof endpointOrOptions === 'object') {
      opts = { ...endpointOrOptions };
    } else {
      opts = { ...(maybeOptions ?? {}) };
      if (typeof endpointOrOptions === 'string') opts.endpoint = endpointOrOptions;
    }

    const url =
      opts.endpoint !== undefined && opts.endpoint !== null && opts.endpoint !== ''
        ? String(opts.endpoint)
        : DEFAULT_WEIYUN_ENDPOINT;
    if (!isAllowedWeiyunUrl(url)) {
      throw new BridgeRpcError('微云端点必须使用 HTTPS（本机回环地址除外）', ERROR_KINDS.badRequest);
    }

    this.token = cleanToken;
    this.endpoint = url;
    this.tokenFingerprint = sha256Hex(cleanToken);
    this.timeoutMs = Math.max(1, Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
    this.uploadChannelConcurrency = Math.max(
      1,
      Math.trunc(Number(opts.uploadChannelConcurrency ?? 2) || 2),
    );
    const rawInterval = opts.minCallIntervalMs ?? WEIYUN_DEFAULT_MIN_CALL_INTERVAL_MS;
    const numericInterval = Number(rawInterval);
    this.minCallIntervalMs = Number.isFinite(numericInterval)
      ? Math.max(0, numericInterval)
      : WEIYUN_DEFAULT_MIN_CALL_INTERVAL_MS;
    this.sleepFn = opts.sleep ?? defaultSleep;
    this.downloadWithCookieFn = opts.downloadWithCookie ?? this.fetchWithCookieViaDnr.bind(this);
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.externalSignal = opts.signal;

    let dirCache = sharedDirCaches.get(this.tokenFingerprint);
    if (!dirCache) {
      dirCache = new Map<string, DirInfo>();
      sharedDirCaches.set(this.tokenFingerprint, dirCache);
    }
    this.dirCache = dirCache;

    let listDirCache = sharedListDirCaches.get(this.tokenFingerprint);
    if (!listDirCache) {
      listDirCache = new Map<string, { at: number; data: WeiyunListResult }>();
      sharedListDirCaches.set(this.tokenFingerprint, listDirCache);
    }
    this.listDirCache = listDirCache;

    let inflightLists = sharedInflightLists.get(this.tokenFingerprint);
    if (!inflightLists) {
      inflightLists = new Map<string, Promise<WeiyunListResult>>();
      sharedInflightLists.set(this.tokenFingerprint, inflightLists);
    }
    this.inflightLists = inflightLists;
  }

  get token_fingerprint(): string {
    return this.tokenFingerprint;
  }

  get url(): string {
    return this.endpoint;
  }

  private redact(text: unknown): string {
    let raw = text === undefined || text === null ? '' : String(text);
    raw = raw.replace(SECRET_KV_RE, (_m, prefix: string) => `${prefix}[已脱敏]`);
    raw = raw.replace(/mcp_token=[^\s,;]+/gi, 'mcp_token=[已脱敏]');
    if (this.token) raw = raw.split(this.token).join('[已脱敏]');
    return cleanErrorMessage(raw.slice(0, 500), '');
  }

  private checkCancelled(): void {
    if (this.externalSignal?.aborted) {
      throw new BridgeRpcError('任务已取消', 'cancelled');
    }
  }

  private async sleep(ms: number): Promise<void> {
    this.checkCancelled();
    await this.sleepFn(ms);
    this.checkCancelled();
  }

  private async sleepBackoff(attempt: number): Promise<void> {
    const delay = Math.min(8000, 2 ** attempt * 500) + Math.random() * 200;
    await this.sleep(delay);
  }

  private makeTimeoutSignal(timeoutMs: number): { signal: AbortSignal; cancel: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let onExternalAbort: (() => void) | undefined;
    if (this.externalSignal) {
      if (this.externalSignal.aborted) controller.abort();
      else {
        onExternalAbort = () => controller.abort();
        this.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    return {
      signal: controller.signal,
      cancel: () => {
        clearTimeout(timer);
        if (onExternalAbort && this.externalSignal) {
          this.externalSignal.removeEventListener('abort', onExternalAbort);
        }
      },
    };
  }

  private static extractErrorCode(value: unknown): number | null {
    if (value === null || value === undefined || typeof value === 'boolean') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      const rawCode = obj.code;
      if (rawCode !== undefined && rawCode !== null && typeof rawCode !== 'boolean') {
        if (typeof rawCode === 'number' && Number.isFinite(rawCode)) return Math.trunc(rawCode);
        const s = String(rawCode).trim();
        if (/^-?\d+$/.test(s)) return parseInt(s, 10);
      }
      return WeiyunClient.extractErrorCode(obj.msg ?? obj.message);
    }
    if (typeof value === 'string') {
      const m = /\bcode\s*[:=]\s*(\d{5,})/i.exec(value);
      if (m) return parseInt(m[1], 10);
      const m2 = /\((\d{5,6})\)/.exec(value);
      if (m2) return parseInt(m2[1], 10);
    }
    return null;
  }

  private serverMessage(error: unknown): string {
    let raw = '';
    if (error && typeof error === 'object') {
      const obj = error as Record<string, unknown>;
      const candidate = obj.msg ?? obj.message ?? obj.code ?? '';
      raw = candidate === null || candidate === undefined ? '' : String(candidate);
    } else {
      raw = error === null || error === undefined ? '' : String(error);
    }
    return this.redact(raw);
  }

  private handleBusinessError(
    code: number | null,
    message: string,
    attempt: number,
  ): 'retry' {
    if (code === 190054) {
      rateLimitCooldownUntil.set(
        this.tokenFingerprint,
        Date.now() + WEIYUN_RATE_LIMIT_CLIENT_COOLDOWN_MS,
      );
      persistRateLimitCooldowns();
      throw new BridgeRpcError(
        '微云请求频率超限（190054），已进入本地冷却（剩余约 10 分钟），冷却期内不会发送微云请求以免延长限流',
        ERROR_KINDS.rateLimited,
        190054,
      );
    }
    if (code === 117401) {
      throw new BridgeRpcError(
        '微云今日调用额度已用完，任务已停止；请额度恢复后再试',
        ERROR_KINDS.quotaExhausted,
        code,
      );
    }
    if (code === 117402 || code === 117407) {
      throw new BridgeRpcError(
        '微云授权已失效或被禁用，请重新连接微云',
        ERROR_KINDS.credentialExpired,
        code,
      );
    }
    if (code !== null && RETRYABLE_BUSINESS_CODES.has(code) && attempt < 3) {
      return 'retry';
    }
    const head = code !== null ? `微云操作失败（代码=${code}）` : '微云操作失败';
    throw new BridgeRpcError(
      this.redact(message ? `${head}：${message}` : head),
      ERROR_KINDS.mcpError,
      code,
    );
  }

  private async decodeRpcResponse(response: Response): Promise<Record<string, unknown>> {
    if (!response.ok) {
      let code: number | null = response.status;
      throw new RetryableTransportError(`HTTP ${response.status}`, code);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.toLowerCase().includes('text/event-stream')) {
      const bodyText = await response.text();
      for (const line of bodyText.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let event: unknown;
        try {
          event = JSON.parse(raw);
        } catch {
          continue;
        }
        if (event && typeof event === 'object' && ('result' in event || 'error' in event)) {
          return event as Record<string, unknown>;
        }
      }
      throw new RetryableTransportError('微云服务返回了不完整的事件流');
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (err) {
      throw new RetryableTransportError(err instanceof Error ? err.message : String(err));
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new RetryableTransportError('微云响应不是 JSON 对象');
    }
    return payload as Record<string, unknown>;
  }

  private throwIfRateLimitCoolingDown(): void {
    const remainingMs = getWeiyunRateLimitCooldownRemainingMs(this.tokenFingerprint);
    if (remainingMs > 0) {
      callStatsState.cooldownBlockedCalls += 1;
      const remainMin = Math.max(1, Math.ceil(remainingMs / 60_000));
      throw new BridgeRpcError(
        `微云请求频率超限（190054），本地冷却中（剩余约 ${remainMin} 分钟），本次未发起网络请求以免延长限流`,
        ERROR_KINDS.rateLimited,
        190054,
      );
    }
  }

  private async waitForCallSlot(): Promise<void> {
    if (this.minCallIntervalMs <= 0) return;
    this.throwIfRateLimitCoolingDown();
    this.checkCancelled();
    let state = sharedCallScheduleByToken.get(this.tokenFingerprint);
    if (!state) {
      state = { nextAt: 0 };
      sharedCallScheduleByToken.set(this.tokenFingerprint, state);
    }
    const now = Date.now();
    const startAt = Math.max(now, state.nextAt);
    state.nextAt = startAt + this.minCallIntervalMs;
    const delay = startAt - now;
    if (delay > 0) {
      this.throwIfRateLimitCoolingDown();
      this.checkCancelled();
      await this.sleep(delay);
      this.throwIfRateLimitCoolingDown();
      this.checkCancelled();
    }
  }

  async callTool(
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    try {
      return await this.callToolInternal(tool, args);
    } catch (err) {
      const kind = err instanceof BridgeRpcError ? err.kind : 'unknown';
      const rawMessage = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof BridgeRpcError
          ? (err.code ?? null)
          : WeiyunClient.extractErrorCode(rawMessage);
      callStatsState.errorsByTool[tool] = (callStatsState.errorsByTool[tool] ?? 0) + 1;
      if (kind === ERROR_KINDS.rateLimited || code === 190054) {
        callStatsState.rateLimitByTool[tool] = (callStatsState.rateLimitByTool[tool] ?? 0) + 1;
      }
      callStatsState.lastFailure = {
        tool,
        kind,
        code,
        at: Date.now(),
        message: this.redact(rawMessage).slice(0, 200),
      };
      throw err;
    }
  }

  private async callToolInternal(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let lastHttpStatus: number | null = null;
    let lastErrText = '';
    const payloadArgs: Record<string, unknown> = {
      ...args,
      req_header: args.req_header ?? buildDefaultReqHeader(),
    };
    await hydrateRateLimitCooldowns();
    this.throwIfRateLimitCoolingDown();

    for (let attempt = 0; attempt < 4; attempt++) {
      this.throwIfRateLimitCoolingDown();
      this.checkCancelled();
      await this.waitForCallSlot();
      const reqId = ++this.requestId;
      const { signal, cancel } = this.makeTimeoutSignal(this.timeoutMs);
      try {
        callStatsState.callsByTool[tool] = (callStatsState.callsByTool[tool] ?? 0) + 1;
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            WyHeader: 'mcp_token=' + this.token,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: reqId,
            method: 'tools/call',
            params: { name: tool, arguments: payloadArgs },
          }),
          credentials: 'omit',
          signal,
        });

        const payload = await this.decodeRpcResponse(response);

        if (payload.error !== undefined && payload.error !== null) {
          const errObj = payload.error;
          let code: number | null = null;
          if (errObj && typeof errObj === 'object') {
            const rawCode = (errObj as Record<string, unknown>).code;
            if (rawCode !== undefined && rawCode !== null && rawCode !== '') {
              code = WeiyunClient.extractErrorCode(rawCode);
            }
          }
          const msg = this.serverMessage(errObj);
          const head = `微云服务调用失败（JSON-RPC=${code !== null ? code : '未知'}）`;
          throw new BridgeRpcError(
            this.redact(msg ? `${head}：${msg}` : head),
            ERROR_KINDS.mcpError,
            code,
          );
        }

        const rawResult = payload.result;
        if (rawResult !== undefined && rawResult !== null && typeof rawResult !== 'object') {
          throw new RetryableTransportError('微云 result 字段格式异常');
        }
        const result = (rawResult && typeof rawResult === 'object' ? rawResult : {}) as Record<
          string,
          unknown
        >;
        const content = Array.isArray(result.content) ? result.content : [];
        const texts: string[] = content
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .filter((item) => item.type === 'text')
          .map((item) => (typeof item.text === 'string' ? item.text : item.text ? String(item.text) : ''));

        if (result.isError) {
          let errObj: unknown = null;
          for (const text of texts) {
            try {
              const parsed: unknown = text ? JSON.parse(text) : {};
              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed) &&
                (parsed as Record<string, unknown>).error
              ) {
                errObj = (parsed as Record<string, unknown>).error;
                break;
              }
            } catch {
              // keep searching other text items like the reference implementation
            }
          }
          let code: number | null;
          let message: string;
          if (errObj !== null && errObj !== undefined) {
            code = WeiyunClient.extractErrorCode(errObj);
            message = this.serverMessage(errObj);
          } else {
            const joined = texts.join('\n');
            code = WeiyunClient.extractErrorCode(joined);
            message = this.serverMessage(joined);
          }
          if (this.handleBusinessError(code, message, attempt) === 'retry') {
            await this.sleepBackoff(attempt);
            continue;
          }
        }

        let shouldRetryOuter = false;
        for (const text of texts) {
          let parsed: unknown;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch (err) {
            throw new RetryableTransportError(err instanceof Error ? err.message : String(err));
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            continue;
          }
          const rec = parsed as Record<string, unknown>;
          if (rec.error) {
            const code = WeiyunClient.extractErrorCode(rec.error);
            const message = this.serverMessage(rec.error);
            if (this.handleBusinessError(code, message, attempt) === 'retry') {
              shouldRetryOuter = true;
              break;
            }
          }
          return rec;
        }
        if (shouldRetryOuter) {
          await this.sleepBackoff(attempt);
          continue;
        }
        return result;
      } catch (err) {
        if (err instanceof BridgeRpcError) throw err;
        this.checkCancelled();
        if (err instanceof RetryableTransportError && err.httpStatus !== undefined) {
          lastHttpStatus = err.httpStatus;
        }
        lastErrText = err instanceof Error ? err.message : String(err);
        if (attempt < 3) {
          await this.sleepBackoff(attempt);
          continue;
        }
        const code = lastHttpStatus ?? WeiyunClient.extractErrorCode(lastErrText);
        const detail = this.redact(lastErrText);
        throw new BridgeRpcError(
          detail ? `连接微云失败，请检查网络后重试：${detail}` : '连接微云失败，请检查网络后重试',
          ERROR_KINDS.mcpError,
          code,
        );
      } finally {
        cancel();
      }
    }
    throw new BridgeRpcError('微云操作未完成', ERROR_KINDS.mcpError);
  }

  call(tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.callTool(tool, args);
  }

  async rootPdirKey(): Promise<string> {
    return this.getRootPdirKey();
  }

  async getRootPdirKey(): Promise<string> {
    const cached = sharedRootPdirKeys.get(this.tokenFingerprint);
    if (cached) return cached;
    const { pdirKey } = await this.listDirPages(null, 0);
    if (!pdirKey) {
      throw new BridgeRpcError('微云根目录标识为空', ERROR_KINDS.mcpError);
    }
    sharedRootPdirKeys.set(this.tokenFingerprint, pdirKey);
    return pdirKey;
  }

  async testConnection(): Promise<{
    ok: true;
    rootPdirKey: string;
    tokenFingerprint: string;
  }> {
    const rootPdirKey = await this.getRootPdirKey();
    return { ok: true, rootPdirKey, tokenFingerprint: this.tokenFingerprint };
  }

  private async listDirPages(
    directory: DirInfoLike | null | undefined,
    getType: number,
  ): Promise<WeiyunListResult> {
    const dir = normalizeDirInfo(directory);
    let offset = 0;
    let pdirKey = '';
    const rawDirs: Array<Record<string, unknown>> = [];
    const rawFiles: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();

    while (true) {
      this.checkCancelled();
      const args: Record<string, unknown> = { limit: WEIYUN_LIST_PAGE_LIMIT, offset, get_type: getType };
      if (dir && dir.path !== '') {
        args.dir_key = dir.key;
        if (dir.parentKey) args.pdir_key = dir.parentKey;
      }
      const result = await this.callTool('weiyun.list', args);
      pdirKey = String(result.pdir_key || pdirKey || '');
      const pageDirs = Array.isArray(result.dir_list) ? result.dir_list : [];
      const pageFiles = Array.isArray(result.file_list) ? result.file_list : [];

      for (const rawItem of [...pageDirs, ...pageFiles]) {
        const item =
          rawItem && typeof rawItem === 'object' ? (rawItem as Record<string, unknown>) : {};
        const identity = item.dir_key || item.file_id;
        if (identity) {
          const idStr = String(identity);
          if (seen.has(idStr)) {
            throw new BridgeRpcError('云端分页出现重复项目，已中止本轮同步', ERROR_KINDS.mcpError);
          }
          seen.add(idStr);
        }
      }

      for (const d of pageDirs) {
        if (d && typeof d === 'object') rawDirs.push(d as Record<string, unknown>);
      }
      for (const f of pageFiles) {
        if (f && typeof f === 'object') rawFiles.push(f as Record<string, unknown>);
      }

      const count = pageDirs.length + pageFiles.length;
      offset += count;
      if (result.finish_flag) {
        if (!pdirKey) {
          throw new BridgeRpcError('云端列表缺少父目录标识，已中止本轮同步', ERROR_KINDS.mcpError);
        }
        return {
          pdirKey,
          dirs: rawDirs.map((d) => ({
            dirName: String(d.dir_name ?? ''),
            dirKey: String(d.dir_key ?? ''),
          })),
          files:
            getType === 1
              ? []
              : rawFiles.map((f) => ({
                  fileId: String(f.file_id ?? ''),
                  filename: String(f.filename ?? ''),
                  fileSize: toInt(f.file_size, 0),
                  fileMtime: toInt(f.file_mtime, 0),
                  fileCtime: toInt(f.file_ctime, 0),
                })),
        };
      }
      if (count === 0) {
        throw new BridgeRpcError('云端分页没有进展，已中止本轮同步', ERROR_KINDS.mcpError);
      }
    }
  }

  listDir(
    directory?: DirInfoLike | null,
    options?: { bypassCache?: boolean },
  ): Promise<WeiyunListResult> {
    const dir = normalizeDirInfo(directory ?? null);
    const cacheKey = !dir || dir.path === '' ? '__root__' : dir.key;

    const inflight = this.inflightLists.get(cacheKey);
    if (inflight) return inflight.then((result) => cloneWeiyunListResult(result));

    if (!options?.bypassCache) {
      const cached = this.listDirCache.get(cacheKey);
      if (cached && Date.now() - cached.at < WEIYUN_LIST_CACHE_TTL_MS) {
        return Promise.resolve(cloneWeiyunListResult(cached.data));
      }
    }

    const run = this.listDirPages(dir ?? null, 0)
      .then((result) => {
        this.listDirCache.set(cacheKey, { at: Date.now(), data: result });
        return result;
      })
      .finally(() => {
        if (this.inflightLists.get(cacheKey) === run) {
          this.inflightLists.delete(cacheKey);
        }
      });
    this.inflightLists.set(cacheKey, run);
    return run.then((result) => cloneWeiyunListResult(result));
  }

  private findListCacheKeyByPdirKey(parentDirKey: string): string | null {
    if (!parentDirKey) return null;
    const direct = this.listDirCache.get(parentDirKey);
    if (direct) return parentDirKey;
    for (const [key, entry] of this.listDirCache.entries()) {
      if (entry.data.pdirKey === parentDirKey) return key;
    }
    return null;
  }

  private invalidateListDirCacheForPdirKey(parentDirKey: string): void {
    const key = this.findListCacheKeyByPdirKey(parentDirKey);
    if (key !== null) this.listDirCache.delete(key);
  }

  private recordUploadedFileInListCache(
    parentDirKey: string,
    info: { fileId: string; filename: string; fileSize: number },
  ): void {
    const key = this.findListCacheKeyByPdirKey(parentDirKey);
    if (key === null) return;
    const entry = this.listDirCache.get(key);
    if (!entry) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const idx = entry.data.files.findIndex(
      (f) => f.fileId === info.fileId || f.filename === info.filename,
    );
    const item: WeiyunFileEntryRaw =
      idx >= 0
        ? {
            ...entry.data.files[idx],
            fileId: info.fileId,
            filename: info.filename,
            fileSize: info.fileSize,
            fileMtime: nowSec,
          }
        : {
            fileId: info.fileId,
            filename: info.filename,
            fileSize: info.fileSize,
            fileMtime: nowSec,
            fileCtime: nowSec,
          };
    const nextFiles = entry.data.files.slice();
    if (idx >= 0) nextFiles[idx] = item;
    else nextFiles.push(item);
    entry.data.files = nextFiles;
    entry.at = Date.now();
  }

  async listDirsOnly(directory?: DirInfoLike | null): Promise<WeiyunListResult> {
    const res = await this.listDirPages(directory ?? null, 1);
    return { pdirKey: res.pdirKey, dirs: res.dirs, files: [] };
  }

  private static splitPathSegments(path: string[] | string): string[] {
    let raw: string[];
    if (typeof path === 'string') {
      raw = path.split(/[/\\]+/);
    } else if (Array.isArray(path)) {
      raw = [];
      for (const item of path) {
        if (typeof item !== 'string') {
          throw new BridgeRpcError('云端目录段必须是字符串', ERROR_KINDS.badRequest);
        }
        raw.push(...item.split(/[/\\]+/));
      }
    } else {
      throw new BridgeRpcError('云端目录路径必须是字符串或字符串数组', ERROR_KINDS.badRequest);
    }
    const parts: string[] = [];
    for (const seg of raw) {
      if (!seg) continue;
      if (seg === '.' || seg === '..' || seg.includes('\x00')) {
        throw new BridgeRpcError('云端目录路径包含非法目录段', ERROR_KINDS.mcpError);
      }
      parts.push(seg);
    }
    if (!parts.length) {
      throw new BridgeRpcError('云端目录路径为空', ERROR_KINDS.badRequest);
    }
    return parts;
  }

  private cacheDir(fullPath: string, key: string, parentKey: string): DirInfo {
    const info: DirInfo = { key: String(key), parentKey: String(parentKey || ''), path: fullPath };
    this.dirCache.set(fullPath, info);
    return info;
  }

  private deepestCachedDir(parts: string[]): { dir: DirInfo | null; length: number } {
    for (let length = parts.length; length > 0; length--) {
      const candidate = parts.slice(0, length).join('/');
      const cached = this.dirCache.get(candidate);
      if (cached) return { dir: cached, length };
    }
    return { dir: null, length: 0 };
  }

  async ensureDir(path: string[] | string): Promise<DirInfo> {
    try {
      return await this.ensureDirInternal(path);
    } catch (err) {
      if (err instanceof BridgeRpcError && err.code === 31061) {
        this.dirCache.clear();
        this.listDirCache.clear();
        return this.ensureDirInternal(path);
      }
      throw err;
    }
  }

  private async ensureDirInternal(path: string[] | string): Promise<DirInfo> {
    const parts = WeiyunClient.splitPathSegments(path);
    const normalized = parts.join('/');
    const immediate = this.dirCache.get(normalized);
    if (immediate) return Promise.resolve({ ...immediate });

    const run = this.dirCreateChain.then(async () => {
      this.checkCancelled();
      const cachedNow = this.dirCache.get(normalized);
      if (cachedNow) return { ...cachedNow };

      const { dir: cachedDir, length: startIndex } = this.deepestCachedDir(parts);
      let current: DirInfo | null = cachedDir;
      for (let index = startIndex; index < parts.length; index++) {
        this.checkCancelled();
        const part = parts[index];
        const { pdirKey, dirs } = await this.listDirsOnly(current);
        const parentKey = current !== null ? current.key : pdirKey;
        const basePrefix = parts.slice(0, index).join('/');
        let match: DirInfo | null = null;
        for (const item of dirs) {
          const name = item.dirName;
          const dirKey = item.dirKey;
          if (name && dirKey) {
            const siblingPath = basePrefix ? `${basePrefix}/${name}` : name;
            const info = this.cacheDir(siblingPath, dirKey, parentKey);
            if (name === part) match = info;
          }
        }
        if (match) {
          current = match;
          continue;
        }
        const created = await this.callTool('weiyun.create_dir', {
          pdir_key: parentKey,
          dir_name: part,
        });
        if (created.dir_name !== part || !created.dir_key) {
          throw new BridgeRpcError('云端目录的实际名称与请求不一致，已停止写入', ERROR_KINDS.mcpError);
        }
        this.invalidateListDirCacheForPdirKey(parentKey);
        const createdPath = basePrefix ? `${basePrefix}/${part}` : part;
        current = this.cacheDir(createdPath, String(created.dir_key), parentKey);
      }
      if (!current) {
        throw new BridgeRpcError('云端目录路径为空', ERROR_KINDS.mcpError);
      }
      return { ...current };
    });

    this.dirCreateChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async uploadBytes(
    bytes: Uint8Array,
    parentOrOptions: string | DirInfoLike | UploadBytesOptions,
    remoteName?: string,
  ): Promise<WeiyunUploadResult> {
    if (!(bytes instanceof Uint8Array)) {
      throw new BridgeRpcError('上传内容必须是 Uint8Array', ERROR_KINDS.badRequest);
    }

    let parentDirKey = '';
    let parentKeyForList = '';
    let name = '';

    if (typeof parentOrOptions === 'string') {
      parentDirKey = parentOrOptions;
      name = remoteName ?? '';
    } else if (parentOrOptions && typeof parentOrOptions === 'object') {
      const obj = parentOrOptions as UploadBytesOptions & DirInfoLike;
      parentDirKey = String(obj.parentDirKey ?? obj.key ?? obj.dirKey ?? '');
      parentKeyForList = String(obj.parentKey ?? '');
      name = String(obj.remoteName ?? remoteName ?? '');
      if (remoteName !== undefined && obj.remoteName === undefined) name = remoteName;
    }

    if (!parentDirKey || !name) {
      throw new BridgeRpcError('上传缺少目标父目录或文件名', ERROR_KINDS.badRequest);
    }
    if (name.includes('/') || name.includes('\\') || name.includes('\x00')) {
      throw new BridgeRpcError('上传文件名不能包含路径分隔符', ERROR_KINDS.badRequest);
    }

    const params = await Promise.resolve(calcUploadParamsFromBytes(bytes, name));
    const fileSize = Number(params.file_size);
    if (fileSize !== bytes.byteLength) {
      throw new BridgeRpcError('文件大小参数与内容长度不一致', ERROR_KINDS.mcpError);
    }

    const preArgs: Record<string, unknown> = {
      filename: name,
      file_size: params.file_size,
      file_sha: params.file_sha,
      file_md5: params.file_md5,
      block_sha_list: params.block_sha_list,
      check_sha: params.check_sha,
      check_data: params.check_data,
      pdir_key: parentDirKey,
    };

    let knownFileId = '';
    let finalFileId = '';
    let previousMinOffset: number | null = null;
    let repeated = 0;
    let emptyRounds = 0;
    let rounds = 0;

    while (true) {
      this.checkCancelled();
      rounds += 1;
      if (rounds > WEIYUN_UPLOAD_MAX_ROUNDS) {
        throw new BridgeRpcError('上传轮数超限仍未完成', ERROR_KINDS.mcpError);
      }
      const pre = await this.callTool('weiyun.upload', preArgs);
      if (pre.file_id) {
        knownFileId = String(pre.file_id);
        finalFileId = knownFileId;
      }
      if (pre.file_exist || Number(pre.upload_state ?? 0) === 2) {
        finalFileId = String(pre.file_id || knownFileId || '');
        break;
      }

      const channels = Array.isArray(pre.channel_list) ? pre.channel_list : [];
      const active = channels.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === 'object') && Number((item as Record<string, unknown>).len ?? 0) > 0,
      );
      if (!active.length) {
        emptyRounds += 1;
        if (emptyRounds > 5) {
          throw new BridgeRpcError('上传连续多轮没有可用分片，且不是完成状态', ERROR_KINDS.mcpError);
        }
        continue;
      }
      emptyRounds = 0;

      const minOffset = Math.min(...active.map((item) => Number(item.offset)));
      if (previousMinOffset === minOffset) {
        repeated += 1;
        if (repeated > 3) {
          throw new BridgeRpcError('上传分片多次没有进展', ERROR_KINDS.mcpError);
        }
      } else {
        repeated = 0;
      }
      previousMinOffset = minOffset;

      let doneFlag = false;
      let stopFlag = false;
      const initialUk = (pre.upload_key as string | undefined) ?? '';
      const initialEx = (pre.ex as string | undefined) ?? '';
      const initialCl = channels.map((raw) => {
        const item = (raw ?? {}) as Record<string, unknown>;
        return { id: Number(item.id), offset: Number(item.offset), len: Number(item.len) };
      });

      const runChannel = async (startChannel: Record<string, unknown>): Promise<void> => {
        const cid = Number(startChannel.id);
        let offset = Number(startChannel.offset);
        let length = Number(startChannel.len);
        let curCl = initialCl.map((item) => ({ ...item }));
        let curUk = initialUk;
        let curEx = initialEx;
        let lastPair: [number, number] | null = null;

        while (!doneFlag && !stopFlag) {
          this.checkCancelled();
          if (offset < 0 || length <= 0 || offset + length > fileSize) {
            throw new BridgeRpcError('服务端返回了无效的上传分片范围', ERROR_KINDS.mcpError);
          }
          const chunk = bytes.slice(offset, offset + length);
          if (chunk.byteLength !== length) {
            throw new BridgeRpcError('本地文件在上传期间发生变化', ERROR_KINDS.mcpError);
          }
          const sendCl = curCl.map((item) => ({
            id: item.id,
            offset: item.offset,
            len: item.id === cid ? length : item.len,
          }));

          const response = await this.callTool('weiyun.upload', {
            filename: name,
            file_size: fileSize,
            file_sha: params.file_sha,
            block_sha_list: [],
            check_sha: params.check_sha,
            upload_key: curUk,
            channel_list: sendCl,
            channel_id: cid,
            ex: curEx,
            file_data: toBase64(chunk),
          });

          if (response.file_id) {
            knownFileId = String(response.file_id);
            finalFileId = knownFileId;
          }
          const state = Number(response.upload_state ?? 0);
          if (state === 2) {
            doneFlag = true;
            return;
          }
          if (state === 3) return;
          if (state !== 1) return;

          const newCl = Array.isArray(response.channel_list) ? response.channel_list : [];
          const nxtRaw = newCl.find(
            (item) =>
              item &&
              typeof item === 'object' &&
              Number((item as Record<string, unknown>).id ?? -1) === cid,
          );
          if (!nxtRaw) return;
          const nxt = nxtRaw as Record<string, unknown>;
          const nextOffset = Number(nxt.offset);
          const nextLen = Number(nxt.len ?? 0);
          if (nextLen === 0) return;

          const sameAsLast =
            lastPair !== null && lastPair[0] === nextOffset && lastPair[1] === nextLen;
          const sameAsCurrent = nextOffset === offset && nextLen === length;
          if (sameAsLast || sameAsCurrent) return;
          lastPair = [nextOffset, nextLen];

          offset = nextOffset;
          length = nextLen;
          curCl = newCl.map((raw) => {
            const item = (raw ?? {}) as Record<string, unknown>;
            return {
              id: Number(item.id),
              offset: Number(item.offset),
              len: Number(item.id) === cid ? nextLen : Number(item.len ?? 0),
            };
          });
          if (response.ex) curEx = response.ex as string;
          if (response.upload_key) curUk = String(response.upload_key);
        }
      };

      const wave = active.slice(0, this.uploadChannelConcurrency);
      const settled = await Promise.allSettled(
        wave.map((ch) =>
          runChannel(ch).catch((err) => {
            stopFlag = true;
            throw err;
          }),
        ),
      );
      const firstFailure = settled.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (firstFailure) throw firstFailure.reason;

      if (doneFlag) break;
    }

    const resolvedFileId = finalFileId || knownFileId;
    if (resolvedFileId) {
      const result: WeiyunUploadResult = {
        fileId: resolvedFileId,
        filename: name,
        fileSize,
        renamed: false,
      };
      this.recordUploadedFileInListCache(parentDirKey, result);
      return result;
    }

    return this.findUploadedFile(
      { key: parentDirKey, parentKey: parentKeyForList, path: 'd' },
      knownFileId,
      fileSize,
      name,
    );
  }

  private async findUploadedFile(
    parent: DirInfo,
    fileId: string,
    expectedSize: number,
    remoteName: string,
  ): Promise<WeiyunUploadResult> {
    for (let attempt = 0; attempt < 3; attempt++) {
      this.checkCancelled();
      const { files } = await this.listDir(parent, { bypassCache: true });
      const match = fileId
        ? files.find((item) => String(item.fileId || '') === String(fileId))
        : files.find((item) => item.filename === remoteName);
      if (match) {
        const size = Number(match.fileSize || 0);
        if (size !== expectedSize) {
          throw new BridgeRpcError('上传后云端文件大小与本地不一致', ERROR_KINDS.mcpError);
        }
        const foundName = String(match.filename || remoteName);
        return {
          fileId: String(match.fileId || fileId || ''),
          filename: foundName,
          fileSize: size,
          renamed: foundName !== remoteName,
        };
      }
      if (attempt < 2) {
        await this.sleep(500);
      }
    }
    throw new BridgeRpcError('上传后复核未找到新文件，已保留现场供下轮恢复', ERROR_KINDS.mcpError);
  }

  private extractPrefetchItem(
    item: string | { fileId?: string; file_id?: string; pdirKey?: string; pdir_key?: string },
    defaultPdirKey: string,
  ): { fid: string; pk: string } {
    if (typeof item === 'string') return { fid: item, pk: defaultPdirKey };
    const fid = String(item?.fileId ?? item?.file_id ?? '');
    const pk = String(item?.pdirKey ?? item?.pdir_key ?? defaultPdirKey);
    return { fid, pk };
  }

  async prefetchDownloadLinks(
    files: Array<string | { fileId?: string; file_id?: string; pdirKey?: string; pdir_key?: string }>,
    pdirKey = '',
  ): Promise<Map<string, string>> {
    const defaultPk = typeof pdirKey === 'string' ? pdirKey : '';
    const now = Date.now();
    const pending: Array<{ fid: string; pk: string }> = [];
    const seen = new Set<string>();
    const resolved = new Set<string>();
    const failures = new Map<string, string>();

    for (const item of files ?? []) {
      const { fid, pk } = this.extractPrefetchItem(item, defaultPk);
      if (!fid || seen.has(fid)) continue;
      const cached = this.downloadLinks.get(fid);
      if (cached && now - cached.time < DOWNLOAD_LINK_TTL_MS) continue;
      seen.add(fid);
      pending.push({ fid, pk });
    }

    for (let start = 0; start < pending.length; start += DOWNLOAD_PREFETCH_BATCH_SIZE) {
      this.checkCancelled();
      const batch = pending.slice(start, start + DOWNLOAD_PREFETCH_BATCH_SIZE);
      let result: Record<string, unknown>;
      try {
        result = await this.callTool('weiyun.download', {
          items: batch.map((entry) => ({ file_id: entry.fid, pdir_key: entry.pk })),
        });
      } catch (err) {
        if (isFatalWeiyunApiError(err)) throw err;
        const msg = cleanErrorMessage(err instanceof Error ? err.message : String(err), '批量获取下载链接失败');
        for (const entry of batch) {
          if (!resolved.has(entry.fid)) failures.set(entry.fid, `批量取链失败（${msg.slice(0, 120)}），已跳过逐个重试以避免请求风暴`);
        }
        continue;
      }
      const entries = Array.isArray(result.items) ? result.items : null;
      if (!entries) {
        for (const entry of batch) {
          if (!resolved.has(entry.fid)) failures.set(entry.fid, '批量取链响应缺少 items，已跳过逐个重试以避免请求风暴');
        }
        continue;
      }
      const fetchedAt = Date.now();
      for (const raw of entries) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = raw as Record<string, unknown>;
        const fid = String(entry.file_id ?? '');
        const url = entry.https_download_url ?? '';
        const cookie = entry.cookie ?? '';
        if (fid && isAllowedWeiyunUrl(url) && cookie) {
          this.downloadLinks.set(fid, { url: String(url), cookie: String(cookie), time: fetchedAt });
          resolved.add(fid);
          failures.delete(fid);
        }
      }
      for (const entry of batch) {
        if (!resolved.has(entry.fid) && !failures.has(entry.fid)) {
          failures.set(entry.fid, '批量取链未返回该文件的下载地址，已跳过逐个重试以避免请求风暴');
        }
      }
    }
    for (const fid of resolved) failures.delete(fid);
    return failures;
  }

  private async getDownloadLink(
    fileId: string,
    pdirKey: string,
  ): Promise<{ url: string; cookie: string }> {
    const now = Date.now();
    const cached = this.downloadLinks.get(fileId);
    if (cached) {
      if (now - cached.time < DOWNLOAD_LINK_TTL_MS) return { url: cached.url, cookie: cached.cookie };
      this.downloadLinks.delete(fileId);
    }
    const result = await this.callTool('weiyun.download', {
      items: [{ file_id: fileId, pdir_key: pdirKey }],
    });
    const items = Array.isArray(result.items) ? result.items : null;
    if (!items || !items.length) {
      throw new BridgeRpcError('微云返回的下载项目为空', ERROR_KINDS.mcpError);
    }
    const matched =
      items.find(
        (raw) =>
          raw &&
          typeof raw === 'object' &&
          String((raw as Record<string, unknown>).file_id ?? '') === fileId,
      ) ?? items[0];
    const entry = matched && typeof matched === 'object' ? (matched as Record<string, unknown>) : {};
    const url = String(entry.https_download_url || '');
    const cookie = String(entry.cookie || '');
    if (!isAllowedWeiyunUrl(url) || !cookie) {
      throw new BridgeRpcError('微云下载响应不完整或下载地址不安全', ERROR_KINDS.mcpError);
    }
    this.downloadLinks.set(fileId, { url, cookie, time: Date.now() });
    return { url, cookie };
  }

  private async fetchWithCookieViaDnr(
    url: string,
    cookie: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!isAllowedWeiyunUrl(url)) {
      throw new BridgeRpcError('下载地址必须使用 HTTPS（本机回环地址除外）', ERROR_KINDS.mcpError);
    }
    if (typeof chrome === 'undefined' || !chrome.declarativeNetRequest) {
      throw new BridgeRpcError('当前环境不支持请求头注入，无法下载微云文件', ERROR_KINDS.mcpError);
    }
    const dnr = chrome.declarativeNetRequest;
    const ruleId = allocateDnrRuleId();
    const rule: chrome.declarativeNetRequest.Rule = {
      id: ruleId,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Cookie', operation: 'set', value: cookie }],
      },
      condition: {
        regexFilter: '^' + escapeRegexLiteral(url) + '$',
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    };

    let added = false;
    try {
      await dnr.updateSessionRules({ addRules: [rule] });
      added = true;
      const resp = await fetch(url, {
        method: 'GET',
        credentials: 'omit',
        ...(signal ? { signal } : {}),
      });
      const body = resp.status === 204 || resp.status === 304 ? null : await resp.arrayBuffer();
      return new Response(body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      });
    } finally {
      activeDnrRuleIds.delete(ruleId);
      if (added) {
        await dnr.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      }
    }
  }

  async downloadFileBytes(file: DownloadLinkTestFile, parentDirKey: string): Promise<Uint8Array> {
    const fileId = String(file?.fileId ?? '');
    if (!fileId || fileId.includes('/') || fileId.includes('\\') || fileId.includes('\x00')) {
      throw new BridgeRpcError('下载文件标识不安全', ERROR_KINDS.mcpError);
    }
    const pdirKey = String(file.pdirKey ?? parentDirKey ?? '');
    const expectedSize = Number(file.fileSize ?? 0);

    let { url, cookie } = await this.getDownloadLink(fileId, pdirKey);
    let refreshedLink = false;

    while (true) {
      this.checkCancelled();
      const { signal, cancel } = this.makeTimeoutSignal(this.timeoutMs);
      let response: Response;
      try {
        response = await this.downloadWithCookieFn(url, cookie, signal);
      } catch (err) {
        if (err instanceof BridgeRpcError) throw err;
        throw new BridgeRpcError(
          this.redact(`下载连接中断（${err instanceof Error ? err.name : 'Error'}）`),
          ERROR_KINDS.mcpError,
        );
      } finally {
        cancel();
      }

      if (
        (response.status === 401 || response.status === 403 || response.status === 410) &&
        !refreshedLink
      ) {
        refreshedLink = true;
        this.downloadLinks.delete(fileId);
        const next = await this.getDownloadLink(fileId, pdirKey);
        url = next.url;
        cookie = next.cookie;
        continue;
      }

      if (response.status !== 200) {
        throw new BridgeRpcError(`下载文件失败 HTTP ${response.status}`, ERROR_KINDS.mcpError);
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      if (expectedSize > 0 && bytes.byteLength !== expectedSize) {
        throw new BridgeRpcError('下载文件大小与预期不一致', ERROR_KINDS.mcpError);
      }
      return bytes;
    }
  }

  downloadBytes(file: DownloadLinkTestFile, parentDirKey: string): Promise<Uint8Array> {
    return this.downloadFileBytes(file, parentDirKey);
  }

  downloadFiles(file: DownloadLinkTestFile, parentDirKey: string): Promise<Uint8Array> {
    return this.downloadFileBytes(file, parentDirKey);
  }

  async readObjectsBytes(
    items: Array<{ fileId: string; filename?: string; fileSize?: number }>,
    parentDirKey: string,
  ): Promise<ReadObjectsBytesItem[]> {
    if (!items.length) return [];
    let prefetchFailures = new Map<string, string>();
    try {
      prefetchFailures = await this.prefetchDownloadLinks(
        items.map((it) => ({ file_id: it.fileId, pdir_key: parentDirKey })),
        parentDirKey,
      );
    } catch (err) {
      if (isFatalWeiyunApiError(err)) throw err;
    }

    const out: Array<ReadObjectsBytesItem | undefined> = new Array(items.length);
    let cursor = 0;
    let fatalError: unknown = null;

    const worker = async (): Promise<void> => {
      while (fatalError === null) {
        if (fatalError !== null) return;
        const index = cursor++;
        if (index >= items.length) return;
        const it = items[index];
        const preErr = prefetchFailures.get(it.fileId);
        const cachedLink = this.downloadLinks.get(it.fileId);
        if (preErr && (!cachedLink || Date.now() - cachedLink.time >= DOWNLOAD_LINK_TTL_MS)) {
          out[index] = { fileId: it.fileId, filename: it.filename, text: null, error: preErr };
          continue;
        }
        try {
          const bytes = await this.downloadFileBytes(it, parentDirKey);
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          out[index] = { fileId: it.fileId, filename: it.filename, text };
        } catch (err) {
          if (isFatalWeiyunApiError(err)) {
            fatalError = err;
            return;
          }
          const rawMsg = err instanceof Error ? err.message : String(err);
          out[index] = {
            fileId: it.fileId,
            filename: it.filename,
            text: null,
            error: this.redact(rawMsg || '下载失败').slice(0, 200),
          };
        }
      }
    };

    const workerCount = Math.min(3, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (fatalError !== null) throw fatalError;
    return out.map(
      (entry, i) =>
        entry ?? {
          fileId: items[i].fileId,
          filename: items[i].filename,
          text: null,
          error: '下载未完成',
        },
    );
  }

  async readObjectText(file: DownloadLinkTestFile, parentDirKey: string): Promise<string> {
    const bytes = await this.downloadFileBytes(file, parentDirKey);
    return new TextDecoder('utf-8').decode(bytes);
  }

  async deleteFilesBatch(
    fileList: Array<{ file_id: string; pdir_key: string }>,
    deleteCompletely = false,
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(fileList)) {
      throw new BridgeRpcError('file_list 必须是数组', ERROR_KINDS.badRequest);
    }
    const normalized: Array<{ file_id: string; pdir_key: string }> = [];
    const seen = new Set<string>();
    for (const item of fileList) {
      if (!item || !item.file_id || !item.pdir_key) {
        throw new BridgeRpcError('删除项缺少 file_id 或 pdir_key', ERROR_KINDS.badRequest);
      }
      const key = `${item.file_id}\u0000${item.pdir_key}`;
      if (seen.has(key)) {
        throw new BridgeRpcError('删除批次包含重复文件标识', ERROR_KINDS.mcpError);
      }
      seen.add(key);
      normalized.push({ file_id: String(item.file_id), pdir_key: String(item.pdir_key) });
    }
    if (!normalized.length) {
      return { freed_space: 0, freed_index_cnt: 0 };
    }
    const res = await this.callTool('weiyun.delete', {
      file_list: normalized,
      delete_completely: Boolean(deleteCompletely),
    });

    const removedByPdir = new Map<string, Set<string>>();
    for (const item of normalized) {
      let set = removedByPdir.get(item.pdir_key);
      if (!set) {
        set = new Set<string>();
        removedByPdir.set(item.pdir_key, set);
      }
      set.add(item.file_id);
    }
    for (const [pdirKey, ids] of removedByPdir) {
      const key = this.findListCacheKeyByPdirKey(pdirKey);
      if (key === null) continue;
      const entry = this.listDirCache.get(key);
      if (!entry) continue;
      entry.data.files = entry.data.files.filter((f) => !ids.has(f.fileId));
      entry.at = Date.now();
    }

    return res;
  }
}

export { WeiyunClient as WeiyunMcpClient };

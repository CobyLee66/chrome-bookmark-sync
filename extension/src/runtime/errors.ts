export const ERROR_KINDS = {
  credentialExpired: 'credential-expired',
  quotaExhausted: 'quota-exhausted',
  rateLimited: 'rate-limited',
  repoMismatch: 'repo-mismatch',
  folderPermissionNeeded: 'folder-permission-needed',
  needsFolderSelection: 'needs-folder-selection',
  folderMissing: 'folder-missing',
  notConfigured: 'not-configured',
  badRequest: 'bad-request',
  mcpError: 'mcp-error',
  localError: 'local-error',
} as const;

export type ErrorKind = (typeof ERROR_KINDS)[keyof typeof ERROR_KINDS];

export class BridgeRpcError extends Error {
  readonly kind: string;
  readonly code: number | null;

  constructor(message: string, kind = 'internal', code: number | null = null) {
    super(message);
    this.name = 'BridgeRpcError';
    this.kind = kind;
    this.code = code;
  }
}

export function stripLegacyBridgeWording(text: string): string {
  let out = String(text ?? '');
  out = out.replace(/(?:请)?(?:先)?运行\s*npm\s+run\s+bridge(?::[\w-]+)?/gi, '');
  out = out.replace(/npm\s+run\s+bridge(?::[\w-]+)?/gi, '');
  out = out.replace(/BookmarkBridge(?:\.exe)?/gi, '');
  out = out.replace(/Native\s+Messaging/gi, '');
  out = out.replace(/本地桥接器|桥接器/g, '连接服务');
  out = out.replace(/桥/g, '');
  out = out.replace(/\(\s*\)|（\s*）/g, '');
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([，。；：）])/g, '$1');
  out = out.replace(/([（])\s+/g, '$1');
  out = out.replace(/[：:]\s*$/g, '');
  return out.trim();
}

export function cleanErrorMessage(text: unknown, fallback = '操作失败，请稍后重试'): string {
  const cleaned = stripLegacyBridgeWording(typeof text === 'string' ? text : String(text ?? ''));
  return cleaned || fallback;
}

export function isErrorKind(err: unknown, kind: string): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (err as { kind?: unknown }).kind === kind,
  );
}

export function formatBridgeError(err: unknown): { kind: string; message: string } {
  const rec =
    err && typeof err === 'object' ? (err as { kind?: unknown; message?: unknown }) : null;
  const hasKind = Boolean(rec && typeof rec.kind === 'string' && rec.kind);
  const rawMsg =
    rec && typeof rec.message === 'string'
      ? rec.message
      : err instanceof Error
        ? err.message
        : typeof err === 'string'
          ? err
          : String(err ?? '');

  if (!hasKind) {
    return { kind: 'error', message: cleanErrorMessage(rawMsg || (err instanceof Error ? err.message : ''), '操作失败，请稍后重试') };
  }

  const kind = rec!.kind as string;
  switch (kind) {
    case 'credential-expired':
      return {
        kind,
        message: '腾讯微云授权已失效或被禁用，请到微云官方授权页重新获取 API Key 并更新设置。',
      };
    case 'quota-exhausted':
      return {
        kind,
        message: '腾讯微云今日 MCP 调用额度已用完，已暂停自动同步；请额度恢复后再试，或改用本地文件夹仓库。',
      };
    case 'rate-limited': {
      const cleaned = cleanErrorMessage(rawMsg, '');
      if (cleaned.includes('冷却') && cleaned.includes('剩余')) {
        return { kind, message: cleaned };
      }
      return {
        kind,
        message:
          '腾讯微云下载取链接口请求频率超限（190054），已进入 10 分钟静默冷却；冷却期内不会发送下载取链请求，请等待冷却结束后再同步。',
      };
    }
    case 'repo-mismatch': {
      const detail = cleanErrorMessage(rawMsg, '仓库或账号标识不一致');
      return {
        kind,
        message: `仓库或微云账号绑定不一致，请到设置页确认仓库或重新绑定：${detail}`,
      };
    }
    case 'folder-permission-needed':
      return {
        kind,
        message: '本地同步文件夹的读写权限尚未授予或已失效，请点击弹窗或设置页的「授权文件夹访问」按钮授权。',
      };
    case 'needs-folder-selection':
      return {
        kind,
        message: '尚未选择本地同步文件夹，请到设置页选择本地仓库文件夹。',
      };
    case 'folder-missing':
      return {
        kind,
        message: '本地同步文件夹不存在或已被移动/删除，请到设置页重新选择本地仓库文件夹（若提示权限请先点击「授权文件夹访问」）。',
      };
    case 'not-configured':
      return { kind, message: cleanErrorMessage(rawMsg, '同步尚未完成配置，请到设置页检查仓库设置。') };
    default:
      return {
        kind,
        message: cleanErrorMessage(rawMsg, kind === 'mcp-error' ? '微云操作失败，请稍后重试' : '操作失败，请稍后重试'),
      };
  }
}

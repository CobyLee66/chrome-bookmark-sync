import type { SyncReport } from '../storage/db';

export function formatTime(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function formatRelativeOrFull(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return '—';
  const diff = Date.now() - ts;
  if (diff < 0) return formatTime(ts);
  const minute = 60_000;
  const hour = 60 * minute;
  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < 24 * hour) return `${Math.floor(diff / hour)} 小时前`;
  return formatTime(ts);
}

export function downloadTextFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    document.body.removeChild(a);
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1500);
  }
}

export function shortHash(s?: string | null, n = 8): string {
  if (!s) return '—';
  return s.length <= n ? s : s.slice(0, n);
}

export async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // fall through to textarea fallback
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    document.body.removeChild(ta);
  }
  if (!ok) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      throw new Error('复制失败，请手动选中复制');
    }
  }
}

export function getErrorMessage(err: unknown, fallback = '操作失败，请稍后重试'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

export function getErrorKind(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'kind' in err) {
    const k = (err as { kind?: unknown }).kind;
    if (typeof k === 'string') return k;
  }
  return undefined;
}

export type ReportTone = 'success' | 'warning' | 'danger' | 'info';

export function reportTone(status: SyncReport['status']): ReportTone {
  switch (status) {
    case 'ok':
    case 'pushed':
    case 'pulled':
    case 'noop':
      return 'success';
    case 'conflict':
    case 'needs-onboarding':
    case 'needs-confirm':
    case 'paused':
      return 'warning';
    case 'not-configured':
      return 'info';
    case 'error':
    default:
      return 'danger';
  }
}

export function openExtensionPage(page: 'options.html' | 'conflicts.html', hash = ''): void {
  const url = chrome.runtime.getURL(page) + hash;
  chrome.tabs.create({ url });
}

export function getActiveRepoId(settings: {
  backendType: string;
  localRepoId?: string | null;
  weiyunBinding?: { repoId?: string } | null;
}): string | null {
  if (settings.backendType === 'weiyun') {
    return settings.weiyunBinding?.repoId ?? null;
  }
  if (settings.backendType === 'local-file') {
    return settings.localRepoId ?? null;
  }
  return null;
}

export function isLocalFolderSelectionMissing(
  backendType: string,
  localRepoDir: string,
  folderPermission: 'granted' | 'prompt' | 'denied' | 'none' | undefined,
): boolean {
  return backendType === 'local-file' && (!localRepoDir || folderPermission === 'none');
}

export function errorMentionsFolderPermission(text: string | null | undefined): boolean {
  if (!text) return false;
  return Boolean(
    /folder-permission|permission/i.test(text) ||
      (text.includes('文件夹') && (text.includes('权限') || text.includes('授权'))),
  );
}

export function needsLocalFolderPermissionGrant(input: {
  backendType: string;
  localRepoDir: string;
  folderPermission: 'granted' | 'prompt' | 'denied' | 'none' | undefined;
  lastErrorKind?: string | null;
  lastError?: string | null;
}): boolean {
  if (input.backendType !== 'local-file') return false;
  if (isLocalFolderSelectionMissing(input.backendType, input.localRepoDir, input.folderPermission)) {
    return false;
  }
  return Boolean(
    (input.folderPermission && input.folderPermission !== 'granted') ||
      input.lastErrorKind === 'folder-permission-needed' ||
      errorMentionsFolderPermission(input.lastError),
  );
}

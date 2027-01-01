import type { VirtualRootId } from '@bookmark-sync/shared/types';

export interface DirRef {
  dirKey: string;
  parentKey: string;
}

export interface WeiyunRepoDirs {
  root: DirRef;
  commits: DirRef;
  snapshots: DirRef;
  refs: DirRef;
}

export interface WeiyunBinding {
  tokenFingerprint: string;
  rootPdirKey: string;
  repoId: string;
  dirs: WeiyunRepoDirs;
}

export interface Settings {
  profileLabel: string;
  profileLabelCustom: boolean;
  clientId: string;
  backendType: 'local-file' | 'weiyun';
  localRepoDir: string;
  localRepoId: string | null;
  weiyunToken: string;
  weiyunCloudPath: string;
  weiyunEndpoint: string;
  weiyunBinding: WeiyunBinding | null;
  syncBar: boolean;
  syncOther: boolean;
  syncMobile: boolean;
  autoSync: boolean;
  autoPushDebounceSeconds: number;
  pullIntervalMinutes: number;
  conflictPolicy: 'manual' | 'newest-wins';
  strictNodeConflict: boolean;
  dedupeConcurrentUrl: boolean;
  reuseResolutions: boolean;
  largeDeleteConfirmThreshold: number;
}

export type PublicSettings = Omit<Settings, 'weiyunToken' | 'weiyunEndpoint'> & {
  hasWeiyunToken: boolean;
};

const SETTINGS_KEY = 'settings';

function uuid(): string {
  return crypto.randomUUID();
}

function fallbackLabel(clientId: string): string {
  return `本机·${clientId.slice(0, 4).toUpperCase()}`;
}

export function defaultSettings(): Settings {
  const clientId = uuid();
  return {
    profileLabel: fallbackLabel(clientId),
    profileLabelCustom: false,
    clientId,
    backendType: 'local-file',
    localRepoDir: '',
    localRepoId: null,
    weiyunToken: '',
    weiyunCloudPath: 'BookmarkSync',
    weiyunEndpoint: '',
    weiyunBinding: null,
    syncBar: true,
    syncOther: true,
    syncMobile: false,
    autoSync: true,
    autoPushDebounceSeconds: 5,
    pullIntervalMinutes: 1,
    conflictPolicy: 'manual',
    strictNodeConflict: false,
    dedupeConcurrentUrl: true,
    reuseResolutions: true,
    largeDeleteConfirmThreshold: 50,
  };
}

export async function detectChromeAccountEmail(): Promise<string | null> {
  try {
    if (!chrome.identity || typeof chrome.identity.getProfileUserInfo !== 'function') return null;
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    const email = (info && info.email ? info.email : '').trim();
    return email || null;
  } catch {
    return null;
  }
}

let settingsCache: Settings | null = null;
let lastIdentityCheckAt = 0;

async function applyAutoProfileLabel(merged: Settings): Promise<boolean> {
  if (merged.profileLabelCustom) return false;
  const email = await detectChromeAccountEmail();
  if (email) {
    if (merged.profileLabel !== email) {
      merged.profileLabel = email;
      return true;
    }
    return false;
  }
  if (!merged.profileLabel || /^账号·[0-9A-F]{4}$/i.test(merged.profileLabel)) {
    const fb = fallbackLabel(merged.clientId);
    if (merged.profileLabel !== fb) {
      merged.profileLabel = fb;
      return true;
    }
  }
  return false;
}

export async function loadSettings(force = false): Promise<Settings> {
  if (settingsCache && !force) return settingsCache;
  const raw = await chrome.storage.local.get(SETTINGS_KEY);
  const base = defaultSettings();
  const saved = (raw[SETTINGS_KEY] ?? {}) as Partial<Settings>;
  const merged: Settings = {
    ...base,
    ...saved,
    clientId: saved.clientId || base.clientId,
    profileLabelCustom: typeof saved.profileLabelCustom === 'boolean' ? saved.profileLabelCustom : false,
  };
  if (merged.backendType === 'weiyun' && !saved.pullIntervalMinutes) {
    merged.pullIntervalMinutes = 3;
  }
  const now = Date.now();
  let changed = !saved.clientId || saved.profileLabelCustom === undefined;
  if (!merged.profileLabelCustom && (force || now - lastIdentityCheckAt > 10_000)) {
    lastIdentityCheckAt = now;
    if (await applyAutoProfileLabel(merged)) changed = true;
  }
  settingsCache = merged;
  if (changed) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
  }
  return merged;
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings(true);
  const merged: Settings = { ...current, ...patch };
  if (patch.profileLabel !== undefined) {
    if (patch.profileLabelCustom === undefined && patch.profileLabel !== current.profileLabel) {
      merged.profileLabelCustom = true;
    }
  }
  if (patch.localRepoDir !== undefined && patch.localRepoDir !== current.localRepoDir) {
    if (patch.localRepoId === undefined) merged.localRepoId = null;
  }
  if (patch.weiyunToken !== undefined && patch.weiyunToken !== current.weiyunToken) {
    if (patch.weiyunBinding === undefined) merged.weiyunBinding = null;
  }
  if (patch.weiyunCloudPath !== undefined && patch.weiyunCloudPath !== current.weiyunCloudPath) {
    if (patch.weiyunBinding === undefined) merged.weiyunBinding = null;
  }
  merged.autoPushDebounceSeconds = Math.min(600, Math.max(1, Number(merged.autoPushDebounceSeconds) || 5));
  merged.pullIntervalMinutes = Math.min(120, Math.max(0.5, Number(merged.pullIntervalMinutes) || 1));
  settingsCache = merged;
  await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
  return merged;
}

export async function refreshProfileLabelFromChrome(): Promise<Settings> {
  const current = await loadSettings(true);
  const email = await detectChromeAccountEmail();
  const next: Settings = {
    ...current,
    profileLabel: email || current.profileLabel,
    profileLabelCustom: false,
  };
  settingsCache = next;
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export function toPublicSettings(settings: Settings): PublicSettings {
  const { weiyunToken, weiyunEndpoint, ...rest } = settings;
  void weiyunToken;
  void weiyunEndpoint;
  return { ...rest, hasWeiyunToken: Boolean(settings.weiyunToken && settings.weiyunToken.trim()) };
}

export function enabledRootsFromSettings(s: Settings): VirtualRootId[] {
  const roots: VirtualRootId[] = [];
  if (s.syncBar) roots.push('root:bar');
  if (s.syncOther) roots.push('root:other');
  if (s.syncMobile) roots.push('root:mobile');
  return roots.length ? roots : ['root:other'];
}

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[SETTINGS_KEY]) {
    settingsCache = null;
  }
});

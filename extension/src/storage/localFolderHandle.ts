import { kvGet, kvSet } from './db';

const HANDLE_KEY = 'localFsDirectoryHandle';

export const LOCAL_FOLDER_HANDLE_KEY = HANDLE_KEY;

export type FolderPermissionState = 'granted' | 'prompt' | 'denied' | 'none';

export interface PermissionCapableHandle {
  queryPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

function normalizePermission(value: unknown): FolderPermissionState {
  return value === 'granted' || value === 'prompt' || value === 'denied' ? value : 'none';
}

export async function queryHandlePermission(
  handle: FileSystemDirectoryHandle,
): Promise<FolderPermissionState> {
  try {
    const cap = handle as unknown as PermissionCapableHandle;
    if (typeof cap.queryPermission !== 'function') return 'none';
    return normalizePermission(await cap.queryPermission({ mode: 'readwrite' }));
  } catch {
    return 'none';
  }
}

export async function getLocalFolderHandle(): Promise<FileSystemDirectoryHandle | null> {
  const value = await kvGet<unknown>(HANDLE_KEY);
  if (value && typeof value === 'object') {
    return value as FileSystemDirectoryHandle;
  }
  return null;
}

export async function setLocalFolderHandle(
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  if (!handle || typeof handle !== 'object') {
    throw new Error('目录句柄无效');
  }
  await kvSet(HANDLE_KEY, handle);
}

export async function clearLocalFolderHandle(): Promise<void> {
  await kvSet(HANDLE_KEY, null);
}

export async function queryFolderPermission(): Promise<FolderPermissionState> {
  const handle = await getLocalFolderHandle();
  if (!handle) return 'none';
  return queryHandlePermission(handle);
}

export async function requestFolderPermission(): Promise<FolderPermissionState> {
  const handle = await getLocalFolderHandle();
  if (!handle) return 'none';
  try {
    const cap = handle as unknown as PermissionCapableHandle;
    if (typeof cap.requestPermission !== 'function') return 'none';
    const result = normalizePermission(await cap.requestPermission({ mode: 'readwrite' }));
    return result;
  } catch {
    return normalizePermission(await queryHandlePermission(handle));
  }
}

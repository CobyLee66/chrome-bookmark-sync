import type { Commit, Snapshot } from '@bookmark-sync/shared/types';
import { canonicalJson } from '@bookmark-sync/shared/canonical';
import { BridgeRpcError, cleanErrorMessage, ERROR_KINDS } from '../runtime/errors';
import { kvGet, kvSet } from '../storage/db';
import type { DirRef, WeiyunRepoDirs, WeiyunBinding } from '../storage/settings';
import { WeiyunClient, isFatalWeiyunApiError } from '../weiyun/weiyunClient';
import type { DirInfo, WeiyunClientOptions } from '../weiyun/weiyunClient';
import type { RepoDescribe, ObjectCounts, RemoteRepoBackend } from './types';
import { filenameToHashId, idToJsonFilename } from './types';

const HASH_ID_RE = /^[0-9a-f]{64}$/;
const FORMAT_COPY_RE = /^format\(\d+\)\.json$/;
const formatRepoIdByFileId = new Map<string, string>();
const FORMAT_REPO_ID_STORAGE_KEY = 'weiyunFormatRepoIdByFileId';

function getLocalStorageArea(): {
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
    // Non-extension runtime.
  }
  return null;
}

async function getCachedFormatRepoId(fileId: string): Promise<string | null> {
  if (!fileId) return null;
  const inMem = formatRepoIdByFileId.get(fileId);
  if (inMem) return inMem;
  const area = getLocalStorageArea();
  if (!area) return null;
  try {
    const res = await area.get(FORMAT_REPO_ID_STORAGE_KEY);
    const stored = res?.[FORMAT_REPO_ID_STORAGE_KEY];
    const hit = stored && typeof stored === 'object' ? (stored as Record<string, unknown>)[fileId] : undefined;
    if (typeof hit === 'string' && hit) {
      formatRepoIdByFileId.set(fileId, hit);
      return hit;
    }
  } catch {
    // Cache lookup is best-effort.
  }
  return null;
}

async function rememberFormatRepoId(fileId: string, repoId: string): Promise<void> {
  if (!fileId || !repoId) return;
  formatRepoIdByFileId.set(fileId, repoId);
  const area = getLocalStorageArea();
  if (!area) return;
  try {
    const res = await area.get(FORMAT_REPO_ID_STORAGE_KEY);
    const prev = res?.[FORMAT_REPO_ID_STORAGE_KEY];
    const stored = prev && typeof prev === 'object' ? (prev as Record<string, string>) : {};
    const merged: Record<string, string> = { ...stored, [fileId]: repoId };
    const keys = Object.keys(merged);
    const next =
      keys.length > 64
        ? Object.fromEntries(keys.slice(keys.length - 64).map((k) => [k, merged[k]]))
        : merged;
    await area.set({ [FORMAT_REPO_ID_STORAGE_KEY]: next });
  } catch {
    // Cache persistence is best-effort.
  }
}

export interface WeiyunFileEntry {
  fileId: string;
  filename: string;
  fileSize: number;
}

type SubdirKind = 'commits' | 'snapshots' | 'refs';

function toDirRef(info: DirInfo): DirRef {
  return {
    dirKey: String(info.key),
    parentKey: String(info.parentKey),
  };
}

function dirRefToDirInfo(ref: DirRef): DirInfo {
  return { key: ref.dirKey, parentKey: ref.parentKey, path: 'd' };
}

function splitCloudPath(cloudPath: string): string[] {
  const parts = cloudPath.split(/[/\\]+/).filter(Boolean);
  for (const seg of parts) {
    if (seg === '.' || seg === '..' || seg.includes('\x00')) {
      throw new BridgeRpcError('云端目录路径包含非法目录段', ERROR_KINDS.badRequest);
    }
  }
  if (!parts.length) {
    throw new BridgeRpcError('云端目录路径不能为空', ERROR_KINDS.badRequest);
  }
  return parts;
}

function parseFormatObject(text: string): { repoId: string } {
  const data = JSON.parse(text) as Record<string, unknown> | null;
  if (
    !data ||
    typeof data !== 'object' ||
    data.magic !== 'bookmark-sync-repo' ||
    data.version !== 1 ||
    typeof data.repoId !== 'string' ||
    !data.repoId
  ) {
    throw new BridgeRpcError('云端 format.json 格式无效或版本不兼容', ERROR_KINDS.mcpError);
  }
  return { repoId: data.repoId };
}

async function downloadTextFile(
  client: WeiyunClient,
  file: { fileId: string; filename: string; fileSize: number },
  parentDirKey: string,
): Promise<string> {
  const bytes = await client.downloadFileBytes(
    { fileId: file.fileId, fileName: file.filename, fileSize: file.fileSize },
    parentDirKey,
  );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BridgeRpcError('云端文件不是合法 UTF-8 文本', ERROR_KINDS.mcpError);
  }
}

export class WeiyunRepoBackend implements RemoteRepoBackend {
  readonly kind = 'weiyun' as const;
  readonly client: WeiyunClient;
  private readonly token: string;
  private readonly cloudPath: string;
  private readonly endpoint?: string;
  private binding: WeiyunBinding | null;
  private dirs: WeiyunRepoDirs | null = null;
  private repoId: string | null = null;
  private rootPdirKey: string | null = null;
  private tokenFingerprint: string | null = null;
  private uploadedIndex: Record<string, true> | null = null;

  constructor(
    token: string,
    cloudPath: string,
    endpoint?: string,
    binding?: WeiyunBinding | null,
    clientOptions?: WeiyunClientOptions,
  ) {
    this.token = token;
    this.cloudPath = (cloudPath ?? '').trim();
    this.endpoint = endpoint && endpoint.trim() ? endpoint.trim() : undefined;
    this.binding = binding ?? null;
    const options: WeiyunClientOptions = { ...(clientOptions ?? {}) };
    if (this.endpoint) options.endpoint = this.endpoint;
    this.client = new WeiyunClient(this.token, options);
    if (this.binding) {
      this.dirs = this.binding.dirs;
      this.repoId = this.binding.repoId;
      this.rootPdirKey = this.binding.rootPdirKey;
      this.tokenFingerprint = this.binding.tokenFingerprint;
    }
  }

  getBinding(): WeiyunBinding | null {
    return this.binding;
  }

  private async ensureDirs(): Promise<WeiyunRepoDirs> {
    if (!this.dirs || !this.repoId) await this.ensureReady();
    return this.dirs!;
  }

  private async getDirRef(subdir: keyof WeiyunRepoDirs): Promise<DirRef> {
    const dirs = await this.ensureDirs();
    return dirs[subdir];
  }

  private uploadIndexKey(): string {
    return `weiyun-uploaded:${this.repoId ?? 'default'}`;
  }

  private async loadUploadedIndex(): Promise<Record<string, true>> {
    await this.ensureDirs();
    if (!this.uploadedIndex) {
      this.uploadedIndex = (await kvGet<Record<string, true>>(this.uploadIndexKey())) ?? {};
    }
    return this.uploadedIndex;
  }

  private async markUploaded(keys: string[]): Promise<void> {
    const current = await this.loadUploadedIndex();
    const next = { ...current };
    for (const k of keys) next[k] = true;
    this.uploadedIndex = next;
    await kvSet(this.uploadIndexKey(), next);
  }

  private async unmarkUploaded(keys: string[]): Promise<void> {
    if (!this.uploadedIndex) return;
    const next = { ...this.uploadedIndex };
    for (const k of keys) delete next[k];
    this.uploadedIndex = next;
    await kvSet(this.uploadIndexKey(), next);
  }

  private async cleanupFormatCopies(files: Array<{ filename: string; fileId: string }>, parentKey: string): Promise<void> {
    const copies = files
      .filter((f) => f && f.fileId && f.filename !== 'format.json' && FORMAT_COPY_RE.test(f.filename))
      .map((f) => ({ file_id: String(f.fileId), pdir_key: parentKey }));
    if (!copies.length) return;
    try {
      await this.client.deleteFilesBatch(copies, false);
    } catch {
      // format copy cleanup is best-effort
    }
  }

  async ensureReady(): Promise<RepoDescribe> {
    const parts = splitCloudPath(this.cloudPath);
    const rootPdirKey = await this.client.getRootPdirKey();
    const expectedRoot =
      this.binding?.rootPdirKey ||
      (this.binding as unknown as { rootPKey?: string } | null)?.rootPKey ||
      '';
    if (expectedRoot && expectedRoot !== rootPdirKey) {
      throw new BridgeRpcError('微云根目录与当前 Token 绑定的目录不一致', ERROR_KINDS.repoMismatch);
    }

    const rootDir = await this.client.ensureDir(parts);
    const commitsDir = await this.client.ensureDir([...parts, 'commits']);
    const snapshotsDir = await this.client.ensureDir([...parts, 'snapshots']);
    const refsDir = await this.client.ensureDir([...parts, 'refs']);

    let { files } = await this.client.listDir(rootDir);
    let exact = files.filter((f) => f.filename === 'format.json');
    let repoId = '';

    if (exact.length) {
      const fmtFileId = String(exact[0].fileId ?? '');
      const cachedRepoId = fmtFileId ? await getCachedFormatRepoId(fmtFileId) : null;
      if (cachedRepoId) {
        repoId = cachedRepoId;
      } else {
        const text = await downloadTextFile(this.client, exact[0], rootDir.key);
        try {
          repoId = parseFormatObject(text).repoId;
        } catch (err) {
          if (err instanceof BridgeRpcError) throw err;
          throw new BridgeRpcError('云端 format.json 不是合法 JSON', ERROR_KINDS.mcpError);
        }
        if (fmtFileId) await rememberFormatRepoId(fmtFileId, repoId);
      }
      await this.cleanupFormatCopies(files, rootDir.key);
    } else {
      const fmtData = {
        magic: 'bookmark-sync-repo',
        version: 1,
        repoId: crypto.randomUUID(),
        createdAt: Date.now(),
      };
      const bytes = new TextEncoder().encode(JSON.stringify(fmtData));
      await this.client.uploadBytes(bytes, {
        parentDirKey: rootDir.key,
        parentKey: rootDir.parentKey,
        remoteName: 'format.json',
      });

      const after = await this.client.listDir(rootDir);
      files = after.files;
      exact = files.filter((f) => f.filename === 'format.json');
      if (!exact.length) {
        throw new BridgeRpcError('云端 format.json 初始化后复核未找到文件', ERROR_KINDS.mcpError);
      }
      const text = await downloadTextFile(this.client, exact[0], rootDir.key);
      try {
        repoId = parseFormatObject(text).repoId;
      } catch (err) {
        if (err instanceof BridgeRpcError) throw err;
        throw new BridgeRpcError('云端 format.json 不是合法 JSON', ERROR_KINDS.mcpError);
      }
      if (exact[0].fileId) await rememberFormatRepoId(String(exact[0].fileId), repoId);
      await this.cleanupFormatCopies(files, rootDir.key);
    }

    const expectedRepoId = this.binding?.repoId || '';
    if (expectedRepoId && repoId !== expectedRepoId) {
      throw new BridgeRpcError(
        `云端仓库 ID 与预期 repoId 不一致（预期 ${expectedRepoId}，实际 ${repoId}）`,
        ERROR_KINDS.repoMismatch,
      );
    }

    const dirs: WeiyunRepoDirs = {
      root: toDirRef(rootDir),
      commits: toDirRef(commitsDir),
      snapshots: toDirRef(snapshotsDir),
      refs: toDirRef(refsDir),
    };
    this.dirs = dirs;
    this.repoId = repoId;
    this.rootPdirKey = rootPdirKey;
    this.tokenFingerprint = this.client.tokenFingerprint;
    this.uploadedIndex = null;
    this.binding = {
      tokenFingerprint: this.tokenFingerprint,
      rootPdirKey,
      repoId,
      dirs,
    };
    return {
      kind: 'weiyun',
      locationLabel: this.cloudPath,
      repoId,
    };
  }

  async listFilesOf(subdir: SubdirKind, force = false): Promise<WeiyunFileEntry[]> {
    const ref = await this.getDirRef(subdir);
    const res = await this.client.listDir(dirRefToDirInfo(ref), { bypassCache: force });
    return (res.files ?? [])
      .filter((f) => f && f.fileId)
      .map((f) => ({
        fileId: String(f.fileId),
        filename: String(f.filename ?? ''),
        fileSize: Number(f.fileSize ?? 0),
      }));
  }

  async listRefIds(forceFresh = false): Promise<string[]> {
    const files = await this.listFilesOf('refs', forceFresh);
    const out: string[] = [];
    for (const f of files) {
      const id = filenameToHashId(f.filename);
      if (id) out.push(id);
    }
    return out;
  }

  async listCommitIds(): Promise<string[]> {
    const files = await this.listFilesOf('commits', true);
    const out: string[] = [];
    for (const f of files) {
      const id = filenameToHashId(f.filename);
      if (id) out.push(id);
    }
    return out;
  }

  private async readEntries(
    subdir: SubdirKind,
    entries: WeiyunFileEntry[],
  ): Promise<Map<string, { text: string | null; error?: string }>> {
    const out = new Map<string, { text: string | null; error?: string }>();
    if (!entries.length) return out;
    const ref = await this.getDirRef(subdir);
    const items = await this.client.readObjectsBytes(
      entries.map((e) => ({
        fileId: e.fileId,
        filename: e.filename,
        fileSize: e.fileSize,
      })),
      ref.dirKey,
    );
    const byFilename = new Map<string, { text: string | null; error?: string }>();
    for (const item of items) {
      const val = {
        text: item.text ?? null,
        ...(item.error !== undefined ? { error: item.error } : {}),
      };
      out.set(item.fileId, val);
      if (item.filename && !byFilename.has(item.filename)) {
        byFilename.set(item.filename, val);
      }
    }
    for (const entry of entries) {
      if (out.has(entry.fileId)) continue;
      const fallback = byFilename.get(entry.filename);
      if (fallback) out.set(entry.fileId, fallback);
    }
    return out;
  }

  async fetchCommits(ids: string[]): Promise<{ commits: Commit[]; missingIds: string[]; errors: string[] }> {
    const commits: Commit[] = [];
    const missingIds: string[] = [];
    const errors: string[] = [];
    const unique = Array.from(new Set(ids));

    const files = await this.listFilesOf('commits', false);
    const byName = new Map<string, WeiyunFileEntry>();
    for (const f of files) {
      if (!byName.has(f.filename)) byName.set(f.filename, f);
    }

    const toDownload: Array<{ id: string; name: string; entry: WeiyunFileEntry }> = [];
    for (const id of unique) {
      if (!HASH_ID_RE.test(id)) {
        missingIds.push(id);
        continue;
      }
      const name = idToJsonFilename(id);
      const entry = byName.get(name);
      if (entry) toDownload.push({ id, name, entry });
      else missingIds.push(id);
    }

    if (toDownload.length) {
      const results = await this.readEntries(
        'commits',
        toDownload.map((t) => t.entry),
      );
      for (const item of toDownload) {
        const res = results.get(item.entry.fileId);
        if (!res || res.text === null || res.text === undefined) {
          missingIds.push(item.id);
          if (res?.error) errors.push(`${item.name}: ${cleanErrorMessage(res.error)}`);
          continue;
        }
        try {
          commits.push(JSON.parse(res.text) as Commit);
        } catch (err) {
          missingIds.push(item.id);
          errors.push(
            `${item.name}: JSON 解析失败（${cleanErrorMessage(err instanceof Error ? err.message : String(err))}）`,
          );
        }
      }
    }

    return { commits, missingIds, errors };
  }

  async fetchSnapshot(treeHash: string): Promise<Snapshot | null> {
    if (!HASH_ID_RE.test(treeHash)) return null;
    const name = idToJsonFilename(treeHash);
    let files = await this.listFilesOf('snapshots', false);
    let entry = files.find((f) => f.filename === name);
    if (!entry) {
      files = await this.listFilesOf('snapshots', true);
      entry = files.find((f) => f.filename === name);
    }
    if (!entry) return null;
    let results: Map<string, { text: string | null; error?: string }>;
    try {
      results = await this.readEntries('snapshots', [entry]);
    } catch (err) {
      if (isFatalWeiyunApiError(err)) throw err;
      throw new Error(
        `微云快照下载失败（${name}）：${cleanErrorMessage(err instanceof Error ? err.message : String(err))}`,
      );
    }
    const hit = results.get(entry.fileId);
    if (!hit || hit.text === null || hit.text === undefined) {
      throw new Error(
        `微云快照下载失败（${name}）：${hit?.error ? cleanErrorMessage(hit.error) : '返回内容为空'}`,
      );
    }
    return JSON.parse(hit.text) as Snapshot;
  }

  private async uploadContentObject(subdir: SubdirKind, filename: string, value: unknown): Promise<void> {
    const indexKey = `${subdir}:${filename}`;
    const index = await this.loadUploadedIndex();
    if (index[indexKey]) return;

    const existing = await this.listFilesOf(subdir, false);
    if (existing.some((f) => f.filename === filename)) {
      await this.markUploaded([indexKey]);
      return;
    }

    const ref = await this.getDirRef(subdir);
    const bytes = new TextEncoder().encode(canonicalJson(value));
    await this.client.uploadBytes(bytes, {
      parentDirKey: ref.dirKey,
      parentKey: ref.parentKey,
      remoteName: filename,
    });
    await this.markUploaded([indexKey]);
  }

  async writeSnapshot(snapshot: Snapshot, treeHash: string): Promise<void> {
    await this.uploadContentObject('snapshots', idToJsonFilename(treeHash), snapshot);
  }

  async writeCommit(commit: Commit): Promise<void> {
    await this.uploadContentObject('commits', idToJsonFilename(commit.id), commit);
  }

  async putTipRef(commitId: string): Promise<void> {
    await this.uploadContentObject('refs', idToJsonFilename(commitId), { commitId });
  }

  private async trashEntries(
    subdir: SubdirKind,
    entries: WeiyunFileEntry[],
  ): Promise<{ ok: number; failed: number }> {
    let ok = 0;
    let failed = 0;
    const ref = await this.getDirRef(subdir);
    const parentDirKey = ref.dirKey;

    let cloudFiles: Array<{ fileId: string; filename: string; fileSize: number }> = [];
    try {
      cloudFiles = (await this.client.listDir(dirRefToDirInfo(ref))).files ?? [];
    } catch (err) {
      if (isFatalWeiyunApiError(err)) throw err;
      return { ok: 0, failed: entries.length };
    }

    const byId = new Map<string, { filename: string; fileSize: number }>();
    for (const f of cloudFiles) {
      if (f.fileId) byId.set(String(f.fileId), { filename: f.filename, fileSize: Number(f.fileSize || 0) });
    }

    const pendingPairs: Array<{ file_id: string; pdir_key: string }> = [];
    const seenIds = new Set<string>();

    for (const entry of entries) {
      const fid = String(entry.fileId ?? '');
      if (!fid || seenIds.has(fid)) continue;
      seenIds.add(fid);
      const cur = byId.get(fid);
      if (!cur) {
        ok += 1;
        continue;
      }
      let mismatch = false;
      if (entry.filename !== undefined && cur.filename !== entry.filename) mismatch = true;
      if (entry.fileSize !== undefined && entry.fileSize !== null && cur.fileSize !== Number(entry.fileSize)) {
        mismatch = true;
      }
      if (mismatch) {
        failed += 1;
        continue;
      }
      pendingPairs.push({ file_id: fid, pdir_key: parentDirKey });
    }

    for (let start = 0; start < pendingPairs.length; start += 50) {
      const batch = pendingPairs.slice(start, start + 50);
      try {
        await this.client.deleteFilesBatch(batch, false);
        ok += batch.length;
      } catch (err) {
        failed += batch.length;
        if (isFatalWeiyunApiError(err)) throw err;
      }
    }

    return { ok, failed };
  }

  async pruneTipRefs(commitIds: string[]): Promise<void> {
    if (!commitIds.length) return;
    try {
      const wanted = new Set(commitIds.filter((id) => HASH_ID_RE.test(id)));
      const files = await this.listFilesOf('refs', true);
      const matched = files.filter((f) => {
        const id = filenameToHashId(f.filename);
        return id !== null && wanted.has(id);
      });
      if (matched.length) {
        await this.trashEntries('refs', matched);
        await this.unmarkUploaded(matched.map((f) => `refs:${f.filename}`)).catch(() => {});
      }
    } catch {
      // tip ref pruning is best-effort
    }
  }

  async trashOrArchiveObjects(input: {
    commits?: string[];
    snapshots?: string[];
  }): Promise<{ ok: number; failed: number }> {
    let totalOk = 0;
    let totalFailed = 0;

    const groups: Array<{ subdir: SubdirKind; ids?: string[] }> = [
      { subdir: 'commits', ids: input.commits },
      { subdir: 'snapshots', ids: input.snapshots },
    ];
    for (const group of groups) {
      const wanted = new Set((group.ids ?? []).filter((id) => HASH_ID_RE.test(id)));
      if (!wanted.size) continue;
      const files = await this.listFilesOf(group.subdir, true);
      const matched: WeiyunFileEntry[] = [];
      const matchedIds = new Set<string>();
      for (const f of files) {
        const id = filenameToHashId(f.filename);
        if (id && wanted.has(id) && !matchedIds.has(id)) {
          matchedIds.add(id);
          matched.push(f);
        }
      }
      const alreadyAbsent = wanted.size - matchedIds.size;
      if (matched.length) {
        const res = await this.trashEntries(group.subdir, matched);
        totalOk += res.ok;
        totalFailed += res.failed;
        await this.unmarkUploaded(
          matched.map((f) => `${group.subdir}:${f.filename}`),
        ).catch(() => {});
      }
      totalOk += alreadyAbsent;
    }
    return { ok: totalOk, failed: totalFailed };
  }

  async inspectCounts(): Promise<ObjectCounts> {
    const counts: ObjectCounts = { commits: 0, snapshots: 0, refs: 0 };
    for (const subdir of ['commits', 'snapshots', 'refs'] as const) {
      const files = await this.listFilesOf(subdir, true);
      counts[subdir] = files.filter((f) => filenameToHashId(f.filename) !== null).length;
    }
    return counts;
  }
}

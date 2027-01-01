import type { Commit, Snapshot } from '@bookmark-sync/shared/types';
import { canonicalJson } from '@bookmark-sync/shared/canonical';
import { BridgeRpcError, cleanErrorMessage, ERROR_KINDS } from '../runtime/errors';
import {
  getLocalFolderHandle,
  queryHandlePermission,
} from '../storage/localFolderHandle';
import type { LocalRepoInspectView } from '../protocol';
import type { RepoDescribe, ObjectCounts, RemoteRepoBackend } from './types';
import { idToJsonFilename } from './types';

export type LocalInspectInfo = LocalRepoInspectView;

const HASH_ID_RE = /^[0-9a-f]{64}$/;
const HASH_FILENAME_RE = /^([0-9a-f]{64})\.json$/;
const REPO_MAGIC = 'bookmark-sync-repo';
const REPO_FORMAT_VERSION = 1;
const SUBDIR_NAMES = ['commits', 'snapshots', 'refs'] as const;

type RepoSubdir = (typeof SUBDIR_NAMES)[number];

interface RepoFormatMeta {
  magic: string;
  version: number;
  repoId: string;
  createdAt?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorName(err: unknown): string {
  return err && typeof err === 'object' && typeof (err as { name?: unknown }).name === 'string'
    ? ((err as { name: string }).name)
    : '';
}

function isNotFound(err: unknown): boolean {
  return errorName(err) === 'NotFoundError';
}

function isRetriableWriteError(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NoModificationAllowedError' || name === 'InvalidStateError';
}

function isFolderMissingError(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NotFoundError' || name === 'InvalidStateError';
}

function parseRepoFormat(text: string | null): RepoFormatMeta | null {
  if (!text) return null;
  try {
    const data = JSON.parse(text) as Partial<RepoFormatMeta> | null;
    if (
      data &&
      typeof data === 'object' &&
      data.magic === REPO_MAGIC &&
      data.version === REPO_FORMAT_VERSION &&
      typeof data.repoId === 'string' &&
      Boolean(data.repoId)
    ) {
      return data as RepoFormatMeta;
    }
    return null;
  } catch {
    return null;
  }
}

function emptyInspectView(): LocalRepoInspectView {
  return {
    exists: false,
    initialized: false,
    repoId: null,
    writable: false,
    commitCount: 0,
    snapshotCount: 0,
    refCount: 0,
  };
}

async function readTextFile(
  dir: FileSystemDirectoryHandle,
  name: string,
): Promise<string | null> {
  try {
    const fh = await dir.getFileHandle(name);
    const file = await fh.getFile();
    return await file.text();
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function writeTextAtomic(
  dir: FileSystemDirectoryHandle,
  name: string,
  text: string,
): Promise<void> {
  const existing = await readTextFile(dir, name).catch(() => null);
  if (existing === text) return;

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) {
      await sleep(150 * attempt);
      const current = await readTextFile(dir, name).catch(() => null);
      if (current === text) return;
    }

    try {
      const fh = await dir.getFileHandle(name, { create: true });
      const writer = await fh.createWritable();
      try {
        await writer.write(text);
        await writer.close();
      } catch (writeErr) {
        try {
          await writer.abort();
        } catch {
          // ignore abort cleanup failure
        }
        throw writeErr;
      }
      const verify = await readTextFile(dir, name);
      if (verify === text) return;
      if (attempt === 4) {
        throw new BridgeRpcError('本地仓库文件写入后校验不一致', ERROR_KINDS.localError);
      }
    } catch (err) {
      if (err instanceof Error && err.message === '本地仓库文件写入后校验不一致') throw err;
      if (isRetriableWriteError(err) && attempt < 4) continue;
      throw normalizeLocalFsError(err, `写入本地仓库文件 ${name} 失败`);
    }
  }
}

function normalizeLocalFsError(err: unknown, prefix: string): BridgeRpcError {
  if (err instanceof BridgeRpcError) return err;
  const name = errorName(err);
  const msg = cleanErrorMessage(err instanceof Error ? err.message : String(err ?? ''), '未知错误');
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new BridgeRpcError('本地同步文件夹读写权限未授予或已被收回', ERROR_KINDS.folderPermissionNeeded);
  }
  if (isFolderMissingError(err)) {
    return new BridgeRpcError('本地同步文件夹不存在或已被移动/删除', ERROR_KINDS.folderMissing);
  }
  if (name === 'TypeMismatchError') {
    return new BridgeRpcError(`${prefix}：目标路径被同名文件占用`, ERROR_KINDS.localError);
  }
  return new BridgeRpcError(`${prefix}：${msg}`, ERROR_KINDS.localError);
}

async function ensureSubDir(
  root: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemDirectoryHandle> {
  try {
    return await root.getDirectoryHandle(name, { create: true });
  } catch (err) {
    throw normalizeLocalFsError(err, `打开或创建本地目录 ${name} 失败`);
  }
}

async function listIdsInDir(
  root: FileSystemDirectoryHandle,
  subName: RepoSubdir,
  createIfMissing = false,
): Promise<string[]> {
  let sub: FileSystemDirectoryHandle;
  try {
    sub = createIfMissing
      ? await root.getDirectoryHandle(subName, { create: true })
      : await root.getDirectoryHandle(subName);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw normalizeLocalFsError(err, `读取本地目录 ${subName} 失败`);
  }

  const ids: string[] = [];
  const iterable = sub as unknown as {
    entries?: () => AsyncIterable<[string, FileSystemHandle]>;
    [Symbol.asyncIterator]?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
    values?: () => AsyncIterable<FileSystemHandle>;
  };

  try {
    if (typeof iterable.entries === 'function') {
      for await (const [name, handle] of iterable.entries.call(sub)) {
        const kind = (handle as FileSystemHandle | undefined)?.kind;
        if (kind === 'file' && typeof name === 'string') {
          const m = HASH_FILENAME_RE.exec(name);
          if (m) ids.push(m[1]);
        }
      }
    } else if (typeof iterable[Symbol.asyncIterator] === 'function') {
      const seq = sub as unknown as AsyncIterable<[string, FileSystemHandle]>;
      for await (const [name, handle] of seq) {
        if (handle?.kind === 'file' && typeof name === 'string') {
          const m = HASH_FILENAME_RE.exec(name);
          if (m) ids.push(m[1]);
        }
      }
    }
  } catch (err) {
    throw normalizeLocalFsError(err, `枚举本地目录 ${subName} 失败`);
  }

  return Array.from(new Set(ids)).sort();
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx]);
    }
  };
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return out;
}

async function inspectHandle(
  handle: FileSystemDirectoryHandle | null,
): Promise<LocalRepoInspectView> {
  if (!handle) return emptyInspectView();

  const perm = await queryHandlePermission(handle);
  let meta: RepoFormatMeta | null = null;
  try {
    meta = parseRepoFormat(await readTextFile(handle, 'format.json'));
  } catch {
    meta = null;
  }

  const countOf = async (sub: RepoSubdir): Promise<number> => {
    try {
      const ids = await listIdsInDir(handle, sub, false);
      return ids.length;
    } catch {
      return 0;
    }
  };

  const [commitCount, snapshotCount, refCount] = await Promise.all([
    countOf('commits'),
    countOf('snapshots'),
    countOf('refs'),
  ]);

  return {
    exists: true,
    initialized: Boolean(meta),
    repoId: meta?.repoId ?? null,
    writable: perm === 'granted',
    commitCount,
    snapshotCount,
    refCount,
  };
}

function formatArchiveStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

export async function inspectRepoDir(_repoDir?: string): Promise<LocalRepoInspectView> {
  const handle = await getLocalFolderHandle();
  return inspectHandle(handle);
}

export class LocalFileRepoBackend implements RemoteRepoBackend {
  readonly kind = 'local-file' as const;
  readonly repoDir: string;
  private expectedRepoId: string | null;
  repoId: string | null = null;

  constructor(repoDir?: string, expectedRepoId: string | null = null) {
    this.repoDir = (repoDir ?? '').trim();
    this.expectedRepoId = expectedRepoId;
  }

  static async inspectRepoDir(repoDir?: string): Promise<LocalRepoInspectView> {
    return inspectRepoDir(repoDir);
  }

  async inspectLocal(): Promise<LocalRepoInspectView> {
    const handle = await getLocalFolderHandle();
    return inspectHandle(handle);
  }

  private async requireHandle(): Promise<FileSystemDirectoryHandle> {
    const handle = await getLocalFolderHandle();
    if (!handle) {
      throw new BridgeRpcError(
        '尚未选择本地同步文件夹，请在设置页点击选择文件夹',
        ERROR_KINDS.needsFolderSelection,
      );
    }
    const perm = await queryHandlePermission(handle);
    if (perm !== 'granted') {
      throw new BridgeRpcError(
        '本地同步文件夹读写权限未授予，请点击授权文件夹访问按钮授权',
        ERROR_KINDS.folderPermissionNeeded,
      );
    }
    return handle;
  }

  async ensureReady(): Promise<RepoDescribe> {
    const root = await this.requireHandle();

    try {
      let meta = parseRepoFormat(await readTextFile(root, 'format.json'));
      if (!meta) {
        const existingText = await readTextFile(root, 'format.json');
        if (existingText !== null) {
          throw new BridgeRpcError('本地仓库 format.json 格式无效或版本不受支持', ERROR_KINDS.localError);
        }
        await ensureSubDir(root, 'commits');
        await ensureSubDir(root, 'snapshots');
        await ensureSubDir(root, 'refs');

        const candidate: RepoFormatMeta = {
          magic: REPO_MAGIC,
          version: REPO_FORMAT_VERSION,
          repoId: crypto.randomUUID(),
          createdAt: Date.now(),
        };
        await writeTextAtomic(root, 'format.json', JSON.stringify(candidate));
        const afterText = await readTextFile(root, 'format.json');
        meta = parseRepoFormat(afterText);
        if (!meta) {
          throw new BridgeRpcError('本地仓库初始化后未能读取有效的 format.json', ERROR_KINDS.localError);
        }
      }

      const repoId = meta.repoId;
      if (this.expectedRepoId && this.expectedRepoId !== repoId) {
        throw new BridgeRpcError(
          `本地仓库 ID 与预期绑定不一致（预期 ${this.expectedRepoId}，实际 ${repoId}）`,
          'repo-mismatch',
        );
      }

      await Promise.all(SUBDIR_NAMES.map((name) => ensureSubDir(root, name)));
      this.repoId = repoId;
      const folderName = root.name || this.repoDir || '已选目录';
      return {
        kind: 'local-file',
        locationLabel: `本地文件夹：${folderName}`,
        repoId,
      };
    } catch (err) {
      if (err instanceof BridgeRpcError) throw err;
      throw normalizeLocalFsError(err, '初始化本地仓库失败');
    }
  }

  private async requireSubDir(subName: RepoSubdir): Promise<FileSystemDirectoryHandle> {
    await this.ensureReady();
    const root = await this.requireHandle();
    return ensureSubDir(root, subName);
  }

  private async listObjectIds(subName: RepoSubdir): Promise<string[]> {
    const root = await this.requireHandle();
    try {
      return await listIdsInDir(root, subName, false);
    } catch (err) {
      throw normalizeLocalFsError(err, `读取本地 ${subName} 列表失败`);
    }
  }

  listRefIds(): Promise<string[]> {
    return this.listObjectIds('refs');
  }

  listCommitIds(): Promise<string[]> {
    return this.listObjectIds('commits');
  }

  async fetchCommits(ids: string[]): Promise<{ commits: Commit[]; missingIds: string[]; errors: string[] }> {
    const commits: Commit[] = [];
    const missingIds: string[] = [];
    const errors: string[] = [];
    const unique = Array.from(new Set(ids));
    const validIds: string[] = [];
    for (const id of unique) {
      if (HASH_ID_RE.test(id)) validIds.push(id);
      else missingIds.push(id);
    }
    if (!validIds.length) return { commits, missingIds, errors };

    const root = await this.requireHandle();
    const dir = await ensureSubDir(root, 'commits');

    for (let start = 0; start < validIds.length; start += 60) {
      const slice = validIds.slice(start, start + 60);
      const texts = await mapWithConcurrency(slice, 20, async (id) => {
        try {
          return { id, text: await readTextFile(dir, idToJsonFilename(id)), err: null as string | null };
        } catch (err) {
          return { id, text: null, err: cleanErrorMessage(err instanceof Error ? err.message : String(err)) };
        }
      });
      for (const item of texts) {
        if (item.text === null || item.text === undefined) {
          missingIds.push(item.id);
          if (item.err) errors.push(`本地提交 ${item.id} 读取失败：${item.err}`);
          continue;
        }
        try {
          const parsed = JSON.parse(item.text) as Commit;
          if (!parsed || typeof parsed !== 'object') throw new Error('不是 JSON 对象');
          commits.push(parsed);
        } catch (err) {
          missingIds.push(item.id);
          errors.push(`本地提交 ${item.id} 解析失败：${cleanErrorMessage(err instanceof Error ? err.message : String(err))}`);
        }
      }
    }
    return { commits, missingIds, errors };
  }

  async fetchSnapshot(treeHash: string): Promise<Snapshot | null> {
    if (!HASH_ID_RE.test(treeHash)) return null;
    const root = await this.requireHandle();
    const dir = await ensureSubDir(root, 'snapshots');
    const text = await readTextFile(dir, idToJsonFilename(treeHash));
    if (text === null || text === undefined) return null;
    return JSON.parse(text) as Snapshot;
  }

  async writeSnapshot(snapshot: Snapshot, treeHash: string): Promise<void> {
    if (!HASH_ID_RE.test(treeHash)) {
      throw new BridgeRpcError('快照哈希格式无效', ERROR_KINDS.badRequest);
    }
    const dir = await this.requireSubDir('snapshots');
    await writeTextAtomic(dir, idToJsonFilename(treeHash), canonicalJson(snapshot));
  }

  async writeCommit(commit: Commit): Promise<void> {
    if (!commit || !HASH_ID_RE.test(commit.id)) {
      throw new BridgeRpcError('提交 ID 格式无效', ERROR_KINDS.badRequest);
    }
    const dir = await this.requireSubDir('commits');
    await writeTextAtomic(dir, idToJsonFilename(commit.id), canonicalJson(commit));
  }

  async putTipRef(commitId: string): Promise<void> {
    if (!HASH_ID_RE.test(commitId)) {
      throw new BridgeRpcError('引用提交 ID 格式无效', ERROR_KINDS.badRequest);
    }
    const dir = await this.requireSubDir('refs');
    await writeTextAtomic(dir, idToJsonFilename(commitId), canonicalJson({ commitId }));
  }

  private async archiveEntries(
    items: Array<{ sub: RepoSubdir; name: string }>,
  ): Promise<{ moved: number; missing: number; failed: number }> {
    let moved = 0;
    let missing = 0;
    let failed = 0;
    if (!items.length) return { moved, missing, failed };

    const root = await this.requireHandle();
    let stampDir: FileSystemDirectoryHandle | null = null;

    for (const item of items) {
      try {
        let srcSub: FileSystemDirectoryHandle;
        try {
          srcSub = await root.getDirectoryHandle(item.sub);
        } catch (err) {
          if (isNotFound(err)) {
            missing += 1;
            continue;
          }
          throw err;
        }
        const text = await readTextFile(srcSub, item.name);
        if (text === null) {
          missing += 1;
          continue;
        }

        if (!stampDir) {
          const base = await ensureSubDir(root, '_archive');
          stampDir = await base.getDirectoryHandle(formatArchiveStamp(new Date()), { create: true });
        }
        const dstSub = await stampDir.getDirectoryHandle(item.sub, { create: true });

        let dstName = item.name;
        const stem = item.name.slice(0, -5);
        for (let seq = 1; ; seq++) {
          const existing = await readTextFile(dstSub, dstName);
          if (existing === null || existing === text) break;
          dstName = `${stem}_${seq}.json`;
        }

        await writeTextAtomic(dstSub, dstName, text);
        await srcSub.removeEntry(item.name).catch(() => {});
        moved += 1;
      } catch {
        failed += 1;
      }
    }
    return { moved, missing, failed };
  }

  async pruneTipRefs(commitIds: string[]): Promise<void> {
    if (!commitIds.length) return;
    try {
      const valid = Array.from(new Set(commitIds)).filter((id) => HASH_ID_RE.test(id));
      for (let i = 0; i < valid.length; i += 200) {
        const batch = valid.slice(i, i + 200).map((id) => ({
          sub: 'refs' as const,
          name: idToJsonFilename(id),
        }));
        await this.archiveEntries(batch);
      }
    } catch {
      // tip ref pruning is best-effort
    }
  }

  async trashOrArchiveObjects(input: {
    commits?: string[];
    snapshots?: string[];
  }): Promise<{ ok: number; failed: number }> {
    let ok = 0;
    let failed = 0;
    const groups: Array<{ sub: RepoSubdir; list?: string[] }> = [
      { sub: 'commits', list: input.commits },
      { sub: 'snapshots', list: input.snapshots },
    ];
    for (const group of groups) {
      const list = Array.from(new Set(group.list ?? [])).filter((id) => HASH_ID_RE.test(id));
      for (let i = 0; i < list.length; i += 200) {
        const batch = list.slice(i, i + 200).map((id) => ({
          sub: group.sub,
          name: idToJsonFilename(id),
        }));
        try {
          const res = await this.archiveEntries(batch);
          ok += res.moved + res.missing;
          failed += res.failed;
        } catch {
          failed += batch.length;
        }
      }
    }
    return { ok, failed };
  }

  async inspectCounts(): Promise<ObjectCounts> {
    const info = await this.inspectLocal();
    return {
      commits: info.commitCount || 0,
      snapshots: info.snapshotCount || 0,
      refs: info.refCount || 0,
    };
  }
}

export { LocalFileRepoBackend as LocalFolderRepoBackend };

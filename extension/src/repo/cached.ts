import type { Commit, Snapshot } from '@bookmark-sync/shared/types';
import { CommitSchema, SnapshotSchema } from '@bookmark-sync/shared/types';
import { computeCommitId, computeTreeHash } from '@bookmark-sync/shared/canonical';
import {
  getCachedCommit,
  getCachedCommits,
  getAllCachedCommits as getAllCachedCommitsFromDb,
  putCachedCommits,
  getCachedSnapshot,
  putCachedSnapshot,
  saveResolutions,
} from '../storage/db';
import type { RemoteRepoBackend, RepoDescribe, ObjectCounts } from './types';

export class CachedRepo {
  public readonly inner: RemoteRepoBackend;
  readonly kind: 'local-file' | 'weiyun';
  describe: RepoDescribe | null = null;

  constructor(inner: RemoteRepoBackend) {
    this.inner = inner;
    this.kind = inner.kind;
  }

  async ensureReady(): Promise<RepoDescribe> {
    if (this.describe) return this.describe;
    const describe = await this.inner.ensureReady();
    this.describe = describe;
    return describe;
  }

  listRefIds(forceFresh = false): Promise<string[]> {
    const fn = this.inner.listRefIds as (forceFresh?: boolean) => Promise<string[]>;
    return fn.call(this.inner, forceFresh);
  }

  listCommitIds(): Promise<string[]> {
    return this.inner.listCommitIds();
  }

  inspectCounts(): Promise<ObjectCounts> {
    return this.inner.inspectCounts();
  }

  async getCommit(id: string): Promise<Commit | undefined> {
    const local = await getCachedCommit(id);
    if (local) return local;
    const res = await this.ensureCommits([id]);
    return res.commits.get(id);
  }

  getAllCachedCommits(): Promise<Map<string, Commit>> {
    return getAllCachedCommitsFromDb();
  }

  async ensureCommits(
    ids: string[],
  ): Promise<{ commits: Map<string, Commit>; missingIds: string[]; errors: string[] }> {
    const uniqueIds = Array.from(new Set(ids));
    const out = await getCachedCommits(uniqueIds);
    const errors: string[] = [];
    const missing = uniqueIds.filter((id) => !out.has(id));

    if (missing.length > 0) {
      const fetched = await this.inner.fetchCommits(missing);
      for (const e of fetched.errors ?? []) errors.push(e);

      const validCommits: Commit[] = [];
      const allResolutions = new Map<string, NonNullable<Commit['resolutions']>[number]>();

      for (const raw of fetched.commits ?? []) {
        const parsed = CommitSchema.safeParse(raw);
        if (!parsed.success) {
          errors.push(`提交 ${String(raw?.id ?? '(unknown)')} 结构校验失败`);
          continue;
        }
        const commit = parsed.data;
        if (computeCommitId(commit) !== commit.id) {
          errors.push(`提交 ${commit.id} 内容哈希校验失败`);
          continue;
        }
        validCommits.push(commit);
        if (!out.has(commit.id)) out.set(commit.id, commit);
        for (const r of commit.resolutions ?? []) {
          const prev = allResolutions.get(r.conflictFingerprint);
          if (!prev || r.resolvedAt >= prev.resolvedAt) allResolutions.set(r.conflictFingerprint, r);
        }
      }
      if (validCommits.length > 0) {
        await putCachedCommits(validCommits);
      }
      if (allResolutions.size > 0) {
        await saveResolutions(Array.from(allResolutions.values()));
      }
    }

    const missingIds = uniqueIds.filter((id) => !out.has(id));
    return { commits: out, missingIds, errors };
  }

  async readSnapshot(treeHash: string): Promise<Snapshot | null> {
    const cached = await getCachedSnapshot(treeHash);
    if (cached !== undefined) return cached;

    const snapshot = await this.inner.fetchSnapshot(treeHash);
    if (snapshot === null) return null;

    const parsed = SnapshotSchema.safeParse(snapshot);
    if (!parsed.success) {
      throw new Error(`快照结构校验失败（${treeHash}）`);
    }
    if (computeTreeHash(parsed.data) !== treeHash) {
      throw new Error('快照内容哈希校验失败');
    }
    await putCachedSnapshot(treeHash, parsed.data);
    return parsed.data;
  }

  async writeSnapshot(snapshot: Snapshot): Promise<string> {
    const treeHash = computeTreeHash(snapshot);
    await this.inner.writeSnapshot(snapshot, treeHash);
    await putCachedSnapshot(treeHash, snapshot);
    return treeHash;
  }

  async writeCommit(commit: Commit): Promise<void> {
    await this.inner.writeCommit(commit);
    await putCachedCommits([commit]);
    await saveResolutions(commit.resolutions ?? []);
  }

  putTipRef(commitId: string): Promise<void> {
    return this.inner.putTipRef(commitId);
  }

  pruneTipRefs(ids: string[]): Promise<void> {
    return this.inner.pruneTipRefs(ids);
  }

  trashOrArchiveObjects(input: {
    commits?: string[];
    snapshots?: string[];
  }): Promise<{ ok: number; failed: number }> {
    return this.inner.trashOrArchiveObjects(input);
  }
}

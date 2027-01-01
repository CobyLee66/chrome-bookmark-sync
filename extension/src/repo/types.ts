import type { Commit, Snapshot } from '@bookmark-sync/shared/types';

export interface RepoDescribe {
  kind: 'local-file' | 'weiyun';
  locationLabel: string;
  repoId: string;
}

export interface ObjectCounts {
  commits: number;
  snapshots: number;
  refs: number;
}

export interface RemoteRepoBackend {
  readonly kind: 'local-file' | 'weiyun';
  ensureReady(): Promise<RepoDescribe>;
  listRefIds(): Promise<string[]>;
  listCommitIds(): Promise<string[]>;
  fetchCommits(ids: string[]): Promise<{ commits: Commit[]; missingIds: string[]; errors: string[] }>;
  fetchSnapshot(treeHash: string): Promise<Snapshot | null>;
  writeSnapshot(snapshot: Snapshot, treeHash: string): Promise<void>;
  writeCommit(commit: Commit): Promise<void>;
  putTipRef(commitId: string): Promise<void>;
  pruneTipRefs(commitIds: string[]): Promise<void>;
  trashOrArchiveObjects(input: {
    commits?: string[];
    snapshots?: string[];
  }): Promise<{ ok: number; failed: number }>;
  inspectCounts(): Promise<ObjectCounts>;
}

export function idToJsonFilename(id: string): string {
  return `${id}.json`;
}

export function filenameToHashId(name: string): string | null {
  const m = /^([0-9a-f]{64})\.json$/.exec(name);
  return m ? m[1] : null;
}

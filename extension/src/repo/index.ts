import type { Settings } from '../storage/settings';
import type { RemoteRepoBackend } from './types';
import { LocalFileRepoBackend } from './localFile';
import { WeiyunRepoBackend } from './weiyun';

export function createRepoBackend(settings: Settings): RemoteRepoBackend {
  if (settings.backendType === 'weiyun') {
    return new WeiyunRepoBackend(
      settings.weiyunToken,
      settings.weiyunCloudPath,
      settings.weiyunEndpoint || undefined,
      settings.weiyunBinding,
    );
  }
  return new LocalFileRepoBackend(settings.localRepoDir, settings.localRepoId);
}

export { CachedRepo } from './cached';
export { LocalFileRepoBackend, LocalFolderRepoBackend } from './localFile';
export { WeiyunRepoBackend } from './weiyun';
export type { RemoteRepoBackend, RepoDescribe, ObjectCounts } from './types';

import { describe, expect, it } from 'vitest';
import {
  errorMentionsFolderPermission,
  getActiveRepoId,
  isLocalFolderSelectionMissing,
  needsLocalFolderPermissionGrant,
} from './utils';

describe('getActiveRepoId', () => {
  it('微云后端只返回微云绑定 repoId，绝不显示残留的本地 localRepoId', () => {
    expect(
      getActiveRepoId({
        backendType: 'weiyun',
        localRepoId: '81715fd9-old-local',
        weiyunBinding: { repoId: 'a10d2316-weiyun-repo' },
      }),
    ).toBe('a10d2316-weiyun-repo');
  });

  it('微云后端未绑定时即使残留 localRepoId 也返回 null', () => {
    expect(
      getActiveRepoId({ backendType: 'weiyun', localRepoId: '81715fd9-old-local', weiyunBinding: null }),
    ).toBeNull();
  });

  it('本地文件夹后端返回 localRepoId，忽略微云绑定', () => {
    expect(
      getActiveRepoId({
        backendType: 'local-file',
        localRepoId: '81715fd9-local',
        weiyunBinding: { repoId: 'a10d2316-weiyun' },
      }),
    ).toBe('81715fd9-local');
    expect(getActiveRepoId({ backendType: 'local-file', localRepoId: null })).toBeNull();
  });
});

describe('local folder permission banner predicates', () => {
  it('未选择本地文件夹（无句柄 folderPermission=none）时不显示待授权，只算缺少文件夹', () => {
    const input = {
      backendType: 'local-file',
      localRepoDir: '',
      folderPermission: 'none' as const,
    };
    expect(isLocalFolderSelectionMissing(input.backendType, input.localRepoDir, input.folderPermission)).toBe(true);
    expect(needsLocalFolderPermissionGrant(input)).toBe(false);
  });

  it('未选择本地文件夹但残留 folder-permission 历史报错时也不显示待授权', () => {
    for (const extra of [
      { lastErrorKind: 'folder-permission-needed', lastError: null },
      { lastErrorKind: 'local-error', lastError: '本地同步文件夹读写权限未授予或已被收回' },
      { lastErrorKind: 'local-error', lastError: 'folder-permission-needed' },
    ]) {
      const input = { backendType: 'local-file', localRepoDir: '', folderPermission: 'none' as const, ...extra };
      expect(needsLocalFolderPermissionGrant(input)).toBe(false);
      expect(isLocalFolderSelectionMissing(input.backendType, input.localRepoDir, input.folderPermission)).toBe(true);
    }
  });

  it('有 localRepoDir 但句柄已丢失（folderPermission=none）时按缺少文件夹处理而不是可授权', () => {
    const input = { backendType: 'local-file', localRepoDir: '仓库目录', folderPermission: 'none' as const };
    expect(isLocalFolderSelectionMissing(input.backendType, input.localRepoDir, input.folderPermission)).toBe(true);
    expect(needsLocalFolderPermissionGrant(input)).toBe(false);
  });

  it('已绑定句柄但权限为 prompt / denied 时显示可生效的待授权区域，且不显示缺少文件夹区域', () => {
    for (const perm of ['prompt', 'denied'] as const) {
      const input = { backendType: 'local-file', localRepoDir: '仓库目录', folderPermission: perm };
      expect(isLocalFolderSelectionMissing(input.backendType, input.localRepoDir, perm)).toBe(false);
      expect(needsLocalFolderPermissionGrant(input)).toBe(true);
    }
  });

  it('已绑定且已授权时两个提示都不显示', () => {
    const input = { backendType: 'local-file', localRepoDir: '仓库目录', folderPermission: 'granted' as const };
    expect(isLocalFolderSelectionMissing(input.backendType, input.localRepoDir, input.folderPermission)).toBe(false);
    expect(needsLocalFolderPermissionGrant(input)).toBe(false);
  });

  it('微云后端不触发本地文件夹相关提示', () => {
    expect(isLocalFolderSelectionMissing('weiyun', '', undefined)).toBe(false);
    expect(
      needsLocalFolderPermissionGrant({
        backendType: 'weiyun',
        localRepoDir: '',
        folderPermission: undefined,
        lastErrorKind: 'folder-permission-needed',
      }),
    ).toBe(false);
  });

  it('errorMentionsFolderPermission 只匹配权限相关文件夹错误', () => {
    expect(errorMentionsFolderPermission('本地同步文件夹读写权限未授予')).toBe(true);
    expect(errorMentionsFolderPermission('folder-permission-needed')).toBe(true);
    expect(errorMentionsFolderPermission('微云额度已用完')).toBe(false);
    expect(errorMentionsFolderPermission(null)).toBe(false);
  });
});

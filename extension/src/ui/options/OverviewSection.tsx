import { useState } from 'react';
import { sendUi } from '../../protocol';
import type { ViewState } from '../../protocol';
import { Badge, Banner, Spinner } from '../components';
import { formatTime, getActiveRepoId, isLocalFolderSelectionMissing, openExtensionPage } from '../utils';

export function OverviewSection(props: {
  state: ViewState;
  onRefreshState: () => Promise<void>;
  onNavigate: (hash: string) => void;
}) {
  const { state, onRefreshState, onNavigate } = props;
  const [refreshing, setRefreshing] = useState(false);
  const [dismissingError, setDismissingError] = useState(false);
  const isLocalBackend = state.settings.backendType === 'local-file';
  const localFolderMissing = isLocalFolderSelectionMissing(
    state.settings.backendType,
    state.settings.localRepoDir,
    state.env.folderPermission,
  );
  const activeRepoId = getActiveRepoId(state.settings);
  const hasBaseline = state.branch.baseCommitIds.length > 0;
  const noBaselineYet =
    !hasBaseline && (state.localCounts.bookmarks + state.localCounts.folders > 0);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshState();
    } finally {
      setRefreshing(false);
    }
  };

  const handleDismissError = async () => {
    if (dismissingError) return;
    setDismissingError(true);
    try {
      await sendUi({ type: 'sync.dismissError' });
      await onRefreshState();
    } catch {
      // Next state refresh will reconcile the banner if dismiss failed.
    } finally {
      setDismissingError(false);
    }
  };

  return (
    <section id="overview" className="card section-card">
      <div className="section-card-header">
        <div>
          <h2 className="section-card-title">状态总览</h2>
          <p className="section-card-desc">运行方式、仓库后端、本地未推送差异与冲突的实时状态。</p>
        </div>
        <div className="btn-group">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? <Spinner size="sm" /> : null}
            {refreshing ? '刷新中…' : '刷新状态'}
          </button>
        </div>
      </div>
      <div className="section-card-body">
        <div className="stat-grid-4">
          <div className="card stat-tile">
            <div className="stat-tile-label">运行方式</div>
            <div className="stat-tile-value" style={{ fontSize: '16px' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <span className="dot dot-success" />
                内置运行（无需安装外部程序）
              </span>
            </div>
            <div className="text-xs text-secondary">
              书签读写、版本合并与微云/本地目录访问都在扩展内完成
            </div>
            {state.settings.backendType === 'local-file' ? (
              <div className="text-xs text-secondary" style={{ marginTop: '4px' }}>
                本地目录授权状态：
                <Badge tone={localFolderMissing ? 'neutral' : state.env.folderPermission === 'granted' ? 'success' : 'warning'}>
                  {localFolderMissing ? '未选择' : state.env.folderPermission === 'granted' ? '已授权' : '待授权'}
                </Badge>
              </div>
            ) : null}
          </div>

          <div className="card stat-tile">
            <div className="stat-tile-label">后端仓库</div>
            <div className="stat-tile-value" style={{ fontSize: '20px' }}>
              {state.settings.backendType === 'weiyun' ? '腾讯微云' : '本地文件夹'}
            </div>
            <div className="text-xs text-secondary truncate" title={state.backendSummary}>
              {state.backendSummary}
            </div>
          </div>

          <div className="card stat-tile">
            <div className="stat-tile-label">未推送差异数</div>
            <div className="stat-tile-value">{noBaselineYet ? '—' : state.branch.localBranchDiffItems}</div>
            <div className="text-xs text-secondary">
              {noBaselineYet
                ? '尚未建立共同基线（未完成接入）'
                : `本机书签 ${state.localCounts.bookmarks} · 文件夹 ${state.localCounts.folders}`}
            </div>
          </div>

          <div className="card stat-tile">
            <div className="stat-tile-label">待处理冲突数</div>
            <div className="stat-tile-value" style={state.conflicts.count > 0 ? { color: 'var(--danger)' } : undefined}>
              {state.conflicts.count}
            </div>
            <div className="text-xs text-secondary">
              {state.conflicts.count > 0 ? '需要人工选择合并方案' : '当前无待解决分歧'}
            </div>
          </div>
        </div>

        {isLocalBackend &&
        !localFolderMissing &&
        state.env.folderPermission &&
        state.env.folderPermission !== 'granted' ? (
          <Banner
            tone="warning"
            title="本地同步文件夹待授权"
            actions={
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => onNavigate('#repo')}
              >
                去仓库配置授权
              </button>
            }
          >
            浏览器尚未授予当前扩展对本地同步文件夹的读写权限，请到「仓库配置」点击「授权文件夹访问」。
          </Banner>
        ) : null}

        {state.sync.lastError ? (
          <Banner
            tone={
              state.sync.lastErrorKind === 'credential-expired' ||
              state.sync.lastErrorKind === 'rate-limited'
                ? 'warning'
                : 'danger'
            }
            title={
              state.sync.lastErrorKind === 'credential-expired'
                ? '微云凭证已失效'
                : state.sync.lastErrorKind === 'rate-limited'
                  ? '微云请求频率超限（已临时暂停自动同步）'
                  : '最近同步失败'
            }
            onClose={() => void handleDismissError()}
            actions={
              state.sync.lastErrorKind === 'credential-expired' ? (
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => onNavigate('#repo')}
                >
                  去更新微云 Key
                </button>
              ) : undefined
            }
          >
            {state.sync.lastError}
          </Banner>
        ) : null}

        {state.conflicts.count > 0 ? (
          <Banner
            tone="danger"
            title={`有 ${state.conflicts.count} 项书签冲突待处理`}
            actions={
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => openExtensionPage('conflicts.html')}
              >
                打开冲突处理页
              </button>
            }
          >
            其它账号正在等待本次合并结果。处理完成后会自动写回仓库，其它账号无需重复解决。
          </Banner>
        ) : null}

        {state.sync.needsOnboarding || state.sync.lastReport?.status === 'needs-onboarding' ? (
          <Banner
            tone="info"
            title="需要完成首次接入"
            actions={
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => onNavigate('#onboarding')}
              >
                打开首次接入向导
              </button>
            }
          >
            远端仓库已有历史，请选择以远端为主、以本机为准或智能合并。
          </Banner>
        ) : null}

        <div className="text-xs text-secondary" title={activeRepoId ?? undefined}>
          上次成功同步：{formatTime(state.sync.lastSyncAt)}
          {activeRepoId
            ? ` · 当前仓库 ID（${state.settings.backendType === 'weiyun' ? '微云' : '本地'}）：${activeRepoId.slice(0, 8)}`
            : ''}
        </div>
      </div>
    </section>
  );
}

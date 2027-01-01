import { useCallback, useEffect, useRef, useState } from 'react';
import { sendUi } from '../../protocol';
import type { ViewState } from '../../protocol';
import type { SyncReport } from '../../storage/db';
import { requestFolderPermission } from '../../storage/localFolderHandle';
import { Badge, Banner, Spinner } from '../components';
import {
  downloadTextFile,
  errorMentionsFolderPermission,
  formatTime,
  getErrorMessage,
  isLocalFolderSelectionMissing,
  needsLocalFolderPermissionGrant,
  openExtensionPage,
  reportTone,
  shortHash,
} from '../utils';
import type { ReportTone } from '../utils';

interface Notice {
  tone: ReportTone;
  text: string;
}

export function PopupApp() {
  const [state, setState] = useState<ViewState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmReport, setConfirmReport] = useState<SyncReport | null>(null);
  const [busy, setBusy] = useState<'sync' | 'export' | null>(null);
  const [permBusy, setPermBusy] = useState(false);
  const [exported, setExported] = useState(false);
  const fetchingRef = useRef(false);
  const exportTimerRef = useRef<number | null>(null);

  const loadState = useCallback(async () => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      const next = await sendUi({ type: 'state.get' });
      setState(next);
      setStateError(null);
    } catch (e) {
      setStateError(getErrorMessage(e, '无法获取同步状态'));
    } finally {
      fetchingRef.current = false;
    }
  }, []);

  useEffect(() => {
    void loadState();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadState();
      }
    }, 4000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadState();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      if (exportTimerRef.current !== null) window.clearTimeout(exportTimerRef.current);
    };
  }, [loadState]);

  const applySyncReport = (report: SyncReport) => {
    if (report.status === 'needs-confirm') {
      setConfirmReport(report);
      setNotice(null);
      return;
    }
    setConfirmReport(null);
    if (report.status === 'error') {
      setNotice(null);
      return;
    }
    setNotice({ tone: reportTone(report.status), text: report.message || '同步完成' });
  };

  const dismissSyncError = () => {
    setState((prev) =>
      prev ? { ...prev, sync: { ...prev.sync, lastError: null, lastErrorKind: null } } : prev,
    );
    void sendUi({ type: 'sync.dismissError' }).catch(() => {});
  };

  const runSync = async (confirmLargeDelete: boolean) => {
    setBusy('sync');
    setActionError(null);
    try {
      const report = await sendUi(
        confirmLargeDelete
          ? { type: 'sync.now', confirmLargeDelete: true }
          : { type: 'sync.now' },
      );
      applySyncReport(report);
    } catch (e) {
      setConfirmReport(null);
      setActionError(getErrorMessage(e, '同步失败'));
    } finally {
      setBusy(null);
      await loadState();
    }
  };

  const handleGrantFolderPermission = async () => {
    setPermBusy(true);
    setActionError(null);
    try {
      const perm = await requestFolderPermission();
      if (perm === 'granted') {
        const report = await sendUi({ type: 'sync.now' });
        applySyncReport(report);
      } else {
        setNotice({
          tone: 'warning',
          text: '本地文件夹读写权限尚未授予，请在浏览器提示中点击允许，或到设置页重新选择本地文件夹。',
        });
      }
    } catch (e) {
      setActionError(getErrorMessage(e, '授权本地文件夹访问失败'));
    } finally {
      setPermBusy(false);
      await loadState();
    }
  };

  const handleExport = async () => {
    setBusy('export');
    setActionError(null);
    try {
      const { html, filename } = await sendUi({ type: 'backup.exportHtml' });
      downloadTextFile(filename, html, 'text/html;charset=utf-8');
      setExported(true);
      if (exportTimerRef.current !== null) window.clearTimeout(exportTimerRef.current);
      exportTimerRef.current = window.setTimeout(() => setExported(false), 2000);
    } catch (e) {
      setActionError(getErrorMessage(e, '导出备份失败'));
    } finally {
      setBusy(null);
    }
  };

  const openOptions = (hash = '') => {
    openExtensionPage('options.html', hash);
    window.close();
  };

  const openConflicts = () => {
    openExtensionPage('conflicts.html');
    window.close();
  };

  const syncing = busy === 'sync' || Boolean(state?.sync.inProgress);
  const baseHashes = state?.branch.baseCommitIds ?? [];
  const needsOnboarding =
    Boolean(state?.sync.needsOnboarding) || state?.sync.lastReport?.status === 'needs-onboarding';
  const isLocalBackend = state?.settings.backendType === 'local-file';
  const lastErrorMentionsFolderPermission = errorMentionsFolderPermission(state?.sync.lastError);
  const missingLocalFolder = state
    ? isLocalFolderSelectionMissing(
        state.settings.backendType,
        state.settings.localRepoDir,
        state.env.folderPermission,
      )
    : false;
  const needsFolderPermissionGrant = state
    ? needsLocalFolderPermissionGrant({
        backendType: state.settings.backendType,
        localRepoDir: state.settings.localRepoDir,
        folderPermission: state.env.folderPermission,
        lastErrorKind: state.sync.lastErrorKind,
        lastError: state.sync.lastError,
      })
    : false;

  return (
    <div className="popup-shell">
      <header className="popup-header">
        <div className="popup-brand">
          <img className="popup-logo" src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
          <h1 className="popup-title">多账号书签同步</h1>
        </div>
        {state ? (
          isLocalBackend && missingLocalFolder ? (
            <Badge tone="neutral">
              <span className="dot dot-muted" />
              本地文件夹
            </Badge>
          ) : (
            <Badge tone="success">
              <span className="dot dot-success" />
              {state.settings.backendType === 'weiyun' ? '微云直连' : '本地文件夹'}
            </Badge>
          )
        ) : (
          <Badge tone="neutral">加载中…</Badge>
        )}
      </header>

      {stateError ? (
        <Banner tone="danger" title="无法连接扩展后台" onClose={() => setStateError(null)}>
          {stateError}
        </Banner>
      ) : null}

      {actionError ? (
        <Banner tone="danger" title="操作未完成" onClose={() => setActionError(null)}>
          {actionError}
        </Banner>
      ) : null}

      <section className="card popup-status-card" aria-label="同步状态概览">
        {state ? (
          <>
            <div className="kv-row">
              <span className="kv-label">当前身份</span>
              <span className="kv-value" title={state.settings.profileLabel}>
                {state.settings.profileLabel}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">后端</span>
              <span className="kv-value" title={state.backendSummary}>
                {state.backendSummary}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">基线 commit</span>
              <span
                className="kv-value mono"
                title={baseHashes.length ? baseHashes.join(', ') : undefined}
              >
                {baseHashes.length > 0
                  ? baseHashes
                      .slice(0, 2)
                      .map((h) => shortHash(h, 8))
                      .join(' / ')
                  : '未初始化'}
              </span>
            </div>
            <div className="popup-stats">
              <div className="popup-stat">
                <span className="popup-stat-label">待处理冲突</span>
                <span
                  className="popup-stat-value"
                  style={
                    state.conflicts.count > 0
                      ? { color: 'var(--danger)', fontWeight: 700 }
                      : undefined
                  }
                >
                  {state.conflicts.count}
                </span>
              </div>
              <div className="popup-stat">
                <span className="popup-stat-label">本地未同步项</span>
                <span className="popup-stat-value">{state.branch.localBranchDiffItems}</span>
              </div>
              <div className="popup-stat">
                <span className="popup-stat-label">上次成功同步</span>
                <span className="popup-stat-value text-xs" title={formatTime(state.sync.lastSyncAt)}>
                  {formatTime(state.sync.lastSyncAt)}
                </span>
              </div>
            </div>
          </>
        ) : (
          <div className="loading-inline">
            <Spinner size="sm" />
            正在加载状态…
          </div>
        )}
      </section>

      {state?.sync.lastError ? (
        <Banner
          tone={
            state.sync.lastErrorKind === 'credential-expired' ||
            state.sync.lastErrorKind === 'rate-limited' ||
            state.sync.lastErrorKind === 'folder-permission-needed' ||
            lastErrorMentionsFolderPermission
              ? 'warning'
              : 'danger'
          }
          title="最近同步异常"
          onClose={dismissSyncError}
          actions={
            state.sync.lastErrorKind === 'credential-expired' ? (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => openOptions('#repo')}
              >
                去更新微云 Key
              </button>
            ) : undefined
          }
        >
          <div>{state.sync.lastError}</div>
          <div style={{ marginTop: 4, fontSize: 12, opacity: 0.85 }}>
            {state.sync.lastReport
              ? `本次失败时间：${formatTime(state.sync.lastReport.finishedAt ?? null)} · 不影响上次成功同步时间`
              : '本次同步未成功，未改动上次成功同步时间'}
          </div>
        </Banner>
      ) : null}

      {state && needsFolderPermissionGrant ? (
        <Banner
          tone="warning"
          title="本地文件夹待授权"
          actions={
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={permBusy || syncing}
              onClick={() => void handleGrantFolderPermission()}
            >
              {permBusy ? <Spinner size="sm" /> : null}
              {permBusy ? '正在授权…' : '授权本地文件夹访问'}
            </button>
          }
        >
          当前配置文件的本地同步文件夹尚未授予读写权限。点击下方按钮授权后会立即重试同步。
        </Banner>
      ) : null}

      {state && missingLocalFolder ? (
        <Banner
          tone="info"
          title="尚未选择本地同步文件夹"
          actions={
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => openOptions('#repo')}
            >
              去设置页选择本地文件夹
            </button>
          }
        >
          当前 Chrome 配置文件还没有绑定本地文件夹，请到设置页点击「选择本地仓库文件夹」并选中与其它账号相同的目录。
        </Banner>
      ) : null}

      {state && needsOnboarding ? (
        <Banner
          tone="info"
          title="首次接入仓库"
          actions={
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => openOptions('#onboarding')}
            >
              打开首次接入向导
            </button>
          }
        >
          远端仓库已有历史，首次加入需选择接入方式。
        </Banner>
      ) : null}

      {state && state.conflicts.count > 0 ? (
        <Banner
          tone="warning"
          title={`有 ${state.conflicts.count} 项书签冲突待你决定，其它账号正等待统一结果`}
          actions={
            <button type="button" className="btn btn-sm btn-primary" onClick={openConflicts}>
              立即处理冲突
            </button>
          }
        />
      ) : null}

      <div className="popup-actions">
        <button
          type="button"
          className="btn btn-primary btn-block"
          disabled={syncing}
          onClick={() => void runSync(false)}
        >
          {syncing ? <Spinner size="sm" /> : null}
          {syncing ? '同步中…' : '立即同步'}
        </button>

        {confirmReport ? (
          <div className="banner banner-warning" role="alert">
            <div className="banner-content">
              <div className="banner-title">需要确认大额删除</div>
              <div className="banner-body">{confirmReport.needsConfirmReason || confirmReport.message}</div>
              <div className="btn-group" style={{ marginTop: '4px' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={syncing}
                  onClick={() => void runSync(true)}
                >
                  确认执行删除并同步
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={syncing}
                  onClick={() => setConfirmReport(null)}
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {state && state.conflicts.count > 0 ? (
          <button type="button" className="btn btn-danger btn-block" onClick={openConflicts}>
            处理冲突 ({state.conflicts.count})
          </button>
        ) : null}

        <div className="btn-grid-2">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => openOptions()}
          >
            设置与历史
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy !== null}
            onClick={() => void handleExport()}
          >
            {busy === 'export' ? <Spinner size="sm" /> : null}
            {exported ? '已导出 ✓' : busy === 'export' ? '导出中…' : '导出 HTML 备份'}
          </button>
        </div>

        {notice ? (
          <Banner tone={notice.tone} onClose={() => setNotice(null)}>
            {notice.text}
          </Banner>
        ) : null}
      </div>
    </div>
  );
}

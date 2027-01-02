import { useCallback, useEffect, useRef, useState } from 'react';
import { sendUi } from '../../protocol';
import type { HistoryItem, ViewState } from '../../protocol';
import { Badge, Banner, Spinner } from '../components';
import { formatTime, getErrorMessage, openExtensionPage } from '../utils';
import { NoticeBanner, noticeFromReport } from './NoticeBanner';
import type { NoticeState } from './NoticeBanner';
import { OverviewSection } from './OverviewSection';
import { RepoSection } from './RepoSection';
import { OnboardingSection } from './OnboardingSection';
import { PrefsSection } from './PrefsSection';
import { HistorySection } from './HistorySection';
import { BackupSection } from './BackupSection';
import { MaintenanceSection } from './MaintenanceSection';

const NAV_ITEMS = [
  { hash: '#overview', label: '状态总览' },
  { hash: '#repo', label: '仓库配置' },
  { hash: '#onboarding', label: '首次接入向导' },
  { hash: '#prefs', label: '同步与合并偏好' },
  { hash: '#history', label: '提交历史' },
  { hash: '#backup', label: '备份与恢复' },
  { hash: '#maintenance', label: '高级维护' },
];

export function OptionsApp() {
  const [state, setState] = useState<ViewState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryItem[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyLocalOnly, setHistoryLocalOnly] = useState(true);
  const [activeHash, setActiveHash] = useState(() => window.location.hash || '#overview');
  const [syncBusy, setSyncBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [topNotice, setTopNotice] = useState<NoticeState | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const refreshState = useCallback(async () => {
    try {
      const next = await sendUi({ type: 'state.get' });
      setState(next);
      setStateError(null);
    } catch (e) {
      setStateError(getErrorMessage(e, '无法加载同步状态'));
    }
  }, []);

  const loadLocalHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const list = await sendUi({ type: 'history.list', limit: 80, localOnly: true });
      setHistory(list);
      setHistoryLocalOnly(true);
      setHistoryError(null);
    } catch (e) {
      setHistory(null);
      setHistoryLocalOnly(true);
      setHistoryError(getErrorMessage(e, '加载本地提交缓存失败'));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const loadRemoteHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const list = await sendUi({ type: 'history.list', limit: 80, localOnly: false });
      setHistory(list);
      setHistoryLocalOnly(false);
      setHistoryError(null);
    } catch (e) {
      setHistoryError(getErrorMessage(e, '刷新远端提交历史失败'));
      try {
        const localList = await sendUi({ type: 'history.list', limit: 80, localOnly: true });
        setHistory((prev) => (prev && prev.length > 0 ? prev : localList));
      } catch {
        setHistory((prev) => prev ?? []);
      }
      setHistoryLocalOnly(true);
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const flashSection = useCallback((hash: string) => {
    const id = hash.replace(/^#/, '');
    const el = document.getElementById(id);
    if (!el) return;
    document.querySelectorAll('.section-highlight').forEach((node) => {
      node.classList.remove('section-highlight');
    });
    el.classList.add('section-highlight');
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      el.classList.remove('section-highlight');
    }, 2600);
  }, []);

  const scrollToHash = useCallback(
    (hash: string) => {
      setActiveHash(hash);
      const id = hash.replace(/^#/, '');
      window.setTimeout(() => {
        const el = document.getElementById(id);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        flashSection(hash);
      }, 40);
    },
    [flashSection],
  );

  const navigateTo = useCallback(
    (hash: string) => {
      window.history.replaceState(null, '', hash);
      scrollToHash(hash);
    },
    [scrollToHash],
  );

  useEffect(() => {
    void refreshState();
    const initialHash = window.location.hash;
    if (initialHash) {
      window.setTimeout(() => {
        scrollToHash(initialHash);
      }, 120);
    }
    const onHashChange = () => {
      const h = window.location.hash || '#overview';
      setActiveHash(h);
      flashSection(h);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, [refreshState, scrollToHash, flashSection]);

  const baseCommitKey = state?.branch.baseCommitIds.join(',') ?? '';

  useEffect(() => {
    void loadLocalHistory();
  }, [
    baseCommitKey,
    state?.sync.lastReport?.commitId,
    state?.settings.backendType,
    state?.settings.localRepoId,
    state?.settings.weiyunBinding?.repoId,
    loadLocalHistory,
  ]);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      const el = document.activeElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
      void refreshState();
    };
    const timer = window.setInterval(tick, 5000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refreshState]);

  const runSync = async (confirmLargeDelete: boolean) => {
    setSyncBusy(true);
    try {
      const report = await sendUi(
        confirmLargeDelete
          ? { type: 'sync.now', confirmLargeDelete: true }
          : { type: 'sync.now' },
      );
      if (report.status === 'error') {
        setTopNotice(null);
      } else {
        setTopNotice(noticeFromReport(report, confirmLargeDelete ? '确认删除后同步' : '立即同步'));
      }
      await refreshState();
      if (
        report.status === 'pushed' ||
        report.status === 'pulled' ||
        report.status === 'ok' ||
        report.status === 'noop'
      ) {
        void loadLocalHistory();
      }
    } catch (e) {
      setTopNotice({ tone: 'danger', title: '同步失败', text: getErrorMessage(e) });
    } finally {
      setSyncBusy(false);
      void refreshState();
    }
  };

  const handleConfirmDelete = async () => {
    setConfirmBusy(true);
    try {
      await runSync(true);
    } finally {
      setConfirmBusy(false);
    }
  };

  const syncing = syncBusy || Boolean(state?.sync.inProgress);
  const openConflicts = () => openExtensionPage('conflicts.html');

  return (
    <>
      <header className="options-topbar">
        <div className="options-topbar-inner">
          <div className="options-brand">
            <img
              className="options-logo"
              src={chrome.runtime.getURL('icons/icon48.png')}
              alt=""
            />
            <h1 className="options-title">多账号书签同步 · 设置与历史</h1>
            {state ? (
              <>
                <Badge tone="info">{state.settings.profileLabel}</Badge>
                <Badge tone={state.settings.backendType === 'local-file' ? 'success' : 'info'}>
                  {state.settings.backendType === 'local-file' ? '本地文件夹直连' : '微云直连'}
                </Badge>
              </>
            ) : null}
          </div>
          <div className="btn-group">
            <span className="text-xs text-secondary">
              {syncing
                ? '正在同步…'
                : `上次成功同步：${formatTime(state?.sync.lastSyncAt ?? null)}`}
            </span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={syncing}
              onClick={() => void runSync(false)}
            >
              {syncing ? <Spinner size="sm" /> : null}
              {syncing ? '同步中…' : '立即同步'}
            </button>
          </div>
        </div>
      </header>

      <div className="options-layout">
        <nav className="options-nav" aria-label="设置分区导航">
          {NAV_ITEMS.map((item) => (
            <a
              key={item.hash}
              href={item.hash}
              className={activeHash === item.hash ? 'active' : ''}
              onClick={(e) => {
                e.preventDefault();
                navigateTo(item.hash);
              }}
            >
              {item.label}
            </a>
          ))}
        </nav>

        <main className="options-content">
          {stateError ? (
            <Banner
              tone="danger"
              title="无法连接扩展后台"
              actions={
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => void refreshState()}
                >
                  重试
                </button>
              }
            >
              {stateError}
            </Banner>
          ) : null}

          <NoticeBanner
            notice={topNotice}
            onDismiss={() => setTopNotice(null)}
            onNavigate={navigateTo}
            onOpenConflicts={openConflicts}
            onConfirmDelete={() => void handleConfirmDelete()}
            confirmBusy={confirmBusy}
          />

          {state ? (
            <>
              <OverviewSection
                state={state}
                onRefreshState={refreshState}
                onNavigate={navigateTo}
              />
              <RepoSection
                state={state}
                onRefreshState={refreshState}
                onNavigate={navigateTo}
                onOpenConflicts={openConflicts}
              />
              <OnboardingSection
                state={state}
                onRefreshState={refreshState}
                onRefreshHistory={loadLocalHistory}
                onNavigate={navigateTo}
                onOpenConflicts={openConflicts}
              />
              <PrefsSection settings={state.settings} onRefreshState={refreshState} />
              <HistorySection
                items={history}
                loading={historyLoading}
                error={historyError}
                isLocalOnly={historyLocalOnly}
                onRefresh={loadRemoteHistory}
                onDismissError={() => setHistoryError(null)}
                onStateChanged={refreshState}
              />
              <BackupSection
                onStateChanged={refreshState}
                onOpenConflicts={openConflicts}
                onNavigate={navigateTo}
              />
              <MaintenanceSection activeHash={activeHash} />
            </>
          ) : (
            <div className="card section-card-body" style={{ flexDirection: 'row', alignItems: 'center' }}>
              <Spinner />
              <span className="text-secondary">正在加载扩展设置…</span>
            </div>
          )}
        </main>
      </div>
    </>
  );
}

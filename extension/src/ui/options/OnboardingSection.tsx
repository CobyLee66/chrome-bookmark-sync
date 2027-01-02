import { useCallback, useEffect, useRef, useState } from 'react';
import { sendUi } from '../../protocol';
import type { OnboardingPreview, ViewState } from '../../protocol';
import { Badge, Banner, SectionCard, Spinner } from '../components';
import { downloadTextFile, getErrorMessage, shortHash } from '../utils';
import { NoticeBanner, noticeFromReport } from './NoticeBanner';
import type { NoticeState } from './NoticeBanner';

type OnboardingMode = OnboardingPreview['recommendedMode'];

const MODES: Array<{
  mode: OnboardingMode;
  title: string;
  scene: string;
  desc: string;
}> = [
  {
    mode: 'remote-wins',
    title: '以远端为主拉取',
    scene: '适合：新设备加入已有同步组，或跟随主仓库',
    desc: '拉取远端全部书签；本机未被同步管理的额外书签会保留并随后合并上传（不会直接清空本机独有书签）。',
  },
  {
    mode: 'local-wins',
    title: '以本机为准',
    scene: '适合：第一次把本机建为主仓库',
    desc: '把本机当前书签作为新主干版本推到仓库；其它账号同步时会按三方规则拉取。',
  },
  {
    mode: 'smart-merge',
    title: '智能合并',
    scene: '适合：两个独立书签库初次合并成并集（不同步删除！）',
    desc: '按目录结构对齐同名文件夹、按规范化 URL 合并匹配书签，只做并集保留、不会删除书签：远端有而本机没有的书签会被保留并拉回本机。本机刚删过的书签若远端还有，用智能合并不会传播删除，请先建立共同基线后用右上角「立即同步」。',
  },
];

export function OnboardingSection(props: {
  state: ViewState;
  onRefreshState: () => Promise<void>;
  onRefreshHistory: () => Promise<void>;
  onNavigate: (hash: string) => void;
  onOpenConflicts: () => void;
}) {
  const { state, onRefreshState, onRefreshHistory, onNavigate, onOpenConflicts } = props;
  const [preview, setPreview] = useState<OnboardingPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [runningMode, setRunningMode] = useState<OnboardingMode | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const seqRef = useRef(0);

  const loadPreview = useCallback(async (localOnly = false) => {
    const seq = ++seqRef.current;
    setPreviewLoading(true);
    try {
      const res = await sendUi(
        localOnly ? { type: 'onboarding.preview', localOnly: true } : { type: 'onboarding.preview' },
      );
      if (seq === seqRef.current) {
        setPreview(res);
        setPreviewError(null);
      }
    } catch (e) {
      if (seq === seqRef.current) setPreviewError(getErrorMessage(e, '无法获取首次接入预览'));
    } finally {
      if (seq === seqRef.current) setPreviewLoading(false);
    }
  }, []);

  const previewDepsKey = [
    state.settings.backendType,
    state.settings.localRepoDir,
    state.settings.localRepoId ?? '',
    state.settings.weiyunCloudPath,
    state.settings.weiyunBinding?.repoId ?? '',
    state.branch.baseCommitIds.join(','),
    state.sync.needsOnboarding ? 1 : 0,
  ].join('|');

  useEffect(() => {
    void loadPreview(true);
  }, [previewDepsKey, loadPreview]);

  const handleBackup = async () => {
    setBackingUp(true);
    try {
      const { html, filename } = await sendUi({ type: 'backup.exportHtml' });
      downloadTextFile(filename, html, 'text/html;charset=utf-8');
      setNotice({ tone: 'success', text: '已下载当前书签的 HTML 备份文件，可随时导入浏览器恢复。' });
    } catch (e) {
      setNotice({ tone: 'danger', title: '下载备份失败', text: getErrorMessage(e) });
    } finally {
      setBackingUp(false);
    }
  };

  const handleRun = async (mode: OnboardingMode) => {
    if (mode === 'local-wins') {
      const ok = window.confirm(
        '确定要以本机当前书签为准生成新主干并推送到仓库吗？\n\n远端原有主干历史仍保留在版本记录中，但主干指向将以本机为准。建议先点击上方“先下载本机当前书签 HTML 备份”。',
      );
      if (!ok) return;
    }
    setRunningMode(mode);
    setNotice(null);
    try {
      const report = await sendUi({ type: 'onboarding.run', mode });
      setNotice(noticeFromReport(report, '首次接入执行结果'));
      if (report.status === 'needs-confirm' && report.needsConfirmReason) {
        setNotice({
          tone: 'warning',
          text: report.needsConfirmReason,
          action: 'confirm-delete',
        });
      }
    } catch (e) {
      setNotice({ tone: 'danger', title: '首次接入失败', text: getErrorMessage(e) });
    } finally {
      setRunningMode(null);
      await Promise.allSettled([onRefreshState(), onRefreshHistory(), loadPreview(true)]);
    }
  };

  const [confirmBusy, setConfirmBusy] = useState(false);
  const handleConfirmDelete = async () => {
    setConfirmBusy(true);
    try {
      const report = await sendUi({ type: 'sync.now', confirmLargeDelete: true });
      setNotice(noticeFromReport(report));
    } catch (e) {
      setNotice({ tone: 'danger', text: getErrorMessage(e) });
    } finally {
      setConfirmBusy(false);
      await Promise.allSettled([onRefreshState(), onRefreshHistory(), loadPreview(true)]);
    }
  };

  const repoConfigured = Boolean(preview?.localRepoConfigured);

  return (
    <SectionCard
      id="onboarding"
      title="首次接入向导"
      description="当仓库已有其它账号的历史，或需要决定本机与远端初始合并方式时使用。"
      actions={
        <button
          type="button"
          className="btn btn-secondary"
          disabled={previewLoading}
          onClick={() => void loadPreview(false)}
        >
          {previewLoading ? <Spinner size="sm" /> : null}
          刷新预览
        </button>
      }
    >
      {previewError ? (
        <Banner tone="warning" title="加载接入预览失败" onClose={() => setPreviewError(null)}>
          {previewError}
        </Banner>
      ) : null}

      {preview?.remoteError ? (
        <Banner tone="danger" title="读取远端仓库失败（远端统计暂不可用）">
          {preview.remoteError}
        </Banner>
      ) : null}

      {preview?.needsOnboarding ? (
        <Banner tone="warning" title="远端仓库已有历史，请选择初次接入策略">
          {preview.reason || '远端已有历史，请选择接入方式后再开始同步。'}
        </Banner>
      ) : null}

      <Banner tone="info" title="日常增删改请点右上角「立即同步」">
        只有完成首次接入、建立共同基线后的「立即同步」才会按三方合并传播删除（一端删除、另一端未改则同步删除）。
        本向导仅用于首次加入仓库；其中「智能合并」只做并集合并，不会把本地删除上传到仓库。
      </Banner>

      {!repoConfigured && !previewLoading ? (
        <Banner
          tone="info"
          title="尚未绑定可用仓库"
          actions={
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => onNavigate('#repo')}
            >
              去配置仓库
            </button>
          }
        >
          请先在上方配置并绑定仓库，再执行首次接入。
        </Banner>
      ) : null}

      <div className="compare-grid">
        <div className="compare-col">
          <h3 className="compare-col-title">本机当前书签</h3>
          <div className="compare-metrics">
            <div className="metric-box">
              <div className="metric-num">{preview ? preview.localBookmarkCount : '—'}</div>
              <div className="metric-label">书签数</div>
            </div>
            <div className="metric-box">
              <div className="metric-num">{preview ? preview.localFolderCount : '—'}</div>
              <div className="metric-label">文件夹数</div>
            </div>
          </div>
        </div>
        <div className="compare-col">
          <h3 className="compare-col-title">远端仓库历史</h3>
          <div className="compare-metrics">
            <div className="metric-box">
              <div className="metric-num">
                {preview && preview.remoteLoaded !== false && !preview.remoteError
                  ? preview.remoteBookmarkCount
                  : '—'}
              </div>
              <div className="metric-label">书签数</div>
            </div>
            <div className="metric-box">
              <div className="metric-num">
                {preview && preview.remoteLoaded !== false && !preview.remoteError
                  ? preview.remoteFolderCount
                  : '—'}
              </div>
              <div className="metric-label">文件夹数</div>
            </div>
            <div className="metric-box">
              <div className="metric-num">
                {preview && preview.remoteLoaded !== false && !preview.remoteError
                  ? preview.remoteCommitCount
                  : '—'}
              </div>
              <div className="metric-label">Commit 数</div>
            </div>
            <div className="metric-box">
              <div className="metric-num">
                {preview && preview.remoteLoaded !== false && !preview.remoteError
                  ? preview.remoteTipCount
                  : '—'}
              </div>
              <div className="metric-label">分支 Tip 数</div>
            </div>
          </div>
          {preview && preview.remoteLoaded === false && !preview.remoteError && repoConfigured ? (
            <div className="text-xs text-secondary" style={{ marginTop: '4px' }}>
              远端统计尚未加载（本机预览不消耗微云请求），点「刷新预览」读取
            </div>
          ) : null}
          {preview?.repoId ? (
            <div className="text-xs text-secondary mono" title={preview.repoId}>
              远端 repoId：{shortHash(preview.repoId, 12)}
            </div>
          ) : null}
        </div>
      </div>

      <div className="card" style={{ padding: '12px 16px', background: 'var(--warning-bg)', borderColor: '#fde68a' }}>
        <div className="btn-group" style={{ justifyContent: 'space-between' }}>
          <span className="text-sm" style={{ color: '#78350f' }}>
            执行首次接入前，建议先下载一份本机当前书签备份以防万一（随时可点，无需执行向导）。
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={backingUp || runningMode !== null}
            onClick={() => void handleBackup()}
          >
            {backingUp ? <Spinner size="sm" /> : null}
            先下载本机当前书签 HTML 备份
          </button>
        </div>
      </div>

      <div className="mode-grid">
        {MODES.map((m) => {
          const hasRemoteError = Boolean(preview?.remoteError);
          const remoteReady = Boolean(
            preview && preview.remoteLoaded !== false && !preview.remoteError,
          );
          const recommended = Boolean(
            remoteReady &&
              preview &&
              (preview.needsOnboarding || preview.remoteTipCount === 0) &&
              preview.recommendedMode === m.mode,
          );
          return (
            <div key={m.mode} className={`mode-card${recommended ? ' mode-recommended' : ''}`}>
              <h3 className="mode-card-title">
                {m.title}
                {recommended ? <Badge tone="info">推荐</Badge> : null}
              </h3>
              <p className="text-xs fw-medium mb-0 text-secondary">{m.scene}</p>
              <p className="mode-card-desc">{m.desc}</p>
              <div className="mode-card-actions">
                <button
                  type="button"
                  className={`btn btn-block ${recommended || m.mode === 'remote-wins' ? 'btn-primary' : 'btn-secondary'}`}
                  disabled={!repoConfigured || runningMode !== null || hasRemoteError}
                  title={
                    hasRemoteError
                      ? '远端仓库读取失败，请先解决连接或限流问题再执行接入'
                      : !repoConfigured
                        ? '请先在上方配置并绑定仓库'
                        : undefined
                  }
                  onClick={() => void handleRun(m.mode)}
                >
                  {runningMode === m.mode ? <Spinner size="sm" /> : null}
                  {runningMode === m.mode ? '正在执行…' : `执行${m.title}`}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <NoticeBanner
        notice={notice}
        onDismiss={() => setNotice(null)}
        onNavigate={onNavigate}
        onOpenConflicts={onOpenConflicts}
        onConfirmDelete={() => void handleConfirmDelete()}
        confirmBusy={confirmBusy}
      />
    </SectionCard>
  );
}

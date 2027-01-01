import { useEffect, useRef, useState } from 'react';
import { sendUi } from '../../protocol';
import type { LocalRepoInspectView, ViewState, WeiyunTestView } from '../../protocol';
import type { SyncReport } from '../../storage/db';
import {
  clearLocalFolderHandle,
  getLocalFolderHandle,
  queryFolderPermission,
  requestFolderPermission,
  setLocalFolderHandle,
} from '../../storage/localFolderHandle';
import type {
  FolderPermissionState,
  PermissionCapableHandle,
} from '../../storage/localFolderHandle';
import { Badge, Banner, Field, SectionCard, Spinner } from '../components';
import { getErrorKind, getErrorMessage, shortHash } from '../utils';
import { NoticeBanner, noticeFromReport } from './NoticeBanner';
import type { NoticeState } from './NoticeBanner';

type BusyAction =
  | 'pick'
  | 'grant-perm'
  | 'inspect'
  | 'clear-local'
  | 'test-weiyun'
  | 'bind-weiyun'
  | 'enable-weiyun'
  | 'confirm-delete'
  | null;

function actionForReport(status: SyncReport['status']): NoticeState['action'] | undefined {
  if (status === 'needs-onboarding') return 'onboarding';
  if (status === 'conflict') return 'conflicts';
  if (status === 'needs-confirm') return 'confirm-delete';
  if (status === 'not-configured') return 'repo';
  return undefined;
}

export function RepoSection(props: {
  state: ViewState;
  onRefreshState: () => Promise<void>;
  onNavigate: (hash: string) => void;
  onOpenConflicts: () => void;
}) {
  const { state, onRefreshState, onNavigate, onOpenConflicts } = props;
  const { settings } = state;

  const [panel, setPanel] = useState<'local-file' | 'weiyun'>(settings.backendType);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);

  const [folderName, setFolderName] = useState(settings.localRepoDir);
  const [hasStoredHandle, setHasStoredHandle] = useState(false);
  const [permState, setPermState] = useState<FolderPermissionState>(
    state.env.folderPermission ?? 'none',
  );
  const [inspection, setInspection] = useState<LocalRepoInspectView | null>(null);

  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [cloudPath, setCloudPath] = useState(settings.weiyunCloudPath);
  const [testResult, setTestResult] = useState<WeiyunTestView | null>(null);
  const tokenInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const handle = await getLocalFolderHandle();
        const perm = await queryFolderPermission();
        if (cancelled) return;
        setHasStoredHandle(Boolean(handle));
        if (handle?.name) setFolderName(handle.name);
        setPermState(perm);
      } catch {
        // 读取本地句柄失败时保留设置中记录的文件夹名称
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [settings.localRepoDir, state.env.folderPermission]);

  const displayFolderName = folderName || settings.localRepoDir;
  const hasFolderBinding = hasStoredHandle || Boolean(displayFolderName);
  const permissionGranted = permState === 'granted';

  const showReportNotice = (report: SyncReport, baseText: string) => {
    const base = noticeFromReport(report);
    const prefix = baseText ? `${baseText.replace(/[。\s]+$/, '')}。` : '';
    const extra =
      report.status === 'needs-onboarding'
        ? ' 请前往下方「首次接入向导」选择首次接入方式。'
        : report.status === 'needs-confirm' && report.needsConfirmReason
          ? ` ${report.needsConfirmReason}`
          : '';
    const okStatuses: SyncReport['status'][] = ['ok', 'pushed', 'pulled', 'noop'];
    setNotice({
      tone: okStatuses.includes(report.status) ? 'success' : base.tone,
      text: `${prefix}${report.message || base.text}${extra}`,
      action: actionForReport(report.status),
    });
  };

  const handleConfirmDelete = async () => {
    setBusy('confirm-delete');
    try {
      const report = await sendUi({ type: 'sync.now', confirmLargeDelete: true });
      showReportNotice(report, '已确认执行同步');
      await onRefreshState();
    } catch (e) {
      setNotice({ tone: 'danger', text: getErrorMessage(e, '确认同步失败') });
    } finally {
      setBusy(null);
    }
  };

  const bindLocalAndSync = async (label: string) => {
    const res = await sendUi({ type: 'repo.bindLocal', repoDir: label });
    setFolderName(label);
    await onRefreshState();
    const base = `已${res.created ? '初始化并' : ''}绑定本地文件夹「${label}」（repoId: ${shortHash(res.repoId, 8)}）`;
    try {
      const report = await sendUi({ type: 'sync.now' });
      showReportNotice(report, base);
    } catch (syncErr) {
      setNotice({
        tone: 'warning',
        title: '本地文件夹已绑定，但自动同步失败',
        text: `${base}。自动触发同步失败：${getErrorMessage(syncErr)}`,
      });
    }
  };

  const handlePickAndBindLocal = async () => {
    setBusy('pick');
    setNotice(null);
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker?: (opts?: {
            mode?: 'read' | 'readwrite';
          }) => Promise<FileSystemDirectoryHandle>;
        }
      ).showDirectoryPicker;
      if (!picker) {
        throw new Error('当前 Chrome 不支持本地文件夹直接访问 API，请使用较新版本 Chrome。');
      }
      const handle = await picker.call(window, { mode: 'readwrite' });
      await setLocalFolderHandle(handle);
      setFolderName(handle.name);
      setHasStoredHandle(true);
      setInspection(null);

      let perm: FolderPermissionState = await queryFolderPermission();
      if (perm !== 'granted') {
        try {
          const cap = handle as unknown as PermissionCapableHandle;
          if (typeof cap.requestPermission === 'function') {
            perm = await cap.requestPermission({ mode: 'readwrite' });
          }
        } catch {
          // 权限弹窗被取消时保持未授权状态，由下方授权按钮继续处理
        }
      }
      setPermState(perm);

      if (perm === 'granted') {
        await bindLocalAndSync(handle.name);
      } else {
        setNotice({
          tone: 'warning',
          title: '已记住所选文件夹，待授权读写权限',
          text: `已选择文件夹「${handle.name}」，但尚未获得读写权限。请点击「授权文件夹访问」并在浏览器提示中允许。`,
        });
      }
    } catch (e) {
      const name =
        e && typeof e === 'object' && 'name' in e
          ? String((e as { name?: unknown }).name)
          : '';
      if (name !== 'AbortError') {
        setNotice({
          tone: 'danger',
          title: '选择或绑定本地文件夹失败',
          text: getErrorMessage(e, '未能完成本地文件夹选择或绑定'),
        });
      }
    } finally {
      setBusy(null);
      await onRefreshState();
    }
  };

  const handleGrantLocalPermission = async () => {
    setBusy('grant-perm');
    setNotice(null);
    try {
      const perm = await requestFolderPermission();
      setPermState(perm);
      if (perm === 'granted') {
        const handle = await getLocalFolderHandle();
        const label = handle?.name || settings.localRepoDir;
        if (!label) {
          throw new Error('未找到已选择的本地文件夹，请先点击「选择本地仓库文件夹」。');
        }
        setHasStoredHandle(true);
        await bindLocalAndSync(label);
      } else {
        setNotice({
          tone: 'warning',
          title: '尚未获得文件夹读写权限',
          text:
            perm === 'none'
              ? '未找到已保存的文件夹句柄，请先点击「选择本地仓库文件夹」选择目录。'
              : '浏览器暂未授予读写权限。请再次点击「授权文件夹访问」并在提示中选择「允许」，或重新选择文件夹。',
        });
      }
    } catch (e) {
      setNotice({ tone: 'danger', title: '授权本地文件夹失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
      await onRefreshState();
    }
  };

  const handleInspect = async () => {
    setBusy('inspect');
    try {
      const res = await sendUi({ type: 'repo.inspectLocal' });
      setInspection(res);
      await onRefreshState();
    } catch (e) {
      setInspection(null);
      setNotice({ tone: 'danger', title: '检查本地仓库状态失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleClearLocalBinding = async () => {
    setBusy('clear-local');
    setNotice(null);
    try {
      await clearLocalFolderHandle();
      await sendUi({
        type: 'settings.update',
        patch: { localRepoDir: '', localRepoId: null },
      });
      setFolderName('');
      setHasStoredHandle(false);
      setPermState('none');
      setInspection(null);
      await onRefreshState();
      setNotice({
        tone: 'info',
        text: '已清除本地文件夹绑定。如需继续本地同步，请重新选择本地仓库文件夹。',
      });
    } catch (e) {
      setNotice({ tone: 'danger', title: '清除本地文件夹绑定失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
      await onRefreshState();
    }
  };

  const handleTestWeiyun = async () => {
    if (!tokenInput.trim() && !settings.hasWeiyunToken) {
      setNotice({ tone: 'warning', text: '请先粘贴微云 API Key 后再测试连接。' });
      tokenInputRef.current?.focus();
      return;
    }
    setBusy('test-weiyun');
    setTestResult(null);
    try {
      const res = await sendUi({
        type: 'repo.testWeiyun',
        token: tokenInput.trim(),
      });
      setTestResult(res);
      if (res.ok) {
        setNotice({
          tone: 'success',
          title: '连接成功',
          text: `连接成功！根目录标识 ${res.rootPdirKey}，Token 指纹前 8 位 ${res.tokenFingerprint.slice(0, 8)}`,
        });
      } else {
        setNotice({
          tone: 'warning',
          title: '连接未成功',
          text: '微云未确认连接成功，请检查 API Key 是否正确或已过期。',
        });
      }
    } catch (e) {
      setNotice({ tone: 'danger', title: '测试连接失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const executeWeiyunBind = async (forceRebind: boolean): Promise<void> => {
    const token = tokenInput.trim();
    const cleanPath = cloudPath.trim() || 'BookmarkSync';

    setBusy('bind-weiyun');
    setNotice(null);
    try {
      const res = await sendUi({
        type: 'repo.bindWeiyun',
        token,
        cloudPath: cleanPath,
        rebind: forceRebind,
      });
      setTokenInput('');
      setTestResult(null);
      await onRefreshState();
      const base = `微云仓库绑定成功（repoId: ${shortHash(res.repoId, 8)}，Token 指纹 ${res.tokenFingerprint.slice(0, 8)}）`;
      setNotice({ tone: 'info', text: `${base}，正在自动同步…` });
      try {
        const report = await sendUi({ type: 'sync.now' });
        showReportNotice(report, base);
      } catch (syncErr) {
        setNotice({
          tone: 'warning',
          text: `${base}。自动同步失败：${getErrorMessage(syncErr)}`,
        });
      }
    } catch (e) {
      const message = getErrorMessage(e);
      if (!forceRebind && getErrorKind(e) === 'repo-mismatch') {
        const ok = window.confirm(
          '绑定校验未通过：\n' +
            message +
            '\n\n如果你确认要改绑到一个新的微云账号或新仓库（已有历史可能被覆盖），点“确定”强制重新绑定；否则点“取消”。',
        );
        if (ok) {
          setBusy(null);
          await executeWeiyunBind(true);
        }
        return;
      }
      setNotice({ tone: 'danger', title: '微云仓库绑定失败', text: message });
    } finally {
      setBusy(null);
    }
  };

  const handleWeiyunBind = async () => {
    const token = tokenInput.trim();
    const cleanPath = cloudPath.trim() || 'BookmarkSync';

    if (!token) {
      if (!settings.hasWeiyunToken) {
        setNotice({ tone: 'warning', text: '请先粘贴微云 API Key 后再点击绑定。' });
        tokenInputRef.current?.focus();
        return;
      }
      if (!settings.weiyunBinding || cleanPath !== settings.weiyunCloudPath) {
        setNotice({
          tone: 'warning',
          text: '已保存过 Token，变更目录重新绑定请粘贴一次 API Key 确认（防止串号）。若只想切换启用已有绑定，请先将云端同步目录恢复为已保存值。',
        });
        return;
      }
      setBusy('enable-weiyun');
      setNotice(null);
      try {
        await sendUi({ type: 'settings.update', patch: { backendType: 'weiyun' } });
        await onRefreshState();
        setNotice({ tone: 'success', text: '已启用现有微云仓库绑定（目录与已存 Token 均未变更）。' });
      } catch (e) {
        setNotice({ tone: 'danger', title: '启用微云仓库失败', text: getErrorMessage(e) });
      } finally {
        setBusy(null);
      }
      return;
    }

    await executeWeiyunBind(false);
  };

  const isWorking = busy !== null;

  return (
    <SectionCard
      id="repo"
      title="仓库配置"
      description={`选择同步后端仓库。当前启用：${settings.backendType === 'weiyun' ? '腾讯微云仓库' : '本地文件夹仓库'}`}
      actions={
        <Badge tone={settings.backendType === 'weiyun' ? 'info' : 'neutral'}>
          当前后端：{settings.backendType === 'weiyun' ? '腾讯微云' : '本地文件夹'}
        </Badge>
      }
    >
      <div className="segmented" role="tablist" aria-label="仓库类型">
        <button
          type="button"
          role="tab"
          aria-selected={panel === 'local-file'}
          className={panel === 'local-file' ? 'active' : ''}
          onClick={() => {
            setPanel('local-file');
            setNotice(null);
          }}
        >
          本地文件夹仓库
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={panel === 'weiyun'}
          className={panel === 'weiyun' ? 'active' : ''}
          onClick={() => {
            setPanel('weiyun');
            setNotice(null);
          }}
        >
          腾讯微云仓库
        </button>
      </div>

      <NoticeBanner
        notice={notice}
        onDismiss={() => setNotice(null)}
        onNavigate={onNavigate}
        onOpenConflicts={onOpenConflicts}
        onConfirmDelete={() => void handleConfirmDelete()}
        confirmBusy={busy === 'confirm-delete'}
      />

      {panel === 'local-file' ? (
        <div className="form-stack">
          <div className="info-box">
            <div style={{ marginBottom: '4px' }}>
              扩展现在直接读写本地文件夹，不需要安装任何本地程序。每个 Chrome 配置文件（每个 Google 账号）各点一次「选择本地文件夹」并选中<strong>同一个本地目录</strong>即可互相同步；跨电脑同步请选择「腾讯微云仓库」。
            </div>
            <div className="text-xs">
              出于浏览器隐私限制，界面只能显示所选文件夹的名称，无法显示完整磁盘路径。
            </div>
          </div>

          {hasFolderBinding && !permissionGranted ? (
            <Banner
              tone="warning"
              title="本地文件夹待授权"
              actions={
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={isWorking}
                  onClick={() => void handleGrantLocalPermission()}
                >
                  {busy === 'grant-perm' ? <Spinner size="sm" /> : null}
                  授权文件夹访问
                </button>
              }
            >
              浏览器尚未授予当前扩展对该文件夹的读写权限（重启浏览器后可能需要重新授权一次）。授权后将自动绑定并立即同步。
            </Banner>
          ) : null}

          <div className="card" style={{ padding: '12px 16px', background: 'var(--surface-subtle)' }}>
            <div className="form-stack" style={{ gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                <span className="text-sm text-secondary">已选文件夹名称</span>
                <span className="text-sm mono fw-medium">{displayFolderName || '尚未选择'}</span>
              </div>
              <div className="btn-group" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <Badge tone={permissionGranted ? 'success' : hasFolderBinding ? 'warning' : 'neutral'}>
                  {permissionGranted ? '权限已授权' : hasFolderBinding ? '待授权' : '未绑定'}
                </Badge>
                {settings.localRepoId ? (
                  <span className="text-xs text-secondary mono" title={settings.localRepoId}>
                    仓库 ID：{shortHash(settings.localRepoId, 8)}
                  </span>
                ) : null}
                {settings.backendType === 'local-file' ? (
                  <span className="text-xs text-secondary">（当前启用后端）</span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="btn-group" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className={
                hasFolderBinding && !permissionGranted ? 'btn btn-secondary' : 'btn btn-primary'
              }
              disabled={isWorking}
              onClick={() => void handlePickAndBindLocal()}
            >
              {busy === 'pick' ? <Spinner size="sm" /> : null}
              {busy === 'pick'
                ? '正在绑定并同步…'
                : hasFolderBinding
                  ? '重新选择文件夹'
                  : '选择本地仓库文件夹'}
            </button>
            {hasFolderBinding && !permissionGranted ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isWorking}
                onClick={() => void handleGrantLocalPermission()}
              >
                {busy === 'grant-perm' ? <Spinner size="sm" /> : null}
                授权文件夹访问
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isWorking}
              onClick={() => void handleInspect()}
            >
              {busy === 'inspect' ? <Spinner size="sm" /> : null}
              检查/刷新本地仓库状态
            </button>
            {hasFolderBinding || settings.localRepoId ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isWorking}
                onClick={() => void handleClearLocalBinding()}
              >
                {busy === 'clear-local' ? <Spinner size="sm" /> : null}
                清除本地文件夹绑定
              </button>
            ) : null}
          </div>

          {inspection ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>检查项</th>
                    <th>结果</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>仓库可访问（exists）</td>
                    <td>
                      <Badge tone={inspection.exists ? 'success' : 'danger'}>
                        {inspection.exists ? '是' : '否'}
                      </Badge>
                    </td>
                  </tr>
                  <tr>
                    <td>已初始化仓库（initialized）</td>
                    <td>
                      <Badge tone={inspection.initialized ? 'success' : 'warning'}>
                        {inspection.initialized ? '是' : '否'}
                      </Badge>
                    </td>
                  </tr>
                  <tr>
                    <td>仓库 ID（repoId）</td>
                    <td className="mono" title={inspection.repoId ?? undefined}>
                      {inspection.repoId ? shortHash(inspection.repoId, 12) : '—'}
                    </td>
                  </tr>
                  <tr>
                    <td>可写入（writable）</td>
                    <td>
                      <Badge tone={inspection.writable ? 'success' : 'danger'}>
                        {inspection.writable ? '是' : '否'}
                      </Badge>
                    </td>
                  </tr>
                  <tr>
                    <td>提交数（commitCount）</td>
                    <td>{inspection.commitCount}</td>
                  </tr>
                  <tr>
                    <td>快照数（snapshotCount）</td>
                    <td>{inspection.snapshotCount}</td>
                  </tr>
                  <tr>
                    <td>引用数（refCount）</td>
                    <td>{inspection.refCount}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      {panel === 'weiyun' ? (
        <div className="form-stack">
          <div className="info-box">
            扩展直接连接微云官方服务，无需安装或启动任何本地程序；API Key 只保存在当前 Chrome 配置文件本机（storage.local），不会同步到其它账号。每个 Chrome 配置文件（各自登录不同 Google 账号）各粘贴一次同一个微云 API Key（使用同一个微云账号）即可共享同一微云仓库。
          </div>

          <div className="card" style={{ padding: '12px', background: 'var(--surface-subtle)' }}>
            <div className="btn-group" style={{ marginBottom: '8px' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => window.open('https://www.weiyun.com/act/openclaw', '_blank', 'noopener')}
              >
                打开微云官方授权页
              </button>
            </div>
            <ol className="text-xs text-secondary" style={{ margin: 0, paddingLeft: '20px', lineHeight: 1.8 }}>
              <li>打开授权页后，使用与团队共享仓库一致的 QQ / 微信账号登录微云。</li>
              <li>在页面中复制你的“API Key”（仅保存在本机 Chrome storage.local）。</li>
              <li>粘贴到下方 API Key 输入框，云端目录保持默认（如 BookmarkSync）即可多账号共享。</li>
            </ol>
          </div>

          <Field
            label="微云 API Key"
            htmlFor="weiyun-token"
            hint={
              settings.hasWeiyunToken
                ? '本机已保存 Token。留空点“测试连接”会测试已保存的 Token。'
                : '尚未保存 Token。首次绑定需要粘贴 API Key。'
            }
          >
            <div className="input-row">
              <input
                ref={tokenInputRef}
                id="weiyun-token"
                className="input input-grow mono"
                type={showToken ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                value={tokenInput}
                placeholder={
                  settings.hasWeiyunToken
                    ? '已保存 Token（留空则保持原 Token；粘贴新值可更换）'
                    : '粘贴微云 API Key'
                }
                onChange={(e) => setTokenInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                aria-label={showToken ? '隐藏 API Key' : '显示 API Key'}
                aria-pressed={showToken}
                onClick={() => setShowToken((v) => !v)}
              >
                {showToken ? '隐藏' : '显示'}
              </button>
            </div>
          </Field>

          <Field
            label="云端同步目录"
            htmlFor="weiyun-cloud-path"
            hint="微云网盘内用于存放同步仓库的目录名称，各账号需保持一致。"
          >
            <input
              id="weiyun-cloud-path"
              className="input"
              type="text"
              value={cloudPath}
              placeholder="BookmarkSync"
              onChange={(e) => setCloudPath(e.target.value)}
            />
          </Field>

          {testResult && testResult.ok ? (
            <Banner tone="success" title="连接测试通过">
              根目录标识：<span className="mono">{testResult.rootPdirKey}</span>，Token 指纹：
              <span className="mono">{testResult.tokenFingerprint}</span>
            </Banner>
          ) : null}

          {settings.weiyunBinding ? (
            <div className="info-box text-xs">
              当前已绑定微云仓库：repoId{' '}
              <span className="mono">{shortHash(settings.weiyunBinding.repoId, 8)}</span>，根目录{' '}
              <span className="mono">{settings.weiyunBinding.rootPdirKey}</span>，Token 指纹{' '}
              <span className="mono">{settings.weiyunBinding.tokenFingerprint.slice(0, 8)}</span>
            </div>
          ) : null}

          <div className="btn-group">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isWorking}
              onClick={() => void handleTestWeiyun()}
            >
              {busy === 'test-weiyun' ? <Spinner size="sm" /> : null}
              测试连接
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={isWorking}
              onClick={() => void handleWeiyunBind()}
            >
              {busy === 'bind-weiyun' || busy === 'enable-weiyun' ? <Spinner size="sm" /> : null}
              绑定并启用微云仓库
            </button>
          </div>
          <p className="text-xs text-secondary mb-0">
            提示：已保存过 Token 且目录未变化时，点击“绑定并启用”会直接启用已有绑定；更换微云账号或目录时请粘贴一次 API Key。仅修改同步偏好请点击下方“同步与合并偏好”的保存按钮。
          </p>
        </div>
      ) : null}
    </SectionCard>
  );
}

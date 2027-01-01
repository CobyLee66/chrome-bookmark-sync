import { useEffect, useState } from 'react';
import { sendUi } from '../../protocol';
import type { CompactSummary } from '../../protocol';
import { Banner, CopyButton, Field, Spinner } from '../components';
import { getErrorMessage } from '../utils';

export function MaintenanceSection(props: { activeHash: string }) {
  const { activeHash } = props;
  const [open, setOpen] = useState(false);
  const [keepDays, setKeepDays] = useState('30');
  const [minKeepCount, setMinKeepCount] = useState('500');
  const [summary, setSummary] = useState<CompactSummary | null>(null);
  const [busy, setBusy] = useState<'preview' | 'apply' | 'diag' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger' | 'info'; text: string } | null>(null);
  const [diagJson, setDiagJson] = useState<string | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);

  useEffect(() => {
    if (activeHash === '#maintenance') setOpen(true);
  }, [activeHash]);

  const runCompact = async (mode: 'preview' | 'apply') => {
    const days = Number(keepDays);
    const minCount = Number(minKeepCount);
    if (!Number.isFinite(days) || days < 0 || !Number.isFinite(minCount) || minCount < 0) {
      setNotice({ tone: 'info', text: '请填写有效的保留天数与最少保留条数（不小于 0）。' });
      return;
    }
    if (mode === 'apply') {
      const ok = window.confirm(
        '确定执行历史整理吗？符合清理条件的旧 commit 与未引用快照会被移入本地 _archive/ 或微云回收站（不会物理彻底删除）。',
      );
      if (!ok) return;
    }
    setBusy(mode);
    setNotice(null);
    try {
      const res = await sendUi({
        type: 'history.compact',
        keepDays: Math.round(days),
        minKeepCount: Math.round(minCount),
        preview: mode === 'preview',
      });
      if (res.preview) {
        setSummary(res.preview);
      }
      if (res.applied) {
        setNotice({
          tone: res.applied.failed > 0 ? 'info' : 'success',
          text: `整理完成：成功归档 ${res.applied.ok} 项，失败 ${res.applied.failed} 项。`,
        });
        if (mode === 'apply') {
          const nextPreview = await sendUi({
            type: 'history.compact',
            keepDays: Math.round(days),
            minKeepCount: Math.round(minCount),
            preview: true,
          });
          if (nextPreview.preview) setSummary(nextPreview.preview);
        }
      } else if (mode === 'preview' && !res.preview) {
        setNotice({ tone: 'info', text: '整理预览已完成，暂无可整理项。' });
      }
    } catch (e) {
      setNotice({ tone: 'danger', text: getErrorMessage(e, '历史整理操作失败') });
    } finally {
      setBusy(null);
    }
  };

  const loadDiagnostics = async () => {
    setBusy('diag');
    setDiagJson(null);
    try {
      const res = await sendUi({ type: 'diagnostics.get' });
      setDiagJson(JSON.stringify(res, null, 2));
    } catch (e) {
      setNotice({ tone: 'danger', text: `加载诊断失败：${getErrorMessage(e)}` });
    } finally {
      setBusy(null);
    }
  };

  return (
    <details
      id="maintenance"
      className="card details-card"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <span>高级维护</span>
        <span className="chevron" aria-hidden="true" />
      </summary>
      <div style={{ padding: '16px 20px 20px' }}>
        <div className="form-stack">
          <div>
            <h3 className="subsection-title">历史整理（清理老旧不可变对象）</h3>
            <p className="section-card-desc" style={{ marginTop: '4px' }}>
              只整理超过保留期且超出最少保留条数的历史 commit 与不再被引用的快照。本地目录会移入{' '}
              <code>_archive/</code> 文件夹，微云会移入微云回收站（<code>delete_completely=false</code>
              ），绝不物理彻底删除，可随时恢复。当前各端本地缓存的基线快照不受影响。
            </p>
          </div>

          {notice ? (
            <Banner tone={notice.tone} onClose={() => setNotice(null)}>
              {notice.text}
            </Banner>
          ) : null}

          <div className="form-grid-2">
            <Field label="保留天数（keepDays）" htmlFor="compact-keep-days">
              <input
                id="compact-keep-days"
                className="input"
                type="number"
                min={0}
                value={keepDays}
                onChange={(e) => setKeepDays(e.target.value)}
              />
            </Field>
            <Field label="最少保留提交数（minKeepCount）" htmlFor="compact-min-keep">
              <input
                id="compact-min-keep"
                className="input"
                type="number"
                min={0}
                value={minKeepCount}
                onChange={(e) => setMinKeepCount(e.target.value)}
              />
            </Field>
          </div>

          <div className="btn-group">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy !== null}
              onClick={() => void runCompact('preview')}
            >
              {busy === 'preview' ? <Spinner size="sm" /> : null}
              预览整理
            </button>
          </div>

          {summary ? (
            <div className="table-wrap">
              <table className="table">
                <tbody>
                  <tr>
                    <td>当前 commit 总数</td>
                    <td>{summary.totalCommits}</td>
                    <td>当前快照总数</td>
                    <td>{summary.totalSnapshots}</td>
                  </tr>
                  <tr>
                    <td>预计保留 commit</td>
                    <td>{summary.keepCommits}</td>
                    <td>保留参数（天数 / 最少条数）</td>
                    <td>
                      {summary.keepDays} 天 / {summary.minKeepCount} 条
                    </td>
                  </tr>
                  <tr>
                    <td>可清理 commit 数</td>
                    <td className={summary.pruneCommits > 0 ? 'text-warning fw-semibold' : ''}>
                      {summary.pruneCommits}
                    </td>
                    <td>可清理快照数</td>
                    <td className={summary.pruneSnapshots > 0 ? 'text-warning fw-semibold' : ''}>
                      {summary.pruneSnapshots}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          ) : null}

          {summary && (summary.pruneCommits > 0 || summary.pruneSnapshots > 0) ? (
            <div className="btn-group">
              <button
                type="button"
                className="btn btn-danger-outline"
                disabled={busy !== null}
                onClick={() => void runCompact('apply')}
              >
                {busy === 'apply' ? <Spinner size="sm" /> : null}
                执行整理（归档 / 移入回收站）
              </button>
            </div>
          ) : null}

          <details className="disclosure" open={diagOpen} onToggle={(e) => setDiagOpen(e.currentTarget.open)}>
            <summary>诊断信息（不含 API Key）</summary>
            <div className="details-body">
              <div className="btn-group">
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={busy !== null}
                  onClick={() => void loadDiagnostics()}
                >
                  {busy === 'diag' ? <Spinner size="sm" /> : null}
                  加载诊断
                </button>
                {diagJson ? <CopyButton text={diagJson} label="复制 JSON" /> : null}
              </div>
              {diagJson ? <pre className="code-pre">{diagJson}</pre> : null}
            </div>
          </details>
        </div>
      </div>
    </details>
  );
}

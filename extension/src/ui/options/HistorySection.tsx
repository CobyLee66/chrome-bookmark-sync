import { useState } from 'react';
import { sendUi } from '../../protocol';
import type { HistoryDiffResult, HistoryItem } from '../../protocol';
import { Badge, Banner, EmptyState, SectionCard, Spinner } from '../components';
import { copyText, formatTime, getErrorMessage, shortHash } from '../utils';
import { NoticeBanner, noticeFromReport } from './NoticeBanner';
import type { NoticeState } from './NoticeBanner';

const DIFF_KIND_META: Record<string, { label: string; tone: 'success' | 'danger' | 'info' | 'warning' }> = {
  added: { label: '新增', tone: 'success' },
  deleted: { label: '删除', tone: 'danger' },
  modified: { label: '修改', tone: 'info' },
  moved: { label: '移动', tone: 'warning' },
};

export function HistorySection(props: {
  items: HistoryItem[] | null;
  loading: boolean;
  error: string | null;
  isLocalOnly?: boolean;
  onRefresh: () => Promise<void>;
  onDismissError?: () => void;
  onStateChanged: () => Promise<void>;
}) {
  const { items, loading, error, isLocalOnly, onRefresh, onDismissError, onStateChanged } = props;
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({});
  const [diffs, setDiffs] = useState<Record<string, HistoryDiffResult>>({});
  const [diffLoading, setDiffLoading] = useState<Record<string, boolean>>({});
  const [diffErrors, setDiffErrors] = useState<Record<string, string>>({});
  const [rollingId, setRollingId] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const toggleDiff = async (item: HistoryItem) => {
    const nextOpen = !openIds[item.id];
    setOpenIds((prev) => ({ ...prev, [item.id]: nextOpen }));
    if (!nextOpen || diffs[item.id] || diffLoading[item.id]) return;

    setDiffLoading((prev) => ({ ...prev, [item.id]: true }));
    setDiffErrors((prev) => ({ ...prev, [item.id]: '' }));
    try {
      const res = await sendUi({ type: 'history.diff', commitId: item.id });
      setDiffs((prev) => ({ ...prev, [item.id]: res }));
    } catch (e) {
      setDiffErrors((prev) => ({ ...prev, [item.id]: getErrorMessage(e, '加载变更详情失败') }));
    } finally {
      setDiffLoading((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleRollback = async (item: HistoryItem) => {
    const ok = window.confirm(
      '将以该版本的书签状态生成一个新提交并同步到本机和仓库（历史不会被改写，可再次回滚）。确定继续？',
    );
    if (!ok) return;
    setRollingId(item.id);
    setNotice(null);
    try {
      const report = await sendUi({ type: 'history.rollback', commitId: item.id });
      setNotice(noticeFromReport(report, `回滚到 ${shortHash(item.id, 8)}`));
      await Promise.allSettled([onRefresh(), onStateChanged()]);
    } catch (e) {
      setNotice({ tone: 'danger', title: '回滚失败', text: getErrorMessage(e) });
    } finally {
      setRollingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    setConfirmBusy(true);
    try {
      const report = await sendUi({ type: 'sync.now', confirmLargeDelete: true });
      setNotice(noticeFromReport(report, '确认删除并同步'));
      await Promise.allSettled([onRefresh(), onStateChanged()]);
    } catch (e) {
      setNotice({ tone: 'danger', text: getErrorMessage(e) });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleCopyHash = async (id: string) => {
    try {
      await copyText(id);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1500);
    } catch {
      // ignore copy failure silently; user still sees full id in title
    }
  };

  return (
    <SectionCard
      id="history"
      title="提交历史"
      description={
        isLocalOnly
          ? '当前显示本机缓存的提交记录（未与远端核对，不消耗微云请求）；点击「刷新历史」从远端读取最新版本。'
          : '最近 80 条仓库版本记录（已与远端核对）。点击短哈希可复制完整 commit ID。'
      }
      actions={
        <button
          type="button"
          className="btn btn-secondary"
          disabled={loading}
          onClick={() => void onRefresh()}
        >
          {loading ? <Spinner size="sm" /> : null}
          刷新历史
        </button>
      }
    >
      <NoticeBanner
        notice={notice}
        onDismiss={() => setNotice(null)}
        onConfirmDelete={() => void handleConfirmDelete()}
        confirmBusy={confirmBusy}
      />

      {error ? (
        <Banner
          tone="warning"
          title="远端历史刷新失败（当前展示本机缓存记录，未标记远端 HEAD）"
          {...(onDismissError ? { onClose: onDismissError } : {})}
        >
          {error}
        </Banner>
      ) : null}

      {!items && loading ? (
        <div className="empty-state">
          <Spinner />
          <div className="text-sm text-secondary">正在加载提交历史…</div>
        </div>
      ) : !items || items.length === 0 ? (
        <EmptyState
          title="暂无提交历史"
          description="绑定并初始化仓库后，同步产生的合并提交会显示在这里。"
        />
      ) : (
        <div className="history-list">
          {items.map((item) => {
            const isOpen = Boolean(openIds[item.id]);
            const diff = diffs[item.id];
            const stats = item.stats;
            const isDiffLoading = Boolean(diffLoading[item.id]);
            const diffError = diffErrors[item.id];
            return (
              <article key={item.id} className="commit-item">
                <div className="commit-top">
                  <div className="commit-main">
                    <button
                      type="button"
                      className="hash-badge"
                      title={`点击复制完整哈希：${item.id}`}
                      onClick={() => void handleCopyHash(item.id)}
                    >
                      {copiedId === item.id ? '已复制 ✓' : shortHash(item.id, 10)}
                    </button>
                    <span className="commit-message">{item.message || '（无提交说明）'}</span>
                    {!isLocalOnly && item.isCurrentTip ? <Badge tone="info">远端 HEAD</Badge> : null}
                    {item.isLocalBase ? <Badge tone="success">本机基线</Badge> : null}
                    {item.resolutionCount > 0 ? (
                      <Badge tone="warning">含 {item.resolutionCount} 条冲突解决</Badge>
                    ) : null}
                  </div>
                  <div className="btn-group">
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      aria-expanded={isOpen}
                      onClick={() => void toggleDiff(item)}
                    >
                      {isOpen ? '收起变更' : '查看变更'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={rollingId !== null}
                      onClick={() => void handleRollback(item)}
                    >
                      {rollingId === item.id ? <Spinner size="sm" /> : null}
                      {rollingId === item.id ? '回滚中…' : '回滚到此版本'}
                    </button>
                  </div>
                </div>

                <div className="commit-meta">
                  <span>作者：{item.author.label}</span>
                  <span>{formatTime(item.createdAt)}</span>
                  {item.parents.length > 1 ? (
                    <Badge tone="neutral">合并节点（{item.parents.length} 个父提交）</Badge>
                  ) : (
                    <span>{item.parents.length} 个父提交</span>
                  )}
                  {stats ? (
                    <span
                      className="mono"
                      title={`新增 ${stats.added} · 修改 ${stats.modified} · 移动 ${stats.moved} · 删除 ${stats.deleted}`}
                    >
                      +{stats.added} ~{stats.modified} ›{stats.moved} -{stats.deleted}
                    </span>
                  ) : null}
                </div>

                {isOpen ? (
                  <div className="diff-panel">
                    {isDiffLoading ? (
                      <div className="loading-inline">
                        <Spinner size="sm" />
                        正在计算该版本相对父提交的变更…
                      </div>
                    ) : diffError ? (
                      <Banner tone="danger">{diffError}</Banner>
                    ) : diff ? (
                      diff.entries.length === 0 ? (
                        <div className="text-xs text-secondary">与父版本无差异</div>
                      ) : (
                        diff.entries.map((entry) => {
                          const meta = DIFF_KIND_META[entry.kind] ?? {
                            label: entry.kind,
                            tone: 'info' as const,
                          };
                          const pathText =
                            entry.beforePath && entry.afterPath && entry.beforePath !== entry.afterPath
                              ? `${entry.beforePath} → ${entry.afterPath}`
                              : entry.afterPath || entry.beforePath || '';
                          return (
                            <div key={`${entry.kind}-${entry.nodeId}`} className="diff-entry">
                              <div className="diff-entry-head">
                                <Badge tone={meta.tone}>{meta.label}</Badge>
                                <span className="fw-medium">{entry.title || '（无标题）'}</span>
                              </div>
                              {entry.url ? (
                                <div className="mono break-all text-secondary">{entry.url}</div>
                              ) : null}
                              {entry.changes.length > 0 ? (
                                <div className="text-secondary">{entry.changes.join('；')}</div>
                              ) : null}
                              {pathText ? (
                                <div className="text-secondary">路径：{pathText}</div>
                              ) : null}
                            </div>
                          );
                        })
                      )
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </SectionCard>
  );
}

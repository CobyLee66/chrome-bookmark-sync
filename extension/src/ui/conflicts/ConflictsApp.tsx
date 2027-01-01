import { useCallback, useEffect, useMemo, useState } from 'react';
import { sendUi } from '../../protocol';
import type { ConflictPageData } from '../../protocol';
import type { SyncReport } from '../../storage/db';
import type { ConflictDecision, MergeConflict } from '@bookmark-sync/shared/types';
import { Badge, Banner, Spinner } from '../components';
import { formatTime, getErrorMessage, openExtensionPage, shortHash } from '../utils';
import { ConflictCard, makeInitialDraft } from './ConflictCard';
import type { CustomDraft } from './ConflictCard';
import { recommendByTime, recommendDecision } from './recommend';

type BulkMode = 'ours' | 'theirs' | 'time' | 'rec' | 'clear';

function remapByFingerprint(
  oldConflicts: MergeConflict[],
  oldDecisions: Record<string, ConflictDecision>,
  oldDrafts: Record<string, CustomDraft>,
  newConflicts: MergeConflict[],
): { decisions: Record<string, ConflictDecision>; drafts: Record<string, CustomDraft> } {
  const byFpDecision = new Map<string, ConflictDecision>();
  const byIdDecision = new Map<string, ConflictDecision>();
  const byFpDraft = new Map<string, CustomDraft>();
  const byIdDraft = new Map<string, CustomDraft>();

  for (const c of oldConflicts) {
    const d = oldDecisions[c.id];
    if (d) {
      byFpDecision.set(c.fingerprint, d);
      byIdDecision.set(c.id, d);
    }
    const draft = oldDrafts[c.id];
    if (draft) {
      byFpDraft.set(c.fingerprint, draft);
      byIdDraft.set(c.id, draft);
    }
  }

  const nextDecisions: Record<string, ConflictDecision> = {};
  const nextDrafts: Record<string, CustomDraft> = {};
  for (const c of newConflicts) {
    const d = byFpDecision.get(c.fingerprint) ?? byIdDecision.get(c.id);
    if (d) nextDecisions[c.id] = d;
    const draft =
      byFpDraft.get(c.fingerprint) ??
      byIdDraft.get(c.id) ??
      (d?.type === 'custom'
        ? { title: d.title, url: d.url ?? '', parentId: d.parentId }
        : undefined) ??
      makeInitialDraft(c);
    nextDrafts[c.id] = draft;
  }
  return { decisions: nextDecisions, drafts: nextDrafts };
}

function scrollToFirstUnresolved() {
  window.setTimeout(() => {
    const el = document.querySelector('[data-conflict-unresolved="true"]');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 80);
}

export function ConflictsApp() {
  const [data, setData] = useState<ConflictPageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ConflictDecision>>({});
  const [customDrafts, setCustomDrafts] = useState<Record<string, CustomDraft>>({});
  const [submitting, setSubmitting] = useState(false);
  const [checkingSync, setCheckingSync] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'info' | 'success' | 'warning' | 'danger';
    text: string;
  } | null>(null);
  const [confirmReason, setConfirmReason] = useState<string | null>(null);
  const [successReport, setSuccessReport] = useState<SyncReport | null>(null);

  const loadPage = useCallback(async (initial: boolean) => {
    if (initial) setLoading(true);
    try {
      const next = await sendUi({ type: 'conflicts.get' });
      setData(next);
      setLoadError(null);
      setDecisions({});
      setCustomDrafts((prev) => {
        const nextDrafts: Record<string, CustomDraft> = {};
        for (const c of next.conflicts) {
          nextDrafts[c.id] = prev[c.id] ?? makeInitialDraft(c);
        }
        return nextDrafts;
      });
      return next;
    } catch (e) {
      setLoadError(getErrorMessage(e, '加载冲突列表失败'));
      return null;
    } finally {
      if (initial) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPage(true);
  }, [loadPage]);

  const conflicts = useMemo(() => data?.conflicts ?? [], [data]);

  const { normalItems, groups } = useMemo(() => {
    const normal: MergeConflict[] = [];
    const groupMap = new Map<string, { groupId: string; title: string; items: MergeConflict[] }>();
    for (const c of conflicts) {
      if (c.groupFolderId) {
        let g = groupMap.get(c.groupFolderId);
        if (!g) {
          g = {
            groupId: c.groupFolderId,
            title: c.groupFolderTitle || c.groupFolderId,
            items: [],
          };
          groupMap.set(c.groupFolderId, g);
        }
        g.items.push(c);
      } else {
        normal.push(c);
      }
    }
    return { normalItems: normal, groups: Array.from(groupMap.values()) };
  }, [conflicts]);

  const total = conflicts.length;
  const done = conflicts.filter((c) => Boolean(decisions[c.id])).length;

  const handleDecide = useCallback((id: string, d: ConflictDecision) => {
    setDecisions((prev) => ({ ...prev, [id]: d }));
  }, []);

  const handleDraftChange = useCallback((id: string, draft: CustomDraft) => {
    setCustomDrafts((prev) => ({ ...prev, [id]: draft }));
  }, []);

  const applyBulk = (targetIds: string[] | null, mode: BulkMode) => {
    const idSet = targetIds ? new Set(targetIds) : null;
    setDecisions((prev) => {
      const next: Record<string, ConflictDecision> = { ...prev };
      for (const c of conflicts) {
        if (idSet && !idSet.has(c.id)) continue;
        if (mode === 'clear') {
          delete next[c.id];
        } else if (mode === 'ours') {
          next[c.id] = { type: 'ours' };
        } else if (mode === 'theirs') {
          next[c.id] = { type: 'theirs' };
        } else if (mode === 'time') {
          next[c.id] = recommendByTime(c).decision;
        } else {
          next[c.id] = recommendDecision(c).decision;
        }
      }
      return next;
    });
    setFeedback(null);
  };

  const handleCheckSync = async () => {
    setCheckingSync(true);
    setSubmitError(null);
    try {
      const report = await sendUi({ type: 'sync.now' });
      if (report.status === 'needs-confirm') {
        setConfirmReason(report.needsConfirmReason || report.message);
      } else {
        setConfirmReason(null);
        setFeedback({ tone: report.status === 'error' ? 'danger' : 'info', text: report.message });
      }
      await loadPage(false);
    } catch (e) {
      setSubmitError(getErrorMessage(e, '检查同步失败'));
    } finally {
      setCheckingSync(false);
    }
  };

  const handleConfirmLargeDelete = async () => {
    setConfirmBusy(true);
    setSubmitError(null);
    try {
      const report = await sendUi({ type: 'sync.now', confirmLargeDelete: true });
      setConfirmReason(null);
      setFeedback({ tone: report.status === 'error' ? 'danger' : 'success', text: report.message });
      const next = await loadPage(false);
      if (next && (!next.pending || next.conflicts.length === 0) && report.status !== 'error') {
        setSuccessReport(report);
      }
    } catch (e) {
      setSubmitError(getErrorMessage(e, '确认同步失败'));
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitError(null);
    if (done < total) {
      const left = total - done;
      setFeedback({
        tone: 'warning',
        text: `还有 ${left} 项未做选择（共 ${total} 项）。可先用上方批量按钮填充推荐值，或逐项选择后再提交。`,
      });
      scrollToFirstUnresolved();
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    setConfirmReason(null);
    try {
      const report = await sendUi({
        type: 'conflicts.resolve',
        decisions: { ...decisions },
      });

      if (report.status === 'pushed' || report.status === 'pulled' || report.status === 'ok' || report.status === 'noop') {
        setSuccessReport(report);
        return;
      }

      if (report.status === 'conflict') {
        const oldConflicts = conflicts;
        const oldDecisions = decisions;
        const oldDrafts = customDrafts;
        const next = await sendUi({ type: 'conflicts.get' });
        const remapped = remapByFingerprint(
          oldConflicts,
          oldDecisions,
          oldDrafts,
          next.conflicts,
        );
        setData(next);
        setDecisions(remapped.decisions);
        setCustomDrafts(remapped.drafts);
        setFeedback({
          tone: 'warning',
          text: report.message || '检测到新的并发修改，请确认新出现的冲突后再次提交',
        });
        scrollToFirstUnresolved();
        return;
      }

      if (report.status === 'needs-confirm') {
        setConfirmReason(report.needsConfirmReason || report.message);
        setFeedback({ tone: 'warning', text: report.message || '本次合并涉及较多删除，请确认后继续。' });
        return;
      }

      setFeedback({ tone: 'danger', text: report.message || '提交未完成，请稍后重试。' });
    } catch (e) {
      setSubmitError(getErrorMessage(e, '提交失败，请检查网络与仓库连接后重试'));
    } finally {
      setSubmitting(false);
    }
  };

  const estimate = useMemo(() => {
    let keep = 0;
    let del = 0;
    for (const c of conflicts) {
      const d = decisions[c.id];
      if (!d) continue;
      if (d.type === 'delete') {
        del += 1;
      } else if (d.type === 'ours') {
        if (c.ours.exists) keep += 1;
        else del += 1;
      } else if (d.type === 'theirs') {
        if (c.theirs.exists) keep += 1;
        else del += 1;
      } else {
        keep += 1;
      }
    }
    return { keep, del };
  }, [conflicts, decisions]);

  if (loading) {
    return (
      <div className="conflicts-page">
        <div className="card section-card-body" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }}>
          <Spinner />
          <div className="text-secondary text-sm">正在加载待处理冲突…</div>
        </div>
      </div>
    );
  }

  if (successReport) {
    return (
      <div className="success-wrap">
        <div className="card success-card">
          <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
            <circle cx="32" cy="32" r="29" fill="#f0fdf4" stroke="#15803d" strokeWidth="2.5" />
            <path
              d="M20 32.5l8 8 16-17"
              stroke="#15803d"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <h1 className="options-title">冲突已解决并同步到仓库！</h1>
          <p className="text-secondary mb-0">{successReport.message}</p>
          {successReport.commitId ? (
            <div className="text-xs text-secondary mono" title={successReport.commitId}>
              合并提交 commit：{shortHash(successReport.commitId, 12)}
            </div>
          ) : null}
          <div className="btn-group" style={{ justifyContent: 'center', marginTop: '8px' }}>
            <button type="button" className="btn btn-primary" onClick={() => window.close()}>
              完成并关闭页面
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => openExtensionPage('options.html', '#history')}
            >
              查看提交历史
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!data && loadError) {
    return (
      <div className="conflicts-page" style={{ paddingTop: '32px' }}>
        <div className="card" style={{ maxWidth: '640px', margin: '48px auto', width: '100%', padding: '24px' }}>
          <Banner
            tone="danger"
            title="无法加载冲突列表"
            actions={
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void loadPage(true)}
              >
                重新加载
              </button>
            }
          >
            {loadError}
          </Banner>
        </div>
      </div>
    );
  }

  if (!data || conflicts.length === 0) {
    return (
      <div className="conflicts-page" style={{ paddingTop: '32px' }}>
        <div className="card" style={{ maxWidth: '640px', margin: '48px auto', width: '100%' }}>
          <div className="empty-state" style={{ padding: '40px 24px' }}>
            <div className="empty-icon">
              <svg width="44" height="44" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="10" stroke="#15803d" strokeWidth="1.6" />
                <path
                  d="M8 12.3l2.5 2.5L16 9.5"
                  stroke="#15803d"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <div className="empty-title" style={{ fontSize: '20px' }}>
              当前没有待处理的书签冲突
            </div>
            <div className="empty-desc">所有账号的书签版本一致或已无分歧</div>
            {submitError ? <Banner tone="danger">{submitError}</Banner> : null}
            {feedback ? <Banner tone={feedback.tone}>{feedback.text}</Banner> : null}
            <div className="empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={checkingSync}
                onClick={() => void handleCheckSync()}
              >
                {checkingSync ? <Spinner size="sm" /> : null}
                {checkingSync ? '检查中…' : '立即检查同步'}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => openExtensionPage('options.html')}
              >
                打开设置
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="conflicts-page">
      <div className="conflicts-sticky-header">
        <div className="card conflicts-header-card">
          <div className="conflicts-title-row">
            <div>
              <h1 className="conflicts-h1">处理书签合并冲突</h1>
              <p className="conflicts-desc" style={{ marginTop: '4px' }}>
                这些项目在共同基线之后两边都发生了不同修改。你的决定会作为一个合并提交写回仓库，其它账号同步时直接使用该结果，无需重复解决。
              </p>
            </div>
          </div>
          <div className="summary-badges">
            <Badge tone={total - done > 0 ? 'warning' : 'success'}>剩余未选择 {total - done}</Badge>
            <Badge tone="neutral">总冲突 {total}</Badge>
            <Badge tone="info">远端并发分支数 {data.pending?.remoteTips.length ?? 0}</Badge>
            <span className="text-xs text-secondary">
              会话开始时间：{formatTime(data.pending?.createdAt)}
            </span>
            <span className="text-xs text-secondary">提交身份：{data.commitAuthorLabel}</span>
          </div>
        </div>

        <div className="card batch-toolbar" aria-label="批量选择工具栏">
          <div className="btn-group">
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              title="将全部冲突设为采用本机版本（含本机已删除项则按删除处理）"
              onClick={() => applyBulk(null, 'ours')}
            >
              全部按本机
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              title="将全部冲突设为采用远端版本"
              onClick={() => applyBulk(null, 'theirs')}
            >
              全部按远端
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              title="按各冲突对应字段修改时间较新的一侧选择"
              onClick={() => applyBulk(null, 'time')}
            >
              按时间较新者填全部
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              title="按系统推荐策略填充：修改与删除冲突默认保住修改内容，字段冲突选时间较新者"
              onClick={() => applyBulk(null, 'rec')}
            >
              按推荐填全部
            </button>
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={() => applyBulk(null, 'clear')}
            >
              清空选择
            </button>
          </div>
        </div>
      </div>

      {loadError ? (
        <Banner tone="danger" title="刷新冲突列表失败" onClose={() => setLoadError(null)}>
          {loadError}
        </Banner>
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone} onClose={() => setFeedback(null)}>
          {feedback.text}
        </Banner>
      ) : null}

      {confirmReason ? (
        <Banner
          tone="warning"
          title="需要确认大额删除"
          actions={
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={confirmBusy}
              onClick={() => void handleConfirmLargeDelete()}
            >
              {confirmBusy ? <Spinner size="sm" /> : null}
              确认删除并完成同步
            </button>
          }
        >
          {confirmReason}
          <div className="text-xs" style={{ marginTop: '4px' }}>
            提示：此操作会直接通过立即同步完成待确认的大额删除。若上方仍存在未提交的人工冲突选择，确认同步后请在本页再次提交决定。
          </div>
        </Banner>
      ) : null}

      {submitError ? (
        <Banner tone="danger" title="操作失败（已保留你的全部选择，可直接重试）" onClose={() => setSubmitError(null)}>
          {submitError}
        </Banner>
      ) : null}

      <div className="conflicts-list">
        {normalItems.map((c) => (
          <ConflictCard
            key={c.id}
            conflict={c}
            decision={decisions[c.id]}
            draft={customDrafts[c.id] ?? makeInitialDraft(c)}
            commitAuthorLabel={data.commitAuthorLabel}
            onDecide={handleDecide}
            onDraftChange={handleDraftChange}
          />
        ))}

        {groups.map((g) => {
          const ids = g.items.map((c) => c.id);
          const groupDone = ids.filter((id) => Boolean(decisions[id])).length;
          return (
            <details key={g.groupId} className="card group-card" open>
              <summary className="group-summary">
                <span className="chevron" aria-hidden="true" />
                <span style={{ flex: 1 }}>
                  随被删除文件夹展开的子项冲突 · {g.title}
                </span>
                <Badge tone={groupDone === ids.length ? 'success' : 'warning'}>
                  已选 {groupDone}/{ids.length}
                </Badge>
              </summary>
              <div className="group-toolbar">
                <span>以下 {ids.length} 个子项关联到被删除的目录“{g.title}”，可在此统一选择：</span>
                <div className="btn-group">
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => applyBulk(ids, 'ours')}
                  >
                    本组按本机
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => applyBulk(ids, 'theirs')}
                  >
                    本组按远端
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => applyBulk(ids, 'rec')}
                  >
                    本组按推荐
                  </button>
                </div>
              </div>
              <div className="group-items">
                {g.items.map((c) => (
                  <ConflictCard
                    key={c.id}
                    conflict={c}
                    decision={decisions[c.id]}
                    draft={customDrafts[c.id] ?? makeInitialDraft(c)}
                    commitAuthorLabel={data.commitAuthorLabel}
                    onDecide={handleDecide}
                    onDraftChange={handleDraftChange}
                  />
                ))}
              </div>
            </details>
          );
        })}
      </div>

      <div className="conflicts-sticky-footer" role="region" aria-label="提交冲突解决方案">
        <div className="footer-stats">
          <div className="fw-semibold">
            已选择 {done} / {total}
          </div>
          <div className="progress-bar-track" aria-hidden="true">
            <div
              className="progress-bar-fill"
              style={{ width: total > 0 ? `${(done / total) * 100}%` : '0%' }}
            />
          </div>
          <div className="text-xs text-secondary">
            按当前选择将保留/恢复 {estimate.keep} 项、删除 {estimate.del} 项（粗略统计，以提交后实际合并为准）
          </div>
        </div>
        <div className="btn-group" style={{ alignItems: 'center' }}>
          {done < total ? (
            <span className="text-xs text-warning fw-medium">
              还有 {total - done} 项未选择（可先点上方“按推荐填全部”）
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || total === 0}
            onClick={() => void handleSubmit()}
          >
            {submitting ? <Spinner size="sm" /> : null}
            {submitting ? '正在提交并同步…' : '提交解决方案并同步'}
          </button>
        </div>
      </div>
    </div>
  );
}

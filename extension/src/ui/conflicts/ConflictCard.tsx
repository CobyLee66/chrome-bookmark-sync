import { useId, useState } from 'react';
import type {
  ConflictDecision,
  ConflictKind,
  ConflictSide,
  MergeConflict,
  SyncNode,
} from '@bookmark-sync/shared/types';
import { Badge } from '../components';
import { formatTime } from '../utils';
import { decisionSummaryText, recommendDecision, stampForKind } from './recommend';

export interface CustomDraft {
  title: string;
  url: string;
  parentId: string;
}

export function makeInitialDraft(c: MergeConflict): CustomDraft {
  const node = c.ours.node ?? c.theirs.node ?? c.base.node;
  return {
    title: node?.title ?? '',
    url: node?.url ?? '',
    parentId: node?.parentId ?? c.parentCandidates[0]?.id ?? 'root:other',
  };
}

const KIND_META: Record<ConflictKind, { label: string; tone: 'info' | 'warning' | 'danger' }> = {
  title: { label: '标题冲突', tone: 'info' },
  url: { label: 'URL 冲突', tone: 'info' },
  location: { label: '位置/移动冲突', tone: 'info' },
  content: { label: '内容冲突', tone: 'warning' },
  'modify-delete': { label: '修改与删除冲突', tone: 'danger' },
  'parent-deleted': { label: '父目录已被删除', tone: 'warning' },
  cycle: { label: '并发移动成环', tone: 'danger' },
};

function SideColumn(props: {
  label: string;
  side: ConflictSide;
  baseNode?: SyncNode;
  kind: ConflictKind;
  baseClass?: boolean;
}) {
  const { label, side, baseNode, kind, baseClass } = props;
  const cls = `side-box${baseClass ? ' side-base' : ''}`;
  if (!side.exists || !side.node) {
    return (
      <div className={cls}>
        <div className="side-title-label">{label}</div>
        <div className="deleted-box">已删除 / 不存在于此侧</div>
      </div>
    );
  }
  const n = side.node;
  const titleChanged = baseNode ? n.title !== baseNode.title : false;
  const urlChanged = baseNode ? (n.url ?? '') !== (baseNode.url ?? '') : false;
  const parentChanged = baseNode ? n.parentId !== baseNode.parentId : false;
  const showUrl = n.kind === 'bookmark' || typeof n.url === 'string';
  return (
    <div className={cls}>
      <div className="side-title-label">{label}</div>
      <div className="side-field-row">
        <span className="side-field-key">标题（{n.kind === 'bookmark' ? '书签' : '文件夹'}）</span>
        <div className={`side-node-title${titleChanged ? ' diff-highlight' : ''}`}>
          {n.title || '（空标题）'}
        </div>
      </div>
      {showUrl ? (
        <div className="side-field-row">
          <span className="side-field-key">URL</span>
          <div className={`side-url${urlChanged ? ' diff-highlight' : ''}`}>
            {n.url || '（无 URL）'}
          </div>
        </div>
      ) : null}
      <div className="side-field-row">
        <span className="side-field-key">所在路径</span>
        <div className={`side-path${parentChanged ? ' diff-highlight' : ''}`}>
          {side.pathLabel || n.parentId}
        </div>
      </div>
      <div className="side-meta">
        相关字段修改时间：{formatTime(stampForKind(kind, n).wall)}
      </div>
    </div>
  );
}

export function ConflictCard(props: {
  conflict: MergeConflict;
  decision: ConflictDecision | undefined;
  draft: CustomDraft;
  commitAuthorLabel: string;
  onDecide: (id: string, decision: ConflictDecision) => void;
  onDraftChange: (id: string, draft: CustomDraft) => void;
}) {
  const { conflict: c, decision, draft, commitAuthorLabel, onDecide, onDraftChange } = props;
  const uid = useId();
  const [customOpen, setCustomOpen] = useState(false);
  const meta = KIND_META[c.kind] ?? { label: c.kind, tone: 'info' as const };
  const pathLabel =
    c.ours.pathLabel ||
    c.theirs.pathLabel ||
    c.base.pathLabel ||
    c.ours.node?.title ||
    c.theirs.node?.title ||
    c.base.node?.title ||
    c.nodeId;

  const tplNode = c.ours.node ?? c.theirs.node ?? c.base.node;
  const isBookmark = tplNode?.kind === 'bookmark';
  const rec = recommendDecision(c);

  const applyCustom = (next: CustomDraft) => {
    onDraftChange(c.id, next);
    onDecide(c.id, {
      type: 'custom',
      title: next.title,
      ...(isBookmark ? { url: next.url } : {}),
      parentId: next.parentId,
    });
  };

  const curTitle = decision?.type === 'custom' ? decision.title : draft.title;
  const curUrl = decision?.type === 'custom' ? (decision.url ?? '') : draft.url;
  const curParent = decision?.type === 'custom' ? decision.parentId : draft.parentId;
  const parentMissing = !c.parentCandidates.some((p) => p.id === curParent);

  const titleId = `${uid}-title`;
  const urlId = `${uid}-url`;
  const parentId = `${uid}-parent`;

  return (
    <article
      className={`card conflict-card${decision ? ' card-decided' : ''}`}
      data-conflict-id={c.id}
      data-conflict-unresolved={decision ? 'false' : 'true'}
    >
      <div className="conflict-card-header">
        <div className="conflict-title-group">
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <span className="conflict-path">{pathLabel}</span>
        </div>
        <div className="summary-badges">
          {decision ? (
            <Badge tone="success">{decisionSummaryText(c, decision)}</Badge>
          ) : (
            <Badge tone="neutral">{decisionSummaryText(c, undefined)}</Badge>
          )}
        </div>
      </div>

      <p className="conflict-reason">冲突原因：{c.reason || '双方对同一项做了不同修改'}</p>

      <div className="three-way-grid">
        <SideColumn
          label="基线版本"
          side={c.base}
          kind={c.kind}
          baseClass
        />
        <SideColumn
          label={`本机（${commitAuthorLabel}）`}
          side={c.ours}
          baseNode={c.base.node}
          kind={c.kind}
        />
        <SideColumn
          label="远端仓库"
          side={c.theirs}
          baseNode={c.base.node}
          kind={c.kind}
        />
      </div>

      <div className="choice-section">
        <div className="btn-group" style={{ justifyContent: 'space-between' }}>
          <span className="field-label">选择处理方案</span>
          <div className="btn-group">
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              title={rec.reason}
              onClick={() => onDecide(c.id, rec.decision)}
            >
              系统推荐：{rec.label}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${customOpen || decision?.type === 'custom' ? 'btn-primary' : 'btn-secondary'}`}
              aria-expanded={customOpen || decision?.type === 'custom'}
              onClick={() => setCustomOpen((v) => !v)}
            >
              自定义编辑…
            </button>
          </div>
        </div>

        <div className="choice-list">
          <label className={`choice-row${decision?.type === 'ours' ? ' choice-selected' : ''}`}>
            <input
              type="radio"
              name={`choice-${c.id}`}
              checked={decision?.type === 'ours'}
              onChange={() => onDecide(c.id, { type: 'ours' })}
            />
            <div className="choice-main">
              <span className="choice-title">采用本机版本</span>
              <span className="choice-sub">
                {c.ours.exists && c.ours.node ? `“${c.ours.node.title}”` : '删除（本机已删）'}
              </span>
            </div>
          </label>

          <label className={`choice-row${decision?.type === 'theirs' ? ' choice-selected' : ''}`}>
            <input
              type="radio"
              name={`choice-${c.id}`}
              checked={decision?.type === 'theirs'}
              onChange={() => onDecide(c.id, { type: 'theirs' })}
            />
            <div className="choice-main">
              <span className="choice-title">采用远端版本</span>
              <span className="choice-sub">
                {c.theirs.exists && c.theirs.node ? `“${c.theirs.node.title}”` : '删除（远端已删）'}
              </span>
            </div>
          </label>

          <label
            className={`choice-row choice-delete${decision?.type === 'delete' ? ' choice-selected' : ''}`}
          >
            <input
              type="radio"
              name={`choice-${c.id}`}
              checked={decision?.type === 'delete'}
              onChange={() => onDecide(c.id, { type: 'delete' })}
            />
            <div className="choice-main">
              <span className="choice-title">确认删除该项</span>
              <span className="choice-sub">明确从合并结果中删除此书签/文件夹</span>
            </div>
          </label>
        </div>

        {customOpen || decision?.type === 'custom' ? (
          <div
            className={`custom-panel${decision?.type === 'custom' ? ' custom-active' : ''}`}
          >
            <div className="custom-grid">
              <div className="field">
                <label className="field-label" htmlFor={titleId}>
                  自定义标题
                </label>
                <input
                  id={titleId}
                  className="input"
                  type="text"
                  value={curTitle}
                  onChange={(e) =>
                    applyCustom({ title: e.target.value, url: curUrl, parentId: curParent })
                  }
                />
              </div>
              {isBookmark ? (
                <div className="field">
                  <label className="field-label" htmlFor={urlId}>
                    自定义 URL
                  </label>
                  <input
                    id={urlId}
                    className="input mono"
                    type="text"
                    value={curUrl}
                    onChange={(e) =>
                      applyCustom({ title: curTitle, url: e.target.value, parentId: curParent })
                    }
                  />
                </div>
              ) : null}
              <div className="field custom-full">
                <label className="field-label" htmlFor={parentId}>
                  目标文件夹
                </label>
                <select
                  id={parentId}
                  className="select"
                  value={curParent}
                  onChange={(e) =>
                    applyCustom({ title: curTitle, url: curUrl, parentId: e.target.value })
                  }
                >
                  {c.parentCandidates.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.pathLabel}
                    </option>
                  ))}
                  {parentMissing ? <option value={curParent}>{curParent}（原父目录）</option> : null}
                </select>
              </div>
            </div>
            <div className="text-xs text-secondary">
              修改任意字段即采用自定义方案；{isBookmark ? '已包含标题、URL 与目标目录。' : '文件夹仅使用标题与目标目录。'}
            </div>
          </div>
        ) : null}
      </div>
    </article>
  );
}

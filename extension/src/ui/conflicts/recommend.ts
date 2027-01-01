import type {
  ConflictDecision,
  ConflictKind,
  MergeConflict,
  Stamp,
  SyncNode,
} from '@bookmark-sync/shared/types';

export interface Recommendation {
  decision: ConflictDecision;
  label: string;
  reason: string;
}

export function stampForKind(kind: ConflictKind, node: SyncNode): Stamp {
  if (kind === 'title') return node.stamps.title;
  if (kind === 'url') return node.stamps.url ?? node.stamps.title;
  return node.stamps.parent;
}

export function compareStamps(a: Stamp, b: Stamp): number {
  if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.clientId === b.clientId) return 0;
  return a.clientId < b.clientId ? -1 : 1;
}

function stampTimeLabel(stamp: Stamp): string {
  return new Date(stamp.wall).toLocaleString('zh-CN', { hour12: false });
}

export function recommendByTime(c: MergeConflict): Recommendation {
  if (!c.ours.exists || !c.ours.node) {
    if (c.theirs.exists && c.theirs.node) {
      return {
        decision: { type: 'theirs' },
        label: '采用较新的远端版本',
        reason: '本机侧已删除或不存在该项，而按时间推荐时选取现存的远端版本。',
      };
    }
    return {
      decision: { type: 'delete' },
      label: '两侧均不存在',
      reason: '本机与远端均不存在该项，按删除处理。',
    };
  }

  if (!c.theirs.exists || !c.theirs.node) {
    return {
      decision: { type: 'ours' },
      label: '采用较新的本机版本',
      reason: '远端侧已删除或不存在该项，而按时间推荐时选取现存的本机版本。',
    };
  }

  const oStamp = stampForKind(c.kind, c.ours.node);
  const tStamp = stampForKind(c.kind, c.theirs.node);
  const cmp = compareStamps(oStamp, tStamp);
  const fieldHint =
    c.kind === 'title'
      ? '标题修改时间'
      : c.kind === 'url'
        ? 'URL 修改时间'
        : '位置/父目录修改时间';
  const detail = `比较${fieldHint}：本机 ${stampTimeLabel(oStamp)} vs 远端 ${stampTimeLabel(tStamp)}（相等时优先本机）。`;

  if (cmp >= 0) {
    return {
      decision: { type: 'ours' },
      label: '采用较新的本机版本',
      reason: `本机对应字段时间较新或相同。${detail}`,
    };
  }
  return {
    decision: { type: 'theirs' },
    label: '采用较新的远端版本',
    reason: `远端对应字段时间较新。${detail}`,
  };
}

export function recommendDecision(c: MergeConflict): Recommendation {
  if (c.kind === 'modify-delete') {
    if (c.ours.exists && !c.theirs.exists) {
      return {
        decision: { type: 'ours' },
        label: '保留本机修改',
        reason: '默认优先保住修改内容（本机已修改、远端已删除）。如确需删除可点“确认删除该项”。',
      };
    }
    if (c.theirs.exists && !c.ours.exists) {
      return {
        decision: { type: 'theirs' },
        label: '保留远端修改',
        reason: '默认优先保住修改内容（远端已修改、本机已删除）。如确需删除可点“确认删除该项”。',
      };
    }
  }
  return recommendByTime(c);
}

export function decisionSummaryText(c: MergeConflict, d: ConflictDecision | undefined): string {
  if (!d) return '待选择';
  switch (d.type) {
    case 'ours':
      return c.ours.exists ? '已选择：采用本机版本' : '已选择：采用本机（本机侧删除）';
    case 'theirs':
      return c.theirs.exists ? '已选择：采用远端版本' : '已选择：采用远端（远端侧删除）';
    case 'delete':
      return '已选择：确认删除该项';
    case 'custom': {
      const t = d.title.length > 20 ? d.title.slice(0, 20) + '…' : d.title;
      return `已选择：自定义“${t}”`;
    }
    default:
      return '已选择';
  }
}

import type { SyncReport } from '../../storage/db';
import { Banner } from '../components';
import { reportTone } from '../utils';

export interface NoticeState {
  tone: 'info' | 'success' | 'warning' | 'danger';
  title?: string;
  text: string;
  action?: 'onboarding' | 'conflicts' | 'repo' | 'confirm-delete';
}

export function noticeFromReport(report: SyncReport, prefix?: string): NoticeState {
  const text = prefix ? `${prefix}：${report.message}` : report.message || '操作已执行';
  const action =
    report.status === 'needs-onboarding'
      ? 'onboarding'
      : report.status === 'conflict'
        ? 'conflicts'
        : report.status === 'needs-confirm'
          ? 'confirm-delete'
          : report.status === 'not-configured'
            ? 'repo'
            : undefined;
  return {
    tone: reportTone(report.status),
    text,
    action,
  };
}

export function NoticeBanner(props: {
  notice: NoticeState | null;
  onDismiss?: () => void;
  onNavigate?: (hash: string) => void;
  onOpenConflicts?: () => void;
  onConfirmDelete?: () => void;
  confirmBusy?: boolean;
}) {
  const { notice, onDismiss, onNavigate, onOpenConflicts, onConfirmDelete, confirmBusy } = props;
  if (!notice) return null;

  let actionNode = null;
  if (notice.action === 'onboarding' && onNavigate) {
    actionNode = (
      <button type="button" className="btn btn-sm btn-primary" onClick={() => onNavigate('#onboarding')}>
        打开首次接入向导
      </button>
    );
  } else if (notice.action === 'conflicts' && onOpenConflicts) {
    actionNode = (
      <button type="button" className="btn btn-sm btn-primary" onClick={onOpenConflicts}>
        去处理冲突
      </button>
    );
  } else if (notice.action === 'repo' && onNavigate) {
    actionNode = (
      <button type="button" className="btn btn-sm btn-primary" onClick={() => onNavigate('#repo')}>
        前往配置仓库
      </button>
    );
  } else if (notice.action === 'confirm-delete' && onConfirmDelete) {
    actionNode = (
      <button
        type="button"
        className="btn btn-sm btn-primary"
        disabled={confirmBusy}
        onClick={onConfirmDelete}
      >
        确认删除并完成同步
      </button>
    );
  }

  return (
    <Banner tone={notice.tone} title={notice.title} actions={actionNode} onClose={onDismiss}>
      {notice.text}
    </Banner>
  );
}

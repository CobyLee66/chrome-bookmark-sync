import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { sendUi } from '../../protocol';
import type { BackupMetaItem } from '../../protocol';
import { SectionCard, Spinner } from '../components';
import { downloadTextFile, formatTime, getErrorMessage, shortHash } from '../utils';
import { NoticeBanner, noticeFromReport } from './NoticeBanner';
import type { NoticeState } from './NoticeBanner';

export function BackupSection(props: {
  onStateChanged: () => Promise<void>;
  onOpenConflicts: () => void;
  onNavigate: (hash: string) => void;
}) {
  const { onStateChanged, onOpenConflicts, onNavigate } = props;
  const [backups, setBackups] = useState<BackupMetaItem[] | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadBackups = useCallback(async () => {
    setListLoading(true);
    try {
      const list = await sendUi({ type: 'backup.list' });
      setBackups(list);
    } catch (e) {
      setNotice({ tone: 'danger', title: '读取自动备份列表失败', text: getErrorMessage(e) });
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  const handleExportHtml = async (backupId?: string) => {
    const key = backupId ? `export:${backupId}` : 'html';
    setBusy(key);
    try {
      const res = await sendUi(
        backupId ? { type: 'backup.exportHtml', backupId } : { type: 'backup.exportHtml' },
      );
      downloadTextFile(res.filename, res.html, 'text/html;charset=utf-8');
      setNotice({ tone: 'success', text: `已导出 HTML 备份：${res.filename}` });
    } catch (e) {
      setNotice({ tone: 'danger', title: '导出 HTML 失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleExportJson = async () => {
    setBusy('json');
    try {
      const res = await sendUi({ type: 'backup.exportJson' });
      downloadTextFile(res.filename, res.json, 'application/json;charset=utf-8');
      setNotice({ tone: 'success', text: `已导出完整 JSON 快照：${res.filename}` });
    } catch (e) {
      setNotice({ tone: 'danger', title: '导出 JSON 失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy('import');
    try {
      const text = await file.text();
      const ok = window.confirm(
        '恢复前会自动备份当前书签；恢复会先更新本机书签再与仓库合并同步。\n\n确定导入并恢复选中的 JSON 备份文件吗？',
      );
      if (!ok) return;
      const report = await sendUi({ type: 'backup.restoreJson', text });
      setNotice(noticeFromReport(report, 'JSON 备份恢复结果'));
      await Promise.allSettled([loadBackups(), onStateChanged()]);
    } catch (err) {
      setNotice({ tone: 'danger', title: '导入恢复失败', text: getErrorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleRestoreBackup = async (item: BackupMetaItem) => {
    const ok = window.confirm(
      '确定恢复此本地自动备份吗？恢复前会自动备份当前书签，随后先更新本机书签再与仓库合并同步。',
    );
    if (!ok) return;
    setBusy(`restore:${item.id}`);
    try {
      const report = await sendUi({ type: 'backup.restore', backupId: item.id });
      setNotice(noticeFromReport(report, '备份恢复结果'));
      await loadBackups();
      await onStateChanged();
    } catch (e) {
      setNotice({ tone: 'danger', title: '恢复备份失败', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmDelete = async () => {
    setBusy('confirm-delete');
    try {
      const report = await sendUi({ type: 'sync.now', confirmLargeDelete: true });
      setNotice(noticeFromReport(report, '确认删除并同步'));
      await Promise.allSettled([loadBackups(), onStateChanged()]);
    } catch (e) {
      setNotice({ tone: 'danger', text: getErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <SectionCard
      id="backup"
      title="备份与恢复"
      description="HTML 可直接通过 Chrome 书签管理器导入；JSON 为完整结构快照。"
      actions={
        <button
          type="button"
          className="btn btn-secondary"
          disabled={listLoading}
          onClick={() => void loadBackups()}
        >
          {listLoading ? <Spinner size="sm" /> : null}
          刷新备份列表
        </button>
      }
    >
      <NoticeBanner
        notice={notice}
        onDismiss={() => setNotice(null)}
        onNavigate={onNavigate}
        onOpenConflicts={onOpenConflicts}
        onConfirmDelete={() => void handleConfirmDelete()}
        confirmBusy={busy === 'confirm-delete'}
      />

      <div className="btn-group">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy !== null}
          onClick={() => void handleExportHtml()}
        >
          {busy === 'html' ? <Spinner size="sm" /> : null}
          下载当前书签 HTML
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy !== null}
          onClick={() => void handleExportJson()}
        >
          {busy === 'json' ? <Spinner size="sm" /> : null}
          下载完整 JSON 快照
        </button>
        <button
          type="button"
          className="btn btn-warning-outline"
          disabled={busy !== null}
          onClick={() => fileInputRef.current?.click()}
        >
          {busy === 'import' ? <Spinner size="sm" /> : null}
          导入 JSON 备份文件恢复
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => void handleFileChange(e)}
          aria-hidden="true"
        />
      </div>

      <div>
        <h3 className="subsection-title" style={{ fontSize: '14px', marginBottom: '8px' }}>
          本地自动备份点
        </h3>
        {backups && backups.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>原因</th>
                  <th>备份 ID</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((item) => (
                  <tr key={item.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>{formatTime(item.createdAt)}</td>
                    <td>
                      <div className="truncate" style={{ maxWidth: '240px' }} title={item.reason}>
                        {item.reason || '—'}
                      </div>
                    </td>
                    <td className="mono" title={item.id}>
                      {shortHash(item.id, 8)}
                    </td>
                    <td>
                      <div className="btn-group">
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          disabled={busy !== null}
                          onClick={() => void handleExportHtml(item.id)}
                        >
                          {busy === `export:${item.id}` ? <Spinner size="sm" /> : null}
                          导出 HTML
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger-outline"
                          disabled={busy !== null}
                          onClick={() => void handleRestoreBackup(item)}
                        >
                          {busy === `restore:${item.id}` ? <Spinner size="sm" /> : null}
                          恢复此备份
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="info-box">
            {listLoading ? '正在读取自动备份点…' : '暂无本地自动备份点。执行覆盖或恢复操作前会自动创建备份。'}
          </div>
        )}
      </div>
    </SectionCard>
  );
}

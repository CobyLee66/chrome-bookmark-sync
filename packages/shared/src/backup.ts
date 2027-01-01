import type { Snapshot, SyncNode, VirtualRootId } from './types';
import { SnapshotSchema, VIRTUAL_ROOTS } from './types';
import { getChildren, virtualRootTitle } from './tree';

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function addDateSeconds(n: SyncNode): number {
  const wall = n.stamps && n.stamps.title ? n.stamps.title.wall : Date.now();
  const ms = typeof wall === 'number' && Number.isFinite(wall) ? wall : Date.now();
  return Math.max(0, Math.floor(ms / 1000));
}

export function exportSnapshotToHtml(snapshot: Snapshot, meta?: { title?: string }): string {
  void meta;
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];

  const renderChildren = (nodes: NodeMapLike, parentId: string, indent: string, visited: Set<string>) => {
    for (const child of getChildren(nodes, parentId)) {
      if (visited.has(child.id)) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(child.id);
      if (child.kind === 'bookmark') {
        lines.push(
          `${indent}<DT><A HREF="${escapeHtml(child.url ?? '')}" ADD_DATE="${addDateSeconds(child)}">${escapeHtml(child.title)}</A>`,
        );
      } else {
        lines.push(`${indent}<DT><H3 ADD_DATE="${addDateSeconds(child)}">${escapeHtml(child.title)}</H3>`);
        lines.push(`${indent}<DL><p>`);
        renderChildren(nodes, child.id, indent + '    ', nextVisited);
        lines.push(`${indent}</DL><p>`);
      }
    }
  };

  type NodeMapLike = typeof snapshot.nodes;

  for (const vr of VIRTUAL_ROOTS as VirtualRootId[]) {
    const attr = vr === 'root:bar' ? ' PERSONAL_TOOLBAR_FOLDER="true"' : '';
    lines.push(`    <DT><H3 ADD_DATE="${Math.floor(Date.now() / 1000)}"${attr}>${virtualRootTitle(vr)}</H3>`);
    lines.push('    <DL><p>');
    renderChildren(snapshot.nodes, vr, '        ', new Set<string>());
    lines.push('    </DL><p>');
  }

  lines.push('</DL><p>');
  return lines.join('\n') + '\n';
}

export function snapshotToBackupJson(snapshot: Snapshot, meta?: { label?: string }): string {
  return JSON.stringify(
    {
      format: 'bookmark-sync-backup',
      version: 1,
      exportedAt: Date.now(),
      ...(meta ?? {}),
      snapshot,
    },
    null,
    2,
  );
}

export function parseSnapshotBackupJson(text: string): Snapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('备份 JSON 解析失败：输入不是有效的 JSON 文本');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('备份数据格式不正确：顶层必须是对象');
  }
  const obj = parsed as Record<string, unknown>;
  const candidate = 'snapshot' in obj ? obj.snapshot : obj;
  const res = SnapshotSchema.safeParse(candidate);
  if (!res.success) {
    const first = res.error.issues[0];
    const detail = first ? `${first.path.join('.')} ${first.message}` : '未知校验错误';
    throw new Error('备份数据格式不正确：' + detail);
  }
  return { nodes: res.data.nodes };
}

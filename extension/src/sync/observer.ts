import type { MappingState, NodeMap, RootIdMap, StampFactory, VirtualRootId } from '@bookmark-sync/shared/types';
import { filterTreeToVirtualRoots, getChildren, isVirtualRoot, normalizeUrl } from '@bookmark-sync/shared/tree';
import { buildObservedState } from '@bookmark-sync/shared/localDiff';
import type { ObservedState, EventHint } from '@bookmark-sync/shared/localDiff';
import { planApply } from '@bookmark-sync/shared/applyPlan';
import type { LiveChromeNode } from '@bookmark-sync/shared/applyPlan';
import type { Settings } from '../storage/settings';
import { getObserved, nextStampFactory, putBackup, saveMeta, kvSet } from '../storage/db';
import { computeChromeMoveApiIndex } from './moveOrder';
export interface ChromeEnv {
  chromeTree: chrome.bookmarks.BookmarkTreeNode[];
  rootIds: RootIdMap;
}

type ChromeNode = chrome.bookmarks.BookmarkTreeNode;
type ChromeNodeWithSyncing = ChromeNode & { syncing?: boolean };

export interface LocatedRoots {
  rootIds: RootIdMap;
  mobilePresent: boolean;
}

function hasUnmodifiable(n: ChromeNode): boolean {
  return typeof n.unmodifiable === 'string' && n.unmodifiable.length > 0;
}

function isManagedRootFolder(n: ChromeNode): boolean {
  return n.folderType === 'managed';
}

const ROOT_TITLE_PATTERNS = {
  bar: /^(书签栏|书签工具栏|bookmarks?\s*bar|favorites?\s*bar)$/i,
  other: /^(其他书签|其它书签|other\s*bookmarks)$/i,
  mobile: /^(移动书签|手机书签|mobile\s*bookmarks?)$/i,
};

function isEligibleRootCandidate(n: ChromeNode): boolean {
  return !isManagedRootFolder(n) && !hasUnmodifiable(n);
}

function pickPrimaryCandidate(candidates: ChromeNode[]): string | undefined {
  if (candidates.length === 0) return undefined;
  const ranked = candidates.map((n, idx) => ({ n, idx }));
  ranked.sort((a, b) => {
    const sa = (a.n as ChromeNodeWithSyncing).syncing === true ? 1 : 0;
    const sb = (b.n as ChromeNodeWithSyncing).syncing === true ? 1 : 0;
    if (sa !== sb) return sb - sa;
    const ca = (a.n.children ?? []).length;
    const cb = (b.n.children ?? []).length;
    if (ca !== cb) return cb - ca;
    return a.idx - b.idx;
  });
  return ranked[0].n.id;
}

function findUntypedTitleCandidate(nodes: ChromeNode[], re: RegExp): string | undefined {
  for (const n of nodes) {
    if (n.folderType) continue;
    if (!isEligibleRootCandidate(n)) continue;
    if (re.test(String(n.title ?? '').trim())) return n.id;
  }
  return undefined;
}

export function locateRoots(chromeTree: ChromeNode[]): LocatedRoots {
  let rootNode = chromeTree.find((n) => n && n.id === '0');
  if (!rootNode) rootNode = chromeTree[0];

  const rootId = rootNode ? rootNode.id : '0';
  const topChildren = (rootNode?.children ?? []).filter(
    (n) => n && typeof n.id === 'string' && n.id !== rootId,
  );
  const orderedTop = topChildren.filter(isEligibleRootCandidate);

  const barPool = topChildren.filter(
    (n) => n.folderType === 'bookmarks-bar' && isEligibleRootCandidate(n),
  );
  const otherPool = topChildren.filter(
    (n) => n.folderType === 'other' && isEligibleRootCandidate(n),
  );

  const barRaw =
    pickPrimaryCandidate(barPool) ?? findUntypedTitleCandidate(topChildren, ROOT_TITLE_PATTERNS.bar);
  const otherRaw =
    pickPrimaryCandidate(otherPool) ?? findUntypedTitleCandidate(topChildren, ROOT_TITLE_PATTERNS.other);

  const barId =
    barRaw ??
    orderedTop.find((n) => n.id !== otherRaw && n.folderType !== 'mobile')?.id ??
    orderedTop.find((n) => n.id !== otherRaw)?.id ??
    topChildren.find((n) => n.id !== otherRaw)?.id ??
    rootId;

  let otherId =
    otherRaw ??
    orderedTop.find((n) => n.id !== barId && n.folderType !== 'mobile')?.id ??
    orderedTop.find((n) => n.id !== barId)?.id ??
    topChildren.find((n) => n.id !== barId)?.id ??
    rootId;
  if (otherId === barId) {
    otherId = topChildren.find((n) => n.id !== barId)?.id ?? rootId;
  }

  const mobilePool = topChildren.filter(
    (n) =>
      n.folderType === 'mobile' &&
      isEligibleRootCandidate(n) &&
      n.id !== barId &&
      n.id !== otherId,
  );
  const mobileRaw =
    pickPrimaryCandidate(mobilePool) ??
    findUntypedTitleCandidate(
      topChildren.filter((n) => n.id !== barId && n.id !== otherId),
      ROOT_TITLE_PATTERNS.mobile,
    );

  const mobilePresent =
    typeof mobileRaw === 'string' &&
    mobileRaw.length > 0 &&
    mobileRaw !== rootId &&
    mobileRaw !== barId &&
    mobileRaw !== otherId;

  return {
    mobilePresent,
    rootIds: {
      'root:bar': barId,
      'root:other': otherId,
      'root:mobile': mobilePresent ? mobileRaw : otherId,
    },
  };
}

export function collectExtraRootIds(
  chromeTree: ChromeNode[],
  rootIds: RootIdMap,
): Partial<Record<VirtualRootId, string[]>> {
  const rootNode = chromeTree.find((n) => n && n.id === '0') ?? chromeTree[0];
  const rootId = rootNode ? rootNode.id : '0';
  const topChildren = (rootNode?.children ?? []).filter(
    (n) => n && typeof n.id === 'string' && n.id !== rootId,
  );
  const { mobilePresent } = locateRoots(chromeTree);
  const primaryIds = new Set<string>([
    rootIds['root:bar'],
    rootIds['root:other'],
    rootIds['root:mobile'],
  ]);
  const out: Partial<Record<VirtualRootId, string[]>> = {};
  const specs: Array<{ vr: VirtualRootId; ft: string }> = [
    { vr: 'root:bar', ft: 'bookmarks-bar' },
    { vr: 'root:other', ft: 'other' },
  ];
  if (mobilePresent) specs.push({ vr: 'root:mobile', ft: 'mobile' });

  for (const { vr, ft } of specs) {
    const ids: string[] = [];
    for (const n of topChildren) {
      if (n.folderType !== ft) continue;
      if (!isEligibleRootCandidate(n)) continue;
      if (primaryIds.has(n.id) || ids.includes(n.id)) continue;
      ids.push(n.id);
    }
    if (ids.length > 0) out[vr] = ids;
  }
  return out;
}

function enabledRootsForSettings(settings: Settings, mobilePresent: boolean): VirtualRootId[] {
  const out: VirtualRootId[] = [];
  if (settings.syncBar) out.push('root:bar');
  if (settings.syncOther) out.push('root:other');
  if (settings.syncMobile && mobilePresent) out.push('root:mobile');
  return out;
}

export async function readChromeEnv(): Promise<ChromeEnv> {
  const chromeTree = await chrome.bookmarks.getTree();
  const { rootIds } = locateRoots(chromeTree);
  return { chromeTree, rootIds };
}

export function flattenChromeTree(tree: ChromeNode[]): LiveChromeNode[] {
  const out: LiveChromeNode[] = [];
  const stack: Array<{ node: ChromeNode; idx: number }> = [];
  for (let i = tree.length - 1; i >= 0; i--) {
    stack.push({ node: tree[i], idx: i });
  }
  while (stack.length > 0) {
    const { node, idx } = stack.pop()!;
    if (!node || typeof node.id !== 'string') continue;
    const item: LiveChromeNode = {
      id: node.id,
      title: node.title ?? '',
      parentId: node.parentId ?? '',
      index: typeof node.index === 'number' ? node.index : idx,
    };
    if (node.url !== undefined) item.url = node.url;
    if (node.folderType) item.folderType = node.folderType;
    if (node.unmodifiable) item.unmodifiable = node.unmodifiable;
    out.push(item);
    const kids = node.children ?? [];
    for (let i = kids.length - 1; i >= 0; i--) {
      if (kids[i]) stack.push({ node: kids[i], idx: i });
    }
  }
  return out;
}

export async function detectEnabledRoots(
  settings: Settings,
): Promise<{ rootIds: RootIdMap; enabledRoots: VirtualRootId[] }> {
  const chromeTree = await chrome.bookmarks.getTree();
  const { rootIds, mobilePresent } = locateRoots(chromeTree);
  return { rootIds, enabledRoots: enabledRootsForSettings(settings, mobilePresent) };
}

export async function observeLocalChrome(
  settings: Settings,
  previous: ObservedState | null,
  hints: EventHint[],
  stampFactory: StampFactory,
  now?: number,
): Promise<ObservedState> {
  const chromeTree = await chrome.bookmarks.getTree();
  const { rootIds, mobilePresent } = locateRoots(chromeTree);
  const enabledRoots = enabledRootsForSettings(settings, mobilePresent);
  const result = buildObservedState({
    chromeTree,
    rootIds,
    enabledRoots,
    extraRootIds: collectExtraRootIds(chromeTree, rootIds),
    previous,
    eventHints: hints,
    now: now ?? Date.now(),
    stampFactory,
  });
  return result.state;
}


export interface ApplyToChromeResult {
  observed: ObservedState;
  mapping: MappingState;
  unappliedNodeIds: string[];
  errors: Array<{ nodeId: string; op: string; message: string }>;
  warnings: string[];
  appliedCount: number;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function chromeNodeExists(chromeId: string): Promise<boolean> {
  if (!chromeId) return false;
  try {
    const res = await chrome.bookmarks.get(chromeId);
    return Array.isArray(res) ? res.length > 0 : Boolean(res);
  } catch {
    return false;
  }
}

function collectSubtreeIds(nodes: ChromeNode[]): string[] {
  const ids: string[] = [];
  const stack: ChromeNode[] = [...nodes].reverse();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!cur || typeof cur.id !== 'string') continue;
    ids.push(cur.id);
    const kids = cur.children ?? [];
    for (let i = kids.length - 1; i >= 0; i--) {
      if (kids[i]) stack.push(kids[i]);
    }
  }
  return ids;
}

export interface ExecCtx {
  target: NodeMap;
  rootIds: RootIdMap;
  nodeToChrome: Map<string, string>;
  chromeToNode: Map<string, string>;
  simChildren: Map<string, string[]>;
  simParent: Map<string, string>;
  simTitle: Map<string, string>;
  simUrl: Map<string, string | undefined>;
  simAlive: Set<string>;
  protectedSelfChromeIds: Set<string>;
  internalWarnings: string[];
  errors: Array<{ nodeId: string; op: string; message: string }>;
}

function ctxSetMapping(ctx: ExecCtx, nodeId: string, chromeId: string): void {
  const oldChrome = ctx.nodeToChrome.get(nodeId);
  if (oldChrome !== undefined && oldChrome !== chromeId) {
    if (ctx.chromeToNode.get(oldChrome) === nodeId) ctx.chromeToNode.delete(oldChrome);
  }
  const oldNode = ctx.chromeToNode.get(chromeId);
  if (oldNode !== undefined && oldNode !== nodeId) {
    if (ctx.nodeToChrome.get(oldNode) === chromeId) ctx.nodeToChrome.delete(oldNode);
  }
  ctx.nodeToChrome.set(nodeId, chromeId);
  ctx.chromeToNode.set(chromeId, nodeId);
}

function ctxRemoveByNode(ctx: ExecCtx, nodeId: string): void {
  const cid = ctx.nodeToChrome.get(nodeId);
  ctx.nodeToChrome.delete(nodeId);
  if (cid !== undefined && ctx.chromeToNode.get(cid) === nodeId) {
    ctx.chromeToNode.delete(cid);
  }
}

function ctxRemoveByChrome(ctx: ExecCtx, chromeId: string): void {
  const nid = ctx.chromeToNode.get(chromeId);
  ctx.chromeToNode.delete(chromeId);
  if (nid !== undefined && ctx.nodeToChrome.get(nid) === chromeId) {
    ctx.nodeToChrome.delete(nid);
  }
}

function ctxEnsureArr(ctx: ExecCtx, parentId: string): string[] {
  let arr = ctx.simChildren.get(parentId);
  if (!arr) {
    arr = [];
    ctx.simChildren.set(parentId, arr);
  }
  return arr;
}

function ctxResolveParent(
  ctx: ExecCtx,
  nodeId: string,
  fallbackParentNodeId: string | undefined,
  fallbackParentChromeId: string | undefined,
): string | undefined {
  const tNode = ctx.target[nodeId];
  const pId = tNode ? tNode.parentId : fallbackParentNodeId;
  if (pId !== undefined && pId !== '') {
    if (isVirtualRoot(pId)) {
      const rid = ctx.rootIds[pId as VirtualRootId];
      return rid && rid.length > 0 ? rid : undefined;
    }
    const mapped = ctx.nodeToChrome.get(pId);
    return mapped && ctx.simAlive.has(mapped) ? mapped : undefined;
  }
  if (fallbackParentChromeId && ctx.simAlive.has(fallbackParentChromeId)) {
    return fallbackParentChromeId;
  }
  return undefined;
}

function ctxAddError(ctx: ExecCtx, nodeId: string, op: string, err: unknown): void {
  ctx.errors.push({ nodeId, op, message: errMessage(err) });
}

async function ctxSaveCheckpoint(ctx: ExecCtx): Promise<void> {
  const byChromeId: Record<string, string> = {};
  const byNodeId: Record<string, string> = {};
  for (const [nid, cid] of ctx.nodeToChrome) {
    if (!(nid in byNodeId) && !(cid in byChromeId)) {
      byNodeId[nid] = cid;
      byChromeId[cid] = nid;
    }
  }
  const snapshot: MappingState = { byChromeId, byNodeId };
  try {
    await kvSet('mapping-checkpoint', snapshot);
  } catch {
    // ignore checkpoint write failure
  }
}

type CreateStep =
  | { op: 'createFolder'; nodeId: string; parentChromeId: string; parentNodeId?: string; title: string }
  | { op: 'createBookmark'; nodeId: string; parentChromeId: string; parentNodeId?: string; title: string; url: string };

async function execCreate(ctx: ExecCtx, step: CreateStep): Promise<void> {
  const parentChromeId = ctxResolveParent(ctx, step.nodeId, step.parentNodeId, step.parentChromeId);
  if (!parentChromeId) {
    ctxAddError(ctx, step.nodeId, step.op, '无法解析目标父文件夹对应的 Chrome 目录 ID');
    return;
  }

  try {
    const details: chrome.bookmarks.CreateDetails =
      step.op === 'createBookmark'
        ? { parentId: parentChromeId, title: step.title, url: step.url }
        : { parentId: parentChromeId, title: step.title };
    const created = await chrome.bookmarks.create(details);
    ctxSetMapping(ctx, step.nodeId, created.id);
    const arr = ctxEnsureArr(ctx, parentChromeId);
    const prevIdx = arr.indexOf(created.id);
    if (prevIdx >= 0) arr.splice(prevIdx, 1);
    arr.push(created.id);
    ctx.simParent.set(created.id, parentChromeId);
    ctx.simAlive.add(created.id);
    ctx.simTitle.set(created.id, created.title ?? step.title);
    ctx.simUrl.set(created.id, step.op === 'createBookmark' ? (created.url ?? step.url) : undefined);
    await ctxSaveCheckpoint(ctx);
    return;
  } catch (err) {
    let claimed: ChromeNode | undefined;
    try {
      const siblings = await chrome.bookmarks.getChildren(parentChromeId);
      const candidates = siblings.filter((c) => {
        if (!c || !c.id || !ctx.simAlive.has(c.id)) return false;
        if (ctx.chromeToNode.has(c.id)) return false;
        if (hasUnmodifiableForExec(c)) return false;
        const itemUrl = ctx.simUrl.get(c.id);
        if (step.op === 'createBookmark') {
          return itemUrl !== undefined && normalizeUrl(itemUrl) === normalizeUrl(step.url);
        }
        return itemUrl === undefined && ctx.simTitle.get(c.id) === step.title;
      });
      claimed = candidates.find((c) => ctx.simTitle.get(c.id) === step.title) ?? candidates[0];
    } catch {
      claimed = undefined;
    }

    if (claimed) {
      ctxSetMapping(ctx, step.nodeId, claimed.id);
      const arr = ctxEnsureArr(ctx, parentChromeId);
      const prevIdx = arr.indexOf(claimed.id);
      if (prevIdx >= 0) arr.splice(prevIdx, 1);
      arr.push(claimed.id);
      ctx.simParent.set(claimed.id, parentChromeId);
      ctx.simAlive.add(claimed.id);
      ctx.internalWarnings.push(
        `创建失败时已认领 Chrome 中已有的同名/同 URL 节点（chromeId=${claimed.id}，nodeId=${step.nodeId}）`,
      );
      await ctxSaveCheckpoint(ctx);
    } else {
      ctxAddError(ctx, step.nodeId, step.op, err);
    }
  }
}

function hasUnmodifiableForExec(n: ChromeNode): boolean {
  return hasUnmodifiable(n) || isManagedRootFolder(n);
}

async function execUpdate(
  ctx: ExecCtx,
  nodeId: string,
  fallbackChromeId: string,
  changes: { title?: string; url?: string },
): Promise<void> {
  const chromeId = ctx.nodeToChrome.get(nodeId) ?? fallbackChromeId;
  if (!chromeId || !(ctx.simAlive.has(chromeId) || (await chromeNodeExists(chromeId)))) {
    ctxAddError(ctx, nodeId, 'update', `待更新节点在 Chrome 中不存在（${chromeId}）`);
    return;
  }
  try {
    await chrome.bookmarks.update(chromeId, changes);
    if (changes.title !== undefined) ctx.simTitle.set(chromeId, changes.title);
    if (changes.url !== undefined) ctx.simUrl.set(chromeId, changes.url);
    ctx.simAlive.add(chromeId);
    ctxSetMapping(ctx, nodeId, chromeId);
  } catch (err) {
    ctxAddError(ctx, nodeId, 'update', err);
  }
}

function syncSimArrayFromIds(ctx: ExecCtx, parentChromeId: string, ids: string[]): void {
  const arr = ctxEnsureArr(ctx, parentChromeId);
  const nextSet = new Set(ids);
  for (const oldId of arr) {
    if (!nextSet.has(oldId) && ctx.simParent.get(oldId) === parentChromeId) {
      ctx.simParent.delete(oldId);
    }
  }
  arr.length = 0;
  arr.push(...ids);
  for (const id of ids) {
    ctx.simParent.set(id, parentChromeId);
  }
}

async function refreshSimChildren(ctx: ExecCtx, parentChromeId: string): Promise<void> {
  const kids = await chrome.bookmarks.getChildren(parentChromeId);
  const list = (kids ?? []).filter((k) => k && typeof k.id === 'string');
  syncSimArrayFromIds(ctx, parentChromeId, list.map((k) => k.id));
  for (const k of list) {
    ctx.simAlive.add(k.id);
    ctx.simTitle.set(k.id, k.title ?? '');
    ctx.simUrl.set(k.id, typeof k.url === 'string' ? k.url : undefined);
  }
}

export async function execMove(
  ctx: ExecCtx,
  nodeId: string,
  fallbackChromeId: string,
  fallbackParentNodeId: string | undefined,
  fallbackParentChromeId: string,
  index: number,
): Promise<void> {
  const chromeId = ctx.nodeToChrome.get(nodeId) ?? fallbackChromeId;
  const targetParentChromeId = ctxResolveParent(
    ctx,
    nodeId,
    fallbackParentNodeId,
    fallbackParentChromeId,
  );
  if (!chromeId || !targetParentChromeId) {
    ctxAddError(ctx, nodeId, 'move', `移动节点或目标父目录不存在（chromeId=${chromeId}）`);
    return;
  }

  const oldParent = ctx.simParent.get(chromeId);
  const targetArr = ctxEnsureArr(ctx, targetParentChromeId);
  const oldIndexInTargetPreRemoval = targetArr.indexOf(chromeId);
  const targetPreRemovalLength = targetArr.length;
  const sameParentInArr = oldIndexInTargetPreRemoval >= 0;
  const maxPostIndex = sameParentInArr ? targetPreRemovalLength - 1 : targetPreRemovalLength;
  const rawDesired = Number.isFinite(index) ? Math.trunc(index) : 0;
  const postIdx = Math.max(0, Math.min(rawDesired, Math.max(0, maxPostIndex)));
  const apiIndex = computeChromeMoveApiIndex({
    oldParentChromeId: oldParent,
    oldIndexInTargetPreRemoval,
    targetParentChromeId,
    desiredPostIndex: rawDesired,
    targetPreRemovalLength,
  });

  try {
    await chrome.bookmarks.move(chromeId, { parentId: targetParentChromeId, index: apiIndex });
    if (oldParent !== undefined && oldParent !== targetParentChromeId) {
      const oldArr = ctxEnsureArr(ctx, oldParent);
      const oldIdxInArr = oldArr.indexOf(chromeId);
      if (oldIdxInArr >= 0) oldArr.splice(oldIdxInArr, 1);
    }
    const nextArr = targetArr.filter((id) => id !== chromeId);
    nextArr.splice(Math.min(postIdx, nextArr.length), 0, chromeId);
    targetArr.length = 0;
    targetArr.push(...nextArr);
    ctx.simParent.set(chromeId, targetParentChromeId);
    ctx.simAlive.add(chromeId);
    ctxSetMapping(ctx, nodeId, chromeId);
  } catch (err) {
    const refreshParents = new Set<string>([targetParentChromeId]);
    if (oldParent !== undefined) refreshParents.add(oldParent);
    for (const pid of refreshParents) {
      try {
        await refreshSimChildren(ctx, pid);
      } catch {
        // ignore refresh failure, keep original move error
      }
    }
    ctxAddError(ctx, nodeId, 'move', err);
  }
}

async function hasProtectedInsideSubtree(
  ctx: ExecCtx,
  descendantIds: string[],
): Promise<boolean> {
  const managedChromeIds = new Set<string>(ctx.nodeToChrome.values());
  const protectedIds = new Set<string>();

  for (const targetNodeId of Object.keys(ctx.target)) {
    const mapped = ctx.nodeToChrome.get(targetNodeId);
    if (mapped) protectedIds.add(mapped);
  }
  try {
    const liveFlat = flattenChromeTree(await chrome.bookmarks.getTree());
    for (const item of liveFlat) {
      if (!managedChromeIds.has(item.id)) protectedIds.add(item.id);
      if (item.unmodifiable) protectedIds.add(item.id);
    }
  } catch {
    for (const liveId of ctx.simAlive) {
      if (!managedChromeIds.has(liveId)) protectedIds.add(liveId);
    }
  }
  for (const rid of ctx.protectedSelfChromeIds) protectedIds.add(rid);

  for (const did of descendantIds) {
    if (protectedIds.has(did)) return true;
  }
  return false;
}

function cleanupRemovedFromSim(ctx: ExecCtx, removedChromeIds: string[], nodeIds: string[]): void {
  const idSet = new Set<string>(removedChromeIds);
  const affectedParents = new Set<string>();
  for (const id of idSet) {
    const pid = ctx.simParent.get(id);
    if (pid !== undefined) affectedParents.add(pid);
  }
  for (const pid of affectedParents) {
    const arr = ctx.simChildren.get(pid);
    if (!arr) continue;
    const next = arr.filter((cid) => !idSet.has(cid));
    arr.length = 0;
    arr.push(...next);
  }
  for (const id of idSet) {
    ctx.simChildren.delete(id);
    ctx.simParent.delete(id);
    ctx.simAlive.delete(id);
    ctx.simTitle.delete(id);
    ctx.simUrl.delete(id);
    ctxRemoveByChrome(ctx, id);
  }
  for (const nid of nodeIds) {
    ctxRemoveByNode(ctx, nid);
  }
}

async function execRemove(
  ctx: ExecCtx,
  nodeId: string,
  fallbackChromeId: string,
  isFolder: boolean,
): Promise<void> {
  const chromeId = ctx.nodeToChrome.get(nodeId) ?? fallbackChromeId;
  if (!chromeId) {
    ctxRemoveByNode(ctx, nodeId);
    return;
  }

  if (ctx.protectedSelfChromeIds.has(chromeId)) {
    ctx.internalWarnings.push(
      `跳过删除受保护的根目录或不可修改节点（chromeId=${chromeId}，nodeId=${nodeId}）`,
    );
    ctxRemoveByNode(ctx, nodeId);
    return;
  }

  let descendantIds: string[] = [];
  if (isFolder) {
    try {
      const sub = await chrome.bookmarks.getSubTree(chromeId);
      descendantIds = collectSubtreeIds(sub).filter((id) => id !== chromeId);
    } catch (err) {
      if (!(await chromeNodeExists(chromeId))) {
        cleanupRemovedFromSim(ctx, [], [nodeId]);
        return;
      }
      ctxAddError(ctx, nodeId, 'remove', `读取文件夹子树失败，已跳过删除：${errMessage(err)}`);
      return;
    }
    if (await hasProtectedInsideSubtree(ctx, descendantIds)) {
      ctx.internalWarnings.push(
        `文件夹（chromeId=${chromeId}，nodeId=${nodeId}）子树内包含目标存活节点或未受同步管理的本地节点，已跳过删除以保护数据`,
      );
      return;
    }
  }

  let removed = false;
  if (!(ctx.simAlive.has(chromeId) || (await chromeNodeExists(chromeId)))) {
    removed = true;
  } else {
    try {
      if (isFolder) await chrome.bookmarks.removeTree(chromeId);
      else await chrome.bookmarks.remove(chromeId);
      removed = true;
    } catch (err) {
      if (!(await chromeNodeExists(chromeId))) removed = true;
      else ctxAddError(ctx, nodeId, 'remove', err);
    }
  }

  if (removed) {
    cleanupRemovedFromSim(ctx, [chromeId, ...descendantIds], [nodeId]);
    await ctxSaveCheckpoint(ctx);
  }
}

export function createInitialExecCtx(
  target: NodeMap,
  rootIds: RootIdMap,
  currentFlat: LiveChromeNode[],
  adoptedMapping: MappingState,
  errors: Array<{ nodeId: string; op: string; message: string }>,
  internalWarnings: string[],
): ExecCtx {
  const rootChromeIds = new Set<string>(['0']);
  for (const vr of ['root:bar', 'root:other', 'root:mobile'] as VirtualRootId[]) {
    const rid = rootIds[vr];
    if (rid) rootChromeIds.add(rid);
  }

  const simChildren = new Map<string, string[]>();
  const simParent = new Map<string, string>();
  const simTitle = new Map<string, string>();
  const simUrl = new Map<string, string | undefined>();
  const simAlive = new Set<string>();
  const protectedSelfChromeIds = new Set<string>(rootChromeIds);

  const buckets = new Map<string, LiveChromeNode[]>();
  for (const entry of currentFlat) {
    simAlive.add(entry.id);
    simTitle.set(entry.id, entry.title);
    simUrl.set(entry.id, entry.url);
    if (typeof entry.unmodifiable === 'string' && entry.unmodifiable !== '') {
      protectedSelfChromeIds.add(entry.id);
    }
    if (entry.folderType === 'managed') protectedSelfChromeIds.add(entry.id);
    if (entry.id === '0') continue;
    let list = buckets.get(entry.parentId);
    if (!list) {
      list = [];
      buckets.set(entry.parentId, list);
    }
    list.push(entry);
  }
  for (const [parentId, list] of buckets) {
    list.sort((a, b) => (a.index !== b.index ? a.index - b.index : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    simChildren.set(parentId, list.map((n) => n.id));
    for (const n of list) simParent.set(n.id, parentId);
  }

  const ctx: ExecCtx = {
    target,
    rootIds,
    nodeToChrome: new Map<string, string>(),
    chromeToNode: new Map<string, string>(),
    simChildren,
    simParent,
    simTitle,
    simUrl,
    simAlive,
    protectedSelfChromeIds,
    internalWarnings,
    errors,
  };

  for (const nid of Object.keys(adoptedMapping.byNodeId)) {
    const cid = adoptedMapping.byNodeId[nid];
    if (typeof cid === 'string' && cid !== '' && simAlive.has(cid) && !protectedSelfChromeIds.has(cid)) {
      ctxSetMapping(ctx, nid, cid);
    }
  }
  return ctx;
}

function collectValidMappingChromeIds(
  latestTree: ChromeNode[],
  latestRootIds: RootIdMap,
): Set<string> {
  const result = new Set<string>();
  const stack: ChromeNode[] = [];
  for (let i = latestTree.length - 1; i >= 0; i--) stack.push(latestTree[i]);

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!cur || typeof cur.id !== 'string') continue;
    if (
      cur.id !== '0' &&
      cur.id !== latestRootIds['root:bar'] &&
      cur.id !== latestRootIds['root:other'] &&
      cur.id !== latestRootIds['root:mobile'] &&
      !hasUnmodifiable(cur) &&
      !isManagedRootFolder(cur)
    ) {
      result.add(cur.id);
    }
    const kids = cur.children ?? [];
    for (let i = kids.length - 1; i >= 0; i--) {
      if (kids[i]) stack.push(kids[i]);
    }
  }
  return result;
}

function buildCleanMapping(target: NodeMap, nodeToChrome: Map<string, string>, validIds: Set<string>): MappingState {
  const byNodeId: Record<string, string> = {};
  const byChromeId: Record<string, string> = {};
  for (const nid of Object.keys(target)) {
    const cid = nodeToChrome.get(nid);
    if (!cid || !validIds.has(cid)) continue;
    if (byNodeId[nid] !== undefined || byChromeId[cid] !== undefined) continue;
    byNodeId[nid] = cid;
    byChromeId[cid] = nid;
  }
  return { byChromeId, byNodeId };
}

function isUnderEnabledRoot(
  target: NodeMap,
  parentId: string,
  enabledSet: Set<VirtualRootId>,
): boolean {
  let cur = parentId;
  const seen = new Set<string>();
  while (!isVirtualRoot(cur)) {
    if (seen.has(cur)) return false;
    seen.add(cur);
    const next = target[cur]?.parentId;
    if (!next) return false;
    cur = next;
  }
  return enabledSet.has(cur as VirtualRootId);
}

export async function alignAppliedOrderInChrome(
  ctx: ExecCtx,
  enabledRoots: VirtualRootId[],
  rootIds: RootIdMap,
): Promise<void> {
  const enabledSet = new Set<VirtualRootId>(enabledRoots);
  const parentKeys: string[] = [...enabledRoots];
  for (const id of Object.keys(ctx.target)) {
    const n = ctx.target[id];
    if (!n || n.kind !== 'folder') continue;
    if (!isUnderEnabledRoot(ctx.target, n.parentId, enabledSet)) continue;
    parentKeys.push(id);
  }

  for (const parentKey of parentKeys) {
    const targetChromeParentId = isVirtualRoot(parentKey)
      ? rootIds[parentKey as VirtualRootId]
      : ctx.nodeToChrome.get(parentKey);
    if (!targetChromeParentId) {
      ctx.internalWarnings.push(
        `顺序对齐跳过：未找到父目录对应的 Chrome ID（nodeId=${parentKey}）`,
      );
      continue;
    }

    try {
      const kids = await chrome.bookmarks.getChildren(targetChromeParentId);
      const list = (kids ?? []).filter((k) => k && typeof k.id === 'string');
      const liveIds = list.map((k) => k.id);
      if (list.some((k) => hasUnmodifiableForExec(k))) {
        ctx.internalWarnings.push(
          `顺序对齐跳过：目录（chromeId=${targetChromeParentId}）包含系统保护子项，不移动受保护节点`,
        );
        syncSimArrayFromIds(ctx, targetChromeParentId, liveIds);
        continue;
      }

      const liveSet = new Set(liveIds);
      const wantedIds: string[] = [];
      const wantedSeen = new Set<string>();
      for (const child of getChildren(ctx.target, parentKey)) {
        const cid = ctx.nodeToChrome.get(child.id);
        if (!cid || !liveSet.has(cid) || wantedSeen.has(cid)) continue;
        wantedSeen.add(cid);
        wantedIds.push(cid);
      }
      const wantedSet = new Set(wantedIds);
      const targetSeq = [...wantedIds, ...liveIds.filter((id) => !wantedSet.has(id))];

      const cur = [...liveIds];
      syncSimArrayFromIds(ctx, targetChromeParentId, cur);
      for (let i = 0; i < targetSeq.length; i++) {
        const wantId = targetSeq[i];
        if (cur[i] === wantId) continue;
        const curIdx = cur.indexOf(wantId);
        if (curIdx < 0) continue;
        const apiIndex = computeChromeMoveApiIndex({
          oldParentChromeId: targetChromeParentId,
          oldIndexInTargetPreRemoval: curIdx,
          targetParentChromeId: targetChromeParentId,
          desiredPostIndex: i,
          targetPreRemovalLength: cur.length,
        });
        try {
          await chrome.bookmarks.move(wantId, { parentId: targetChromeParentId, index: apiIndex });
          cur.splice(curIdx, 1);
          cur.splice(i, 0, wantId);
          syncSimArrayFromIds(ctx, targetChromeParentId, cur);
        } catch (err) {
          ctxAddError(ctx, ctx.chromeToNode.get(wantId) ?? wantId, 'move', err);
          try {
            const fresh = await chrome.bookmarks.getChildren(targetChromeParentId);
            const freshIds = (fresh ?? [])
              .filter((k) => k && typeof k.id === 'string')
              .map((k) => k.id);
            cur.length = 0;
            cur.push(...freshIds);
            syncSimArrayFromIds(ctx, targetChromeParentId, cur);
          } catch (refreshErr) {
            ctx.internalWarnings.push(
              `顺序对齐失败后刷新子节点失败（chromeId=${targetChromeParentId}）：${errMessage(refreshErr)}`,
            );
          }
        }
      }
    } catch (err) {
      ctx.internalWarnings.push(
        `顺序对齐读取子节点失败（chromeId=${targetChromeParentId}）：${errMessage(err)}`,
      );
    }
  }
}

let applyToChromeActive = 0;
let applyToChromeQuietUntil = 0;

export function isApplyingTreeToChrome(): boolean {
  return applyToChromeActive > 0 || Date.now() < applyToChromeQuietUntil;
}

export async function applyTreeToChrome(
  target: NodeMap,
  settings: Settings,
  reason: string,
): Promise<ApplyToChromeResult> {
  applyToChromeActive += 1;
  try {
    return await applyTreeToChromeInner(target, settings, reason);
  } finally {
    applyToChromeActive -= 1;
    applyToChromeQuietUntil = Date.now() + 2500;
  }
}

async function applyTreeToChromeInner(
  target: NodeMap,
  settings: Settings,
  reason: string,
): Promise<ApplyToChromeResult> {
  const internalWarnings: string[] = [];
  const errors: Array<{ nodeId: string; op: string; message: string }> = [];

  const preEnv = await readChromeEnv();
  const rootIds = preEnv.rootIds;
  const chromeTree = preEnv.chromeTree;
  const preDetection = locateRoots(chromeTree);
  const localEnabledRoots = enabledRootsForSettings(settings, preDetection.mobilePresent);
  const scopedTarget = filterTreeToVirtualRoots(target, localEnabledRoots);
  const stampFactoryPre = await nextStampFactory(settings.clientId);

  let preObserved: ObservedState | null = null;
  try {
    const prev = await getObserved().catch(() => null);
    preObserved = await observeLocalChrome(settings, prev, [], stampFactoryPre);
  } catch (err) {
    internalWarnings.push('应用前观测失败：' + errMessage(err));
  }
  if (!preObserved) {
    preObserved = await getObserved().catch(() => null);
  }

  if (preObserved) {
    try {
      await putBackup({
        id: crypto.randomUUID(),
        createdAt: Date.now(),
        reason,
        snapshot: { nodes: preObserved.tree },
      });
      await saveMeta({ lastBackupAt: Date.now() }).catch(() => {});
    } catch (backupErr) {
      internalWarnings.push('应用前本地快照备份失败：' + errMessage(backupErr));
    }
  }

  const currentFlat = flattenChromeTree(chromeTree);
  const plan = planApply({
    target: scopedTarget,
    currentFlat,
    rootIds,
    mapping: preObserved ? preObserved.mapping : { byChromeId: {}, byNodeId: {} },
  });

  const ctx = createInitialExecCtx(
    scopedTarget,
    rootIds,
    currentFlat,
    plan.adoptedMapping,
    errors,
    internalWarnings,
  );

  for (const step of plan.steps) {
    if (step.op === 'createFolder') {
      await execCreate(ctx, {
        op: 'createFolder',
        nodeId: step.nodeId,
        parentChromeId: step.parentChromeId,
        title: step.title,
        ...(step.parentNodeId !== undefined ? { parentNodeId: step.parentNodeId } : {}),
      });
    } else if (step.op === 'createBookmark') {
      await execCreate(ctx, {
        op: 'createBookmark',
        nodeId: step.nodeId,
        parentChromeId: step.parentChromeId,
        title: step.title,
        url: step.url,
        ...(step.parentNodeId !== undefined ? { parentNodeId: step.parentNodeId } : {}),
      });
    } else if (step.op === 'update') {
      await execUpdate(ctx, step.nodeId, step.chromeId, step.changes);
    } else if (step.op === 'move') {
      await execMove(ctx, step.nodeId, step.chromeId, step.parentNodeId, step.parentChromeId, step.index);
    } else if (step.op === 'remove') {
      await execRemove(ctx, step.nodeId, step.chromeId, step.isFolder);
    }
  }

  await alignAppliedOrderInChrome(ctx, localEnabledRoots, rootIds);

  await kvSet('mapping-checkpoint', null).catch(() => {});

  const postEnv = await readChromeEnv();
  const latestRootIds = postEnv.rootIds;
  const latestTree = postEnv.chromeTree;
  const postDetection = locateRoots(latestTree);
  const validChromeIds = collectValidMappingChromeIds(latestTree, latestRootIds);
  const cleanMapping = buildCleanMapping(scopedTarget, ctx.nodeToChrome, validChromeIds);

  const verifyStampFactory = await nextStampFactory(settings.clientId);
  const built = buildObservedState({
    chromeTree: latestTree,
    rootIds: latestRootIds,
    enabledRoots: enabledRootsForSettings(settings, postDetection.mobilePresent),
    extraRootIds: collectExtraRootIds(latestTree, latestRootIds),
    previous: { tree: scopedTarget, mapping: cleanMapping },
    eventHints: [],
    now: Date.now(),
    stampFactory: verifyStampFactory,
  });
  const verified = built.state;

  const cleanByNode: Record<string, string> = {};
  const cleanByChrome: Record<string, string> = {};
  for (const cid of Object.keys(verified.mapping.byChromeId)) {
    const nid = verified.mapping.byChromeId[cid];
    if (verified.tree[nid] && verified.mapping.byNodeId[nid] === cid) {
      cleanByNode[nid] = cid;
      cleanByChrome[cid] = nid;
    }
  }
  verified.mapping = { byChromeId: cleanByChrome, byNodeId: cleanByNode };

  const unappliedNodeIds: string[] = [];
  const targetKeys = Object.keys(scopedTarget);
  for (const id of targetKeys) {
    const t = scopedTarget[id];
    const v = verified.tree[id];
    if (!v || v.title !== t.title || (v.url ?? '') !== (t.url ?? '') || v.parentId !== t.parentId) {
      unappliedNodeIds.push(id);
    }
  }
  const appliedCount = targetKeys.length - unappliedNodeIds.length;

  await kvSet('observed', verified);

  return {
    observed: verified,
    mapping: verified.mapping,
    unappliedNodeIds,
    errors,
    warnings: Array.from(new Set([...plan.warnings, ...internalWarnings])),
    appliedCount,
  };
}


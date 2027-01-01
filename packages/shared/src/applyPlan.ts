import type { MappingState, NodeMap, RootIdMap, SyncNode, VirtualRootId } from './types';
import { VIRTUAL_ROOTS } from './types';
import { getChildren, isVirtualRoot, normalizeUrl, validateTreeHealth } from './tree';

export interface LiveChromeNode {
  id: string;
  title: string;
  url?: string;
  parentId: string;
  index: number;
  unmodifiable?: string;
  folderType?: string;
}

export type ApplyStep =
  | {
      op: 'createFolder';
      nodeId: string;
      parentChromeId: string;
      parentNodeId?: string;
      title: string;
      orderKey: string;
    }
  | {
      op: 'createBookmark';
      nodeId: string;
      parentChromeId: string;
      parentNodeId?: string;
      title: string;
      url: string;
      orderKey: string;
    }
  | {
      op: 'update';
      nodeId: string;
      chromeId: string;
      changes: { title?: string; url?: string };
    }
  | {
      op: 'move';
      nodeId: string;
      chromeId: string;
      parentChromeId: string;
      parentNodeId?: string;
      index: number;
    }
  | {
      op: 'remove';
      nodeId: string;
      chromeId: string;
      isFolder: boolean;
    };

export interface PlanApplyInput {
  target: NodeMap;
  currentFlat: LiveChromeNode[];
  rootIds: RootIdMap;
  mapping: MappingState;
  protectedChromeIds?: string[];
}

interface SimItem {
  simId: string;
  title: string;
  url?: string;
  parentSimId: string;
  isFolder: boolean;
  unmodifiable?: string;
}

export function planApply(input: PlanApplyInput): {
  steps: ApplyStep[];
  warnings: string[];
  adoptedMapping: MappingState;
} {
  const steps: ApplyStep[] = [];
  const warnings: string[] = [];
  const { target, currentFlat, rootIds, mapping } = input;

  const rootRealIds = new Set<string>(['0']);
  for (const vr of VIRTUAL_ROOTS) {
    const rid = rootIds[vr];
    if (typeof rid === 'string' && rid !== '') rootRealIds.add(rid);
  }
  const explicitProtected = new Set<string>(input.protectedChromeIds ?? []);

  const liveById = new Map<string, LiveChromeNode>();
  for (const c of currentFlat) {
    if (c && typeof c.id === 'string' && !liveById.has(c.id)) liveById.set(c.id, c);
  }

  const isProtectedChrome = (cid: string): boolean => {
    if (rootRealIds.has(cid) || explicitProtected.has(cid)) return true;
    const u = liveById.get(cid)?.unmodifiable;
    return u !== undefined && u !== null && u !== '';
  };

  const health = validateTreeHealth(target);
  const skippedSet = new Set<string>([
    ...health.orphanIds,
    ...health.cycleIds,
    ...health.invalidNodeIds,
  ]);
  for (let pass = 0; pass <= Object.keys(target).length; pass++) {
    let added = false;
    for (const id of Object.keys(target)) {
      const n = target[id];
      if (!n || skippedSet.has(id)) continue;
      if (isVirtualRoot(id) || (!isVirtualRoot(n.parentId) && skippedSet.has(n.parentId))) {
        skippedSet.add(id);
        added = true;
      }
    }
    if (!added) break;
  }

  const validTarget: NodeMap = {};
  for (const id of Object.keys(target)) {
    const n = target[id];
    if (n && !skippedSet.has(id) && !isVirtualRoot(id)) validTarget[id] = n;
  }

  const visitedDfs = new Set<string>();
  const dfsOrder = new Map<string, number>();
  let orderCounter = 0;
  const visitDfs = (parentId: string): void => {
    for (const child of getChildren(validTarget, parentId)) {
      if (visitedDfs.has(child.id)) continue;
      visitedDfs.add(child.id);
      dfsOrder.set(child.id, orderCounter++);
      visitDfs(child.id);
    }
  };
  for (const vr of VIRTUAL_ROOTS) visitDfs(vr);
  for (const id of Object.keys(validTarget)) {
    if (!visitedDfs.has(id)) {
      skippedSet.add(id);
      delete validTarget[id];
    }
  }
  if (skippedSet.size > 0) {
    warnings.push(
      '跳过未通过树健康检查或不可达的目标节点：' + Array.from(skippedSet).sort().join(', '),
    );
  }

  const validTargetSet = new Set<string>(Object.keys(validTarget));

  const targetDepth = (id: string): number => {
    let d = 0;
    let curr: string | undefined = validTarget[id] ? validTarget[id].parentId : undefined;
    const seen = new Set<string>();
    while (curr && !isVirtualRoot(curr) && !seen.has(curr)) {
      seen.add(curr);
      d += 1;
      curr = validTarget[curr] ? validTarget[curr].parentId : undefined;
    }
    return d;
  };

  const byChromeId: Record<string, string> = {};
  const byNodeId: Record<string, string> = {};
  const setMapping = (nodeId: string, chromeId: string): void => {
    const oldCid = byNodeId[nodeId];
    if (oldCid !== undefined && oldCid !== chromeId) delete byChromeId[oldCid];
    const oldNode = byChromeId[chromeId];
    if (oldNode !== undefined && oldNode !== nodeId) delete byNodeId[oldNode];
    byNodeId[nodeId] = chromeId;
    byChromeId[chromeId] = nodeId;
  };

  for (const nodeId of Object.keys(mapping.byNodeId).sort()) {
    const cid = mapping.byNodeId[nodeId];
    if (typeof cid === 'string' && cid !== '') setMapping(nodeId, cid);
  }
  for (const cid of Object.keys(mapping.byChromeId).sort()) {
    const nodeId = mapping.byChromeId[cid];
    if (typeof nodeId === 'string' && nodeId !== '' && !(nodeId in byNodeId) && !(cid in byChromeId)) {
      setMapping(nodeId, cid);
    }
  }

  const simMap = new Map<string, SimItem>();
  const simChildren = new Map<string, string[]>();
  const ensureArr = (parentSimId: string): string[] => {
    let arr = simChildren.get(parentSimId);
    if (!arr) {
      arr = [];
      simChildren.set(parentSimId, arr);
    }
    return arr;
  };

  const initialGrouped = new Map<string, LiveChromeNode[]>();
  for (const c of currentFlat) {
    if (!c || typeof c.id !== 'string') continue;
    if (rootRealIds.has(c.id)) continue;
    ensureArr(c.parentId);
    if (!simMap.has(c.id)) {
      simMap.set(c.id, {
        simId: c.id,
        title: c.title,
        url: c.url,
        parentSimId: c.parentId,
        isFolder: c.url === undefined,
        unmodifiable: c.unmodifiable,
      });
      let arr = initialGrouped.get(c.parentId);
      if (!arr) {
        arr = [];
        initialGrouped.set(c.parentId, arr);
      }
      arr.push(c);
    }
  }
  for (const entry of initialGrouped) {
    const pid = entry[0];
    const list = entry[1];
    list.sort((a, b) => {
      if (a.index !== b.index) return a.index - b.index;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    ensureArr(pid).push(...list.map((n) => n.id));
  }

  const nodeToRealCid = new Map<string, string>();
  const usedChromeIds = new Set<string>();
  for (const nodeId of Object.keys(validTarget).sort()) {
    const cid = byNodeId[nodeId];
    if (cid && simMap.has(cid) && !isProtectedChrome(cid)) {
      nodeToRealCid.set(nodeId, cid);
      usedChromeIds.add(cid);
    }
  }

  const allTargetNodesSorted: SyncNode[] = Object.keys(validTarget)
    .map((k) => validTarget[k])
    .sort((a, b) => {
      const da = targetDepth(a.id);
      const db = targetDepth(b.id);
      if (da !== db) return da - db;
      return (dfsOrder.get(a.id) ?? 0) - (dfsOrder.get(b.id) ?? 0);
    });

  for (const node of allTargetNodesSorted) {
    if (nodeToRealCid.has(node.id)) continue;
    let targetParentChromeId: string | undefined;
    if (isVirtualRoot(node.parentId)) {
      targetParentChromeId = rootIds[node.parentId as VirtualRootId];
    } else {
      targetParentChromeId = nodeToRealCid.get(node.parentId);
    }
    if (!targetParentChromeId) continue;

    const pool = ensureArr(targetParentChromeId);
    const candidates: string[] = [];
    for (const simId of pool) {
      if (usedChromeIds.has(simId) || isProtectedChrome(simId)) continue;
      const occNodeId = byChromeId[simId];
      if (occNodeId !== undefined && validTargetSet.has(occNodeId)) continue;
      const live = liveById.get(simId);
      if (!live) continue;
      const simItem = simMap.get(simId);
      if (!simItem) continue;
      const liveIsBookmark = live.url !== undefined;
      if ((node.kind === 'bookmark') !== liveIsBookmark) continue;
      if (node.kind === 'bookmark') {
        if (normalizeUrl(live.url) !== normalizeUrl(node.url)) continue;
      } else {
        if (simItem.title !== node.title) continue;
      }
      candidates.push(simId);
    }

    let narrowed = candidates;
    if (narrowed.length > 1) {
      const titled = narrowed.filter((cid) => {
        const s = simMap.get(cid);
        return s ? s.title === node.title : false;
      });
      if (titled.length > 0) narrowed = titled;
    }
    if (narrowed.length === 1) {
      const cid = narrowed[0];
      setMapping(node.id, cid);
      nodeToRealCid.set(node.id, cid);
      usedChromeIds.add(cid);
    }
  }

  const adoptedMapping: MappingState = { byChromeId, byNodeId };
  const nodeSimId = new Map<string, string>();
  for (const entry of nodeToRealCid) {
    nodeSimId.set(entry[0], entry[1]);
  }

  const parentStepRefs = (
    parentNodeId: string,
  ): { parentChromeId: string; parentNodeId?: string } => {
    if (isVirtualRoot(parentNodeId)) {
      return { parentChromeId: rootIds[parentNodeId as VirtualRootId] };
    }
    return {
      parentChromeId: nodeToRealCid.get(parentNodeId) ?? '',
      parentNodeId,
    };
  };

  const foldersToCreate = allTargetNodesSorted
    .filter((n) => n.kind === 'folder' && !nodeSimId.has(n.id))
    .sort((a, b) => {
      const da = targetDepth(a.id);
      const db = targetDepth(b.id);
      if (da !== db) return da - db;
      return (dfsOrder.get(a.id) ?? 0) - (dfsOrder.get(b.id) ?? 0);
    });

  for (const f of foldersToCreate) {
    const pref = parentStepRefs(f.parentId);
    const parentSimId = isVirtualRoot(f.parentId)
      ? rootIds[f.parentId as VirtualRootId]
      : nodeSimId.get(f.parentId)!;
    const step: ApplyStep = {
      op: 'createFolder',
      nodeId: f.id,
      parentChromeId: pref.parentChromeId,
      title: f.title,
      orderKey: f.orderKey,
    };
    if (pref.parentNodeId !== undefined) step.parentNodeId = pref.parentNodeId;
    steps.push(step);

    const simId = 'pending:' + f.id;
    simMap.set(simId, {
      simId,
      title: f.title,
      url: undefined,
      parentSimId,
      isFolder: true,
    });
    ensureArr(parentSimId).push(simId);
    nodeSimId.set(f.id, simId);
  }

  const bookmarksToCreate = allTargetNodesSorted
    .filter((n) => n.kind === 'bookmark' && !nodeSimId.has(n.id))
    .sort((a, b) => {
      const da = targetDepth(a.id);
      const db = targetDepth(b.id);
      if (da !== db) return da - db;
      return (dfsOrder.get(a.id) ?? 0) - (dfsOrder.get(b.id) ?? 0);
    });

  for (const b of bookmarksToCreate) {
    const pref = parentStepRefs(b.parentId);
    const parentSimId = isVirtualRoot(b.parentId)
      ? rootIds[b.parentId as VirtualRootId]
      : nodeSimId.get(b.parentId)!;
    const step: ApplyStep = {
      op: 'createBookmark',
      nodeId: b.id,
      parentChromeId: pref.parentChromeId,
      title: b.title,
      url: b.url ?? '',
      orderKey: b.orderKey,
    };
    if (pref.parentNodeId !== undefined) step.parentNodeId = pref.parentNodeId;
    steps.push(step);

    const simId = 'pending:' + b.id;
    simMap.set(simId, {
      simId,
      title: b.title,
      url: b.url ?? '',
      parentSimId,
      isFolder: false,
    });
    ensureArr(parentSimId).push(simId);
    nodeSimId.set(b.id, simId);
  }

  const sortedValidNodes = Object.keys(validTarget)
    .map((k) => validTarget[k])
    .sort((a, b) => (dfsOrder.get(a.id) ?? 0) - (dfsOrder.get(b.id) ?? 0));

  for (const n of sortedValidNodes) {
    if (!nodeToRealCid.has(n.id)) continue;
    const cid = nodeToRealCid.get(n.id)!;
    if (isProtectedChrome(cid)) continue;
    const s = simMap.get(cid);
    if (!s) continue;
    const changes: { title?: string; url?: string } = {};
    if (s.title !== n.title) changes.title = n.title;
    if (n.kind === 'bookmark') {
      const targetUrl = n.url ?? '';
      if (s.url !== targetUrl) changes.url = targetUrl;
    }
    if (Object.keys(changes).length > 0) {
      steps.push({ op: 'update', nodeId: n.id, chromeId: cid, changes });
      if (changes.title !== undefined) s.title = changes.title;
      if (changes.url !== undefined) s.url = changes.url;
    }
  }

  const containers: { id: string; depth: number; order: number }[] = [];
  for (const vr of VIRTUAL_ROOTS) containers.push({ id: vr, depth: 0, order: -1 });
  for (const n of sortedValidNodes) {
    if (n.kind === 'folder') {
      containers.push({ id: n.id, depth: targetDepth(n.id) + 1, order: dfsOrderOf(dfsOrder, n.id) });
    }
  }
  containers.sort((a, b) => (a.depth !== b.depth ? a.depth - b.depth : a.order - b.order));

  for (const container of containers) {
    const isRootContainer = isVirtualRoot(container.id);
    const targetSimParent = isRootContainer
      ? rootIds[container.id as VirtualRootId]
      : nodeSimId.get(container.id)!;
    const parentRefs = parentStepRefs(container.id);
    const arr = ensureArr(targetSimParent);
    const orderedTargetNodes = getChildren(validTarget, container.id);

    for (let i = 0; i < orderedTargetNodes.length; i++) {
      const t = orderedTargetNodes[i];
      if (!validTargetSet.has(t.id)) continue;
      const sId = nodeSimId.get(t.id)!;
      const s = simMap.get(sId)!;
      const curSimParent = s.parentSimId;
      const curArr = ensureArr(curSimParent);
      const curIdx = curArr.indexOf(sId);
      if (curSimParent === targetSimParent && curIdx === i) continue;

      if (curIdx >= 0) curArr.splice(curIdx, 1);
      const insertIdx = Math.min(i, arr.length);
      arr.splice(insertIdx, 0, sId);
      s.parentSimId = targetSimParent;

      const mv: ApplyStep = {
        op: 'move',
        nodeId: t.id,
        chromeId: sId,
        parentChromeId: parentRefs.parentChromeId,
        index: insertIdx,
      };
      if (parentRefs.parentNodeId !== undefined) mv.parentNodeId = parentRefs.parentNodeId;
      steps.push(mv);
    }
  }

  function dfsOrderOf(m: Map<string, number>, id: string): number {
    return m.get(id) ?? 0;
  }

  const removeCandidates: { nodeId: string; chromeId: string }[] = [];
  for (const nodeId of Object.keys(mapping.byNodeId)) {
    removeCandidates.push({ nodeId, chromeId: mapping.byNodeId[nodeId] });
  }
  removeCandidates.sort((a, b) => {
    const da = liveDepth(a.chromeId);
    const db = liveDepth(b.chromeId);
    if (da !== db) return db - da;
    return a.chromeId < b.chromeId ? -1 : a.chromeId > b.chromeId ? 1 : 0;
  });

  function liveDepth(chromeId: string): number {
    let d = 0;
    let curr: string | undefined = liveById.get(chromeId)?.parentId;
    const seen = new Set<string>([chromeId]);
    while (curr && !seen.has(curr)) {
      seen.add(curr);
      if (rootRealIds.has(curr)) break;
      d += 1;
      curr = liveById.get(curr)?.parentId;
    }
    return d;
  }

  for (const rc of removeCandidates) {
    const { nodeId, chromeId } = rc;
    if (validTargetSet.has(nodeId) || nodeId in target) continue;
    const mappedToNow = byChromeId[chromeId];
    if (mappedToNow !== undefined && validTargetSet.has(mappedToNow)) continue;
    const s = simMap.get(chromeId);
    if (!s) continue;
    if (isProtectedChrome(chromeId)) continue;

    if (s.isFolder) {
      const childrenLeft = ensureArr(chromeId).filter((cid) => simMap.has(cid));
      if (childrenLeft.length > 0) {
        warnings.push(
          `文件夹 chromeId=${chromeId}（节点 ${nodeId}）下仍有未迁移的存活子节点，已跳过删除以保护数据`,
        );
        continue;
      }
    }

    steps.push({ op: 'remove', nodeId, chromeId, isFolder: s.isFolder });
    const parentArr = ensureArr(s.parentSimId);
    const idx = parentArr.indexOf(chromeId);
    if (idx >= 0) parentArr.splice(idx, 1);
    simMap.delete(chromeId);
    simChildren.delete(chromeId);
  }

  return { steps, warnings, adoptedMapping };
}

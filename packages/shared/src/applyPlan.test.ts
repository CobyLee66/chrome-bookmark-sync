import { describe, it, expect } from 'vitest';
import { planApply } from './applyPlan';
import type { LiveChromeNode, ApplyStep } from './applyPlan';
import { getChildren, isVirtualRoot, validateTreeHealth } from './tree';
import { VIRTUAL_ROOTS } from './types';
import type { MappingState, NodeMap, RootIdMap, SyncNode, VirtualRootId } from './types';

const rootIds: RootIdMap = {
  'root:bar': 'r-bar',
  'root:other': 'r-other',
  'root:mobile': 'r-mobile',
};

function chromeRoots(): LiveChromeNode[] {
  return [
    { id: '0', title: '', parentId: '', index: 0 },
    { id: 'r-bar', title: '书签栏', parentId: '0', index: 0, folderType: 'bookmarks-bar' },
    { id: 'r-other', title: '其他书签', parentId: '0', index: 1, folderType: 'other' },
    { id: 'r-mobile', title: '移动书签', parentId: '0', index: 2, folderType: 'mobile' },
  ];
}

function liveBm(id: string, parentId: string, title: string, url: string, index: number): LiveChromeNode {
  return { id, title, url, parentId, index };
}

function liveFolder(id: string, parentId: string, title: string, index: number): LiveChromeNode {
  return { id, title, parentId, index };
}

function nodeBm(id: string, parentId: string, title: string, url: string, orderKey: string): SyncNode {
  return {
    id,
    kind: 'bookmark',
    parentId,
    orderKey,
    title,
    url,
    stamps: {
      title: { wall: 100, seq: 1, clientId: 'c' },
      url: { wall: 100, seq: 1, clientId: 'c' },
      parent: { wall: 100, seq: 1, clientId: 'c' },
      order: { wall: 100, seq: 1, clientId: 'c' },
    },
  };
}

function nodeFolder(id: string, parentId: string, title: string, orderKey: string): SyncNode {
  return {
    id,
    kind: 'folder',
    parentId,
    orderKey,
    title,
    stamps: {
      title: { wall: 100, seq: 1, clientId: 'c' },
      parent: { wall: 100, seq: 1, clientId: 'c' },
      order: { wall: 100, seq: 1, clientId: 'c' },
    },
  };
}

function mapOf(entries: Record<string, string>): MappingState {
  const byChromeId: Record<string, string> = {};
  const byNodeId: Record<string, string> = { ...entries };
  for (const [n, c] of Object.entries(entries)) byChromeId[c] = n;
  return { byChromeId, byNodeId };
}

function executeSteps(
  initial: LiveChromeNode[],
  steps: ApplyStep[],
  adoptedMapping: MappingState,
): { nodes: Map<string, LiveChromeNode>; allMapped: Record<string, string> } {
  const nodes = new Map<string, LiveChromeNode>();
  for (const c of initial) nodes.set(c.id, { ...c });
  const dynamicNodeToChrome = new Map<string, string>(Object.entries(adoptedMapping.byNodeId));
  const outAllMapped: Record<string, string> = { ...adoptedMapping.byNodeId };
  let nextCid = 50000;

  const childrenArr = (parentCid: string): LiveChromeNode[] => {
    return Array.from(nodes.values())
      .filter((n) => n.parentId === parentCid)
      .sort((a, b) => a.index - b.index || (a.id < b.id ? -1 : 1));
  };
  const applyOrder = (parentCid: string, orderedIds: string[]) => {
    orderedIds.forEach((id, idx) => {
      const n = nodes.get(id)!;
      n.parentId = parentCid;
      n.index = idx;
    });
  };

  for (const step of steps) {
    if (step.op === 'createFolder' || step.op === 'createBookmark') {
      const actualParent = step.parentNodeId
        ? dynamicNodeToChrome.get(step.parentNodeId) ?? step.parentChromeId
        : step.parentChromeId;
      expect(actualParent, '新建步骤的父 chromeId 必须能解析').toBeTruthy();
      const id = String(nextCid++);
      const node: LiveChromeNode =
        step.op === 'createFolder'
          ? { id, title: step.title, parentId: actualParent, index: childrenArr(actualParent).length }
          : { id, title: step.title, url: step.url, parentId: actualParent, index: childrenArr(actualParent).length };
      nodes.set(id, node);
      applyOrder(actualParent, childrenArr(actualParent).map((n) => n.id));
      dynamicNodeToChrome.set(step.nodeId, id);
      outAllMapped[step.nodeId] = id;
    } else if (step.op === 'update') {
      const cid = dynamicNodeToChrome.get(step.nodeId) ?? step.chromeId;
      const n = nodes.get(cid);
      expect(n, 'update 目标必须存在').toBeDefined();
      if (step.changes.title !== undefined) n!.title = step.changes.title;
      if (step.changes.url !== undefined) n!.url = step.changes.url;
    } else if (step.op === 'move') {
      const cid = dynamicNodeToChrome.get(step.nodeId) ?? step.chromeId;
      const n = nodes.get(cid);
      expect(n, 'move 目标必须存在').toBeDefined();
      const targetParent = step.parentNodeId
        ? dynamicNodeToChrome.get(step.parentNodeId) ?? step.parentChromeId
        : step.parentChromeId;
      const oldParent = n!.parentId;
      const oldList = childrenArr(oldParent).filter((x) => x.id !== cid).map((x) => x.id);
      applyOrder(oldParent, oldList);
      const tList = childrenArr(targetParent).filter((x) => x.id !== cid).map((x) => x.id);
      const insertAt = Math.min(Math.max(0, step.index), tList.length);
      tList.splice(insertAt, 0, cid);
      applyOrder(targetParent, tList);
    } else if (step.op === 'remove') {
      // 模拟 Chrome removeTree 级联语义
      const toDelete: string[] = [];
      const collect = (cid: string) => {
        if (toDelete.includes(cid)) return;
        toDelete.push(cid);
        for (const child of childrenArr(cid)) collect(child.id);
      };
      if (nodes.has(step.chromeId)) {
        const oldP = nodes.get(step.chromeId)!.parentId;
        collect(step.chromeId);
        for (const id of toDelete) nodes.delete(id);
        applyOrder(oldP, childrenArr(oldP).map((x) => x.id));
      }
    }
  }
  return { nodes, allMapped: outAllMapped };
}

function assertFinalMatchesTarget(
  finalNodes: Map<string, LiveChromeNode>,
  target: NodeMap,
  allMapped: Record<string, string>,
) {
  for (const id of Object.keys(target)) {
    const t = target[id];
    const cid = allMapped[id];
    expect(cid, `目标节点 ${id} 应有映射`).toBeTruthy();
    const live = finalNodes.get(cid!);
    expect(live, `目标节点 ${id} 对应的 Chrome 节点应存活`).toBeDefined();
    expect(live!.title).toBe(t.title);
    if (t.kind === 'bookmark') expect(live!.url).toBe(t.url ?? '');
    else expect(live!.url).toBeUndefined();
    const expectedParent = isVirtualRoot(t.parentId)
      ? rootIds[t.parentId as VirtualRootId]
      : allMapped[t.parentId];
    expect(live!.parentId).toBe(expectedParent);
  }

  // 校验每个容器下目标子节点相对顺序与目标严格一致
  const containers = [...VIRTUAL_ROOTS, ...Object.values(target).filter((n) => n.kind === 'folder').map((n) => n.id)];
  for (const cId of containers) {
    const realParent = isVirtualRoot(cId)
      ? rootIds[cId as VirtualRootId]
      : allMapped[cId];
    const targetChildrenIds = getChildren(target, cId).map((n) => n.id);
    const cidToNodeId = new Map<string, string>();
    for (const nid of targetChildrenIds) cidToNodeId.set(allMapped[nid], nid);
    const liveOrdered = Array.from(finalNodes.values())
      .filter((n) => n.parentId === realParent && cidToNodeId.has(n.id))
      .sort((a, b) => a.index - b.index)
      .map((n) => cidToNodeId.get(n.id)!);
    expect(liveOrdered).toEqual(targetChildrenIds);
  }
}

describe('planApply 综合与删目录场景', () => {
  it('综合场景：跨父移动、新建父内书签、改名与删除，执行后与 target 一致', () => {
    const initial: LiveChromeNode[] = [
      ...chromeRoots(),
      liveFolder('c1', 'r-bar', '旧文件夹', 0),
      liveBm('c2', 'r-bar', '保留书签', 'https://keep.com/', 1),
      liveBm('c3', 'r-bar', '旧标题', 'https://ren.com/', 2),
      liveBm('c4', 'r-bar', '移动目标', 'https://moved.com/', 3),
      liveBm('c5', 'r-bar', '删掉我', 'https://del.com/', 4),
      { id: 'cManaged', title: '托管', url: 'https://m.com/', parentId: 'r-bar', index: 5, unmodifiable: 'managed' },
      liveBm('cLocal', 'r-bar', '本地未映射新增', 'https://local-only.com/', 6),
    ];
    const mapping = mapOf({ fA: 'c1', bKeep: 'c2', bRen: 'c3', bMove: 'c4', bOldDel: 'c5' });
    const target: NodeMap = {
      fA: nodeFolder('fA', 'root:bar', '新文件夹名', 'k1'),
      bKeep: nodeBm('bKeep', 'root:bar', '保留书签', 'https://keep.com/', 'k2'),
      bRen: nodeBm('bRen', 'root:bar', '新标题', 'https://ren.com/', 'k3'),
      bNew: nodeBm('bNew', 'root:bar', '新加书签', 'https://brand-new.com/', 'k4'),
      fB: nodeFolder('fB', 'root:other', '全新文件夹', 'k1'),
      bMove: nodeBm('bMove', 'fB', '移动目标', 'https://moved.com/', 'k1'),
      bInB: nodeBm('bInB', 'fB', '新目录子书签', 'https://in-b.com/', 'k2'),
    };

    const plan = planApply({ target, currentFlat: initial, rootIds, mapping });
    const exec = executeSteps(initial, plan.steps, plan.adoptedMapping);
    assertFinalMatchesTarget(exec.nodes, target, exec.allMapped);

    expect(exec.nodes.has('c5')).toBe(false);
    expect(exec.nodes.get('cManaged')?.title).toBe('托管');
    expect(exec.nodes.get('cLocal')?.title).toBe('本地未映射新增');
    const createInB = plan.steps.find((s) => s.op === 'createBookmark' && s.nodeId === 'bInB');
    expect(createInB?.op).toBe('createBookmark');
    expect(createInB && createInB.op === 'createBookmark' ? createInB.parentNodeId : undefined).toBe('fB');
  });

  it('删除文件夹前先把存活目标子节点 move 出；含未映射残留子节点的目录不删并 warning', () => {
    const initial: LiveChromeNode[] = [
      ...chromeRoots(),
      liveFolder('F1', 'r-bar', '待删目录一', 0),
      liveBm('c1', 'F1', '子一', 'https://c1.com/', 0),
      liveBm('c2', 'F1', '子二', 'https://c2.com/', 1),
      liveFolder('F2', 'r-bar', '残留目录二', 1),
      liveBm('uChild', 'F2', '未映射子项', 'https://u.com/', 0),
    ];
    const mapping = mapOf({ fDel1: 'F1', b1: 'c1', b2: 'c2', fDel2: 'F2' });
    const target: NodeMap = {
      b1: nodeBm('b1', 'root:bar', '子一', 'https://c1.com/', 'k1'),
      b2: nodeBm('b2', 'root:other', '子二', 'https://c2.com/', 'k1'),
    };

    const plan = planApply({ target, currentFlat: initial, rootIds, mapping });
    const movesB1 = plan.steps.findIndex((s) => s.nodeId === 'b1' && s.op === 'move');
    const removeF1 = plan.steps.findIndex((s) => s.op === 'remove' && s.chromeId === 'F1');
    expect(movesB1).toBeGreaterThanOrEqual(0);
    expect(removeF1).toBeGreaterThan(movesB1);
    const hasRemoveF2 = plan.steps.some((s) => s.op === 'remove' && s.chromeId === 'F2');
    expect(hasRemoveF2).toBe(false);
    expect(plan.warnings.length).toBeGreaterThan(0);

    const exec = executeSteps(initial, plan.steps, plan.adoptedMapping);
    expect(exec.nodes.has('F1')).toBe(false);
    expect(exec.nodes.has('c1')).toBe(true);
    expect(exec.nodes.has('c2')).toBe(true);
    expect(exec.nodes.has('F2')).toBe(true);
    expect(exec.nodes.has('uChild')).toBe(true);
  });
});

describe('planApply 保护、吸附与健康边界', () => {
  it('虚拟根、根目录、unmodifiable 与 protectedChromeIds 节点绝不 remove/move/update', () => {
    const initial: LiveChromeNode[] = [
      ...chromeRoots(),
      { id: 'uManaged', title: '托管', url: 'https://u.com/', parentId: 'r-bar', index: 0, unmodifiable: 'managed' },
      liveBm('p1', 'r-bar', '保护名单里的', 'https://p1.com/', 1),
    ];
    const mapping = mapOf({
      rootNode: 'r-bar',
      zeroNode: '0',
      managedNode: 'uManaged',
      protectedNode: 'p1',
    });
    const target: NodeMap = {};
    const plan = planApply({
      target,
      currentFlat: initial,
      rootIds: rootIds,
      mapping,
      protectedChromeIds: ['p1'],
    });
    const forbidden = new Set(['r-bar', 'r-other', 'r-mobile', '0', 'uManaged', 'p1']);
    for (const s of plan.steps) {
      if (s.op === 'remove' || s.op === 'update' || s.op === 'move') {
        expect(forbidden.has(s.chromeId)).toBe(false);
      }
    }
    const exec = executeSteps(initial, plan.steps, plan.adoptedMapping);
    for (const id of forbidden) expect(exec.nodes.has(id)).toBe(true);
  });

  it('同父同 URL 与同名文件夹吸附避免重复 create，新子书签落进已吸附父目录', () => {
    const initial: LiveChromeNode[] = [
      ...chromeRoots(),
      liveBm('liveA', 'r-bar', 'A', 'https://a.com/', 0),
      liveFolder('liveF', 'r-bar', '同步目录', 1),
    ];
    const mapping = mapOf({});
    const target: NodeMap = {
      nA: nodeBm('nA', 'root:bar', 'A', 'https://a.com', 'k1'),
      nF: nodeFolder('nF', 'root:bar', '同步目录', 'k2'),
      nChild: nodeBm('nChild', 'nF', '子', 'https://child.com/', 'k1'),
    };

    const plan = planApply({ target, currentFlat: initial, rootIds, mapping });
    expect(plan.adoptedMapping.byNodeId['nA']).toBe('liveA');
    expect(plan.adoptedMapping.byChromeId['liveA']).toBe('nA');
    expect(plan.adoptedMapping.byNodeId['nF']).toBe('liveF');
    expect(plan.steps.some((s) => s.op === 'createBookmark' && s.nodeId === 'nA')).toBe(false);
    expect(plan.steps.some((s) => s.op === 'createFolder' && s.nodeId === 'nF')).toBe(false);

    const exec = executeSteps(initial, plan.steps, plan.adoptedMapping);
    expect(exec.nodes.get('liveA')?.parentId).toBe('r-bar');
    expect(exec.nodes.get('liveF')?.title).toBe('同步目录');
  });

  it('不健康目标跳过且告警；同指纹多候选歧义时不吸附', () => {
    const targetCycle: NodeMap = {
      c1: nodeFolder('c1', 'c2', 'C1', 'k1'),
      c2: nodeFolder('c2', 'c1', 'C2', 'k2'),
    };
    const p1 = planApply({ target: targetCycle, currentFlat: chromeRoots(), rootIds, mapping: mapOf({}) });
    expect(p1.warnings.length).toBeGreaterThan(0);
    expect(p1.steps).toEqual([]);

    const initial: LiveChromeNode[] = [
      ...chromeRoots(),
      liveBm('u1', 'r-bar', '同名', 'https://dup.com/', 0),
      liveBm('u2', 'r-bar', '同名', 'https://dup.com/', 1),
    ];
    const target: NodeMap = { n: nodeBm('n', 'root:bar', '同名', 'https://dup.com/', 'k1') };
    const p2 = planApply({ target, currentFlat: initial, rootIds, mapping: mapOf({}) });
    expect(p2.adoptedMapping.byNodeId['n']).toBeUndefined();
    expect(p2.steps.some((s) => s.op === 'createBookmark' && s.nodeId === 'n')).toBe(true);
  });
});

describe('planApply 移入已有目录与无序旧兄弟排序', () => {
  it('既有书签跨父移入已有目录并插入中间位置，同容器旧顺序错乱时重排正确', () => {
    const initial: LiveChromeNode[] = [
      ...chromeRoots(),
      liveFolder('fc', 'r-bar', '目录', 0),
      liveBm('k1c', 'r-bar', 'K1', 'https://k1.com/', 1),
      liveBm('k2c', 'r-bar', 'K2', 'https://k2.com/', 2),
      liveBm('mc', 'r-bar', '移入目录', 'https://move-in.com/', 3),
      liveBm('inC', 'fc', '目录内原有', 'https://inc.com/', 0),
    ];
    const mapping = mapOf({ f: 'fc', k1: 'k1c', k2: 'k2c', m: 'mc', inner: 'inC' });
    const target: NodeMap = {
      f: nodeFolder('f', 'root:bar', '目录', 'k0'),
      m: nodeBm('m', 'f', '移入目录', 'https://move-in.com/', 'k1'),
      inner: nodeBm('inner', 'f', '目录内原有', 'https://inc.com/', 'k2'),
      k2: nodeBm('k2', 'root:bar', 'K2', 'https://k2.com/', 'k1'),
      k1: nodeBm('k1', 'root:bar', 'K1', 'https://k1.com/', 'k2'),
    };
    const plan = planApply({ target, currentFlat: initial, rootIds, mapping });
    const exec = executeSteps(initial, plan.steps, plan.adoptedMapping);
    assertFinalMatchesTarget(exec.nodes, target, exec.allMapped);
  });
});

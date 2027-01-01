import { describe, it, expect } from 'vitest';
import { merge, finalizeWithDecisions } from './merge';
import { createStampFactory } from './stamp';
import { validateTreeHealth, cloneTree, compareTreesForStats, getChildren } from './tree';
import type { MergeConflict, NodeMap, ResolutionRecord, Stamp, SyncNode } from './types';

function stamp(wall: number, clientId = 'c', seq = 1): Stamp {
  return { wall, seq, clientId };
}

function makeBm(
  id: string,
  parentId: string,
  title: string,
  url = 'https://example.com/' + id,
  wall = 100,
  orderKey = 'k-' + id,
): SyncNode {
  return {
    id,
    kind: 'bookmark',
    parentId,
    orderKey,
    title,
    url,
    stamps: {
      title: stamp(wall, 'base', 1),
      url: stamp(wall, 'base', 2),
      parent: stamp(wall, 'base', 3),
      order: stamp(wall, 'base', 4),
    },
  };
}

function makeFolder(id: string, parentId: string, title: string, wall = 100): SyncNode {
  return {
    id,
    kind: 'folder',
    parentId,
    orderKey: 'k-' + id,
    title,
    stamps: {
      title: stamp(wall, 'base', 1),
      parent: stamp(wall, 'base', 2),
      order: stamp(wall, 'base', 3),
    },
  };
}

function withTitle(n: SyncNode, title: string, wall: number, clientId: string): SyncNode {
  const out: SyncNode = { ...n, title, stamps: { ...n.stamps, title: stamp(wall, clientId, 10) } };
  return out;
}

function expectHealthy(tree: NodeMap) {
  const h = validateTreeHealth(tree);
  expect(h.orphanIds).toEqual([]);
  expect(h.cycleIds).toEqual([]);
  expect(h.invalidNodeIds).toEqual([]);
}

describe('merge 三方合并核心语义', () => {
  it('场景1 核心例子：未改一方让位于删除/修改一方；A 删 B 未改直接删', () => {
    const base: NodeMap = { x: makeBm('x', 'root:bar', 'old') };
    const aUnchanged = cloneTree(base);
    const bDeleted: NodeMap = {};

    const r1 = merge(base, aUnchanged, bDeleted);
    expect('x' in r1.tree).toBe(false);
    expect(r1.conflicts).toEqual([]);

    const bModified = { x: withTitle(base.x, 'B新标题', 500, 'B') };
    const r2 = merge(base, aUnchanged, bModified);
    expect(r2.conflicts).toEqual([]);
    expect(r2.tree.x.title).toBe('B新标题');

    // A 删 B 未改
    const r3 = merge(base, bDeleted, cloneTree(base));
    expect('x' in r3.tree).toBe(false);
    expect(r3.conflicts).toEqual([]);

    // 存活方若同时有移动（位置改变）也算修改 -> modify-delete 冲突
    const movedSurvivor = { x: { ...base.x, parentId: 'root:other' } };
    const r4 = merge(base, movedSurvivor, bDeleted);
    expect(r4.conflicts).toHaveLength(1);
    expect(r4.conflicts[0].kind).toBe('modify-delete');
  });

  it('场景2 双方同改字段冲突、同值自动合并、非重叠字段合并与 strictNodeConflict', () => {
    const base = { x: makeBm('x', 'root:bar', 'base') };
    const ours = { x: withTitle(base.x, 'oursTitle', 200, 'A') };
    const theirs = { x: withTitle(base.x, 'theirsTitle', 300, 'B') };

    const c1 = merge(base, ours, theirs);
    expect(c1.conflicts).toHaveLength(1);
    expect(c1.conflicts[0].kind).toBe('title');
    expect(c1.conflicts[0].fields).toEqual(['title']);
    expect(c1.tree.x.title).toBe('oursTitle'); // ours 占位

    // 双方改成相同值
    const sameOurs = { x: withTitle(base.x, 'same', 200, 'A') };
    const sameTheirs = { x: withTitle(base.x, 'same', 300, 'B') };
    const rSame = merge(base, sameOurs, sameTheirs);
    expect(rSame.conflicts).toEqual([]);
    expect(rSame.tree.x.title).toBe('same');

    // A 改 title，B 改 url（bookmark）非严格合并
    const oursT = { x: withTitle(base.x, 'A标题', 210, 'A') };
    const theirsU: NodeMap = {
      x: { ...base.x, url: 'https://b-new.com/', stamps: { ...base.x.stamps, url: stamp(220, 'B', 5) } },
    };
    const rNonStrict = merge(base, oursT, theirsU);
    expect(rNonStrict.conflicts).toEqual([]);
    expect(rNonStrict.tree.x.title).toBe('A标题');
    expect(rNonStrict.tree.x.url).toBe('https://b-new.com/');

    // 严格模式报冲突
    const rStrict = merge(base, oursT, theirsU, { strictNodeConflict: true });
    expect(rStrict.conflicts.length).toBeGreaterThan(0);

    // newest-wins 按 Stamp 新者胜
    const rNewest = merge(base, ours, theirs, { conflictPolicy: 'newest-wins' });
    expect(rNewest.conflicts).toEqual([]);
    expect(rNewest.tree.x.title).toBe('theirsTitle');
    expect(rNewest.resolutions).toHaveLength(1);
    expect(rNewest.resolutions[0].choice).toBe('auto-newest');
    expect(rNewest.resolutions[0].resultNode?.title).toBe('theirsTitle');

    // 反过来 ours 更新则 ours 胜
    const base2 = { x: makeBm('x', 'root:bar', 'base') };
    const oNew = { x: withTitle(base2.x, '较新的Ours', 500, 'A') };
    const tOld = { x: withTitle(base2.x, '较旧的Theirs', 400, 'B') };
    const rNewest3 = merge(base2, oNew, tOld, { conflictPolicy: 'newest-wins' });
    expect(rNewest3.conflicts).toEqual([]);
    expect(rNewest3.tree.x.title).toBe('较新的Ours');
  });

  it('merge 深拷贝输入且不修改入参', () => {
    const base = { x: makeBm('x', 'root:bar', 'base') };
    const ours = { x: withTitle(base.x, 'O', 200, 'A') };
    const theirs = { x: withTitle(base.x, 'T', 300, 'B') };
    const bs = JSON.stringify(base);
    const os = JSON.stringify(ours);
    const ts = JSON.stringify(theirs);
    const res = merge(base, ours, theirs);
    res.tree.x.title = 'mutated';
    expect(JSON.stringify(base)).toBe(bs);
    expect(JSON.stringify(ours)).toBe(os);
    expect(JSON.stringify(theirs)).toBe(ts);
  });
});

describe('modify-delete 冲突与 newest-wins 删除时间戳', () => {
  it('A 删 B 改标题 -> modify-delete 冲突，finalize 各决策后树健康且记录完整', () => {
    const base = { x: makeBm('x', 'root:bar', 'base') };
    const oursDel: NodeMap = {};
    const theirsMod = { x: withTitle(base.x, 'B改标题', 500, 'B') };

    const m = merge(base, oursDel, theirsMod);
    expect(m.conflicts).toHaveLength(1);
    const c = m.conflicts[0];
    expect(c.kind).toBe('modify-delete');
    expect(c.fields).toEqual(['existence']);
    expect(c.ours.exists).toBe(false);
    expect(c.theirs.exists).toBe(true);
    expect(c.ours.node).toBeUndefined();
    expect('x' in m.tree).toBe(false); // ours 侧状态占位

    const sf = createStampFactory('author-client', 1);

    const fKeep = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions: { [c.id]: { type: 'theirs' } },
      stampFactory: sf,
      authorClientId: 'client1',
    });
    expect(fKeep.unresolved).toEqual([]);
    expect(fKeep.tree.x?.title).toBe('B改标题');
    expectHealthy(fKeep.tree);
    expect(fKeep.resolutions).toHaveLength(1);
    expect(fKeep.resolutions[0].choice).toBe('theirs');
    expect(fKeep.resolutions[0].resultNode?.title).toBe('B改标题');

    const fOurs = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions: { [c.id]: { type: 'ours' } },
      stampFactory: createStampFactory('author-client', 1),
      authorClientId: 'client1',
    });
    expect('x' in fOurs.tree).toBe(false);
    expectHealthy(fOurs.tree);

    const fCustom = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions: {
        [c.id]: { type: 'custom', title: '自定义', url: 'https://custom.com/', parentId: 'root:other' },
      },
      stampFactory: createStampFactory('author-client', 1),
      authorClientId: 'client1',
    });
    expect(fCustom.tree.x?.title).toBe('自定义');
    expect(fCustom.tree.x?.url).toBe('https://custom.com/');
    expect(fCustom.tree.x?.parentId).toBe('root:other');
    expectHealthy(fCustom.tree);
    expect(fCustom.unresolved).toEqual([]);
    expect(fCustom.resolutions[0].choice).toBe('custom');

    const fDel = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions: { [c.id]: { type: 'delete' } },
      stampFactory: createStampFactory('author-client', 1),
      authorClientId: 'client1',
    });
    expect('x' in fDel.tree).toBe(false);
    expectHealthy(fDel.tree);
  });

  it('newest-wins 配合 deletionStamps：删除较新则删、修改较新则留；无删除 Stamp 不自动处理', () => {
    const base = { x: makeBm('x', 'root:bar', 'base', undefined, 100) };
    const oursDel: NodeMap = {};
    const theirsMod = {
      x: { ...base.x, title: 'B改', stamps: { ...base.x.stamps, title: stamp(200, 'B', 1) } },
    };

    const noCtx = merge(base, oursDel, theirsMod, { conflictPolicy: 'newest-wins' });
    expect(noCtx.conflicts).toHaveLength(1);

    const delNewer = merge(
      base,
      oursDel,
      theirsMod,
      { conflictPolicy: 'newest-wins' },
      [],
      { oursDeletionStamps: { x: stamp(300, 'A', 1) } },
    );
    expect(delNewer.conflicts).toEqual([]);
    expect('x' in delNewer.tree).toBe(false);
    expect(delNewer.resolutions).toHaveLength(1);
    expect(delNewer.resolutions[0].resultNode).toBeNull();

    const delOlder = merge(
      base,
      oursDel,
      theirsMod,
      { conflictPolicy: 'newest-wins' },
      [],
      { oursDeletionStamps: { x: stamp(150, 'A', 1) } },
    );
    expect(delOlder.conflicts).toEqual([]);
    expect(delOlder.tree.x.title).toBe('B改');

    // theirsDeletionStamps 分支
    const base2 = { x: makeBm('x', 'root:bar', 'base', undefined, 100) };
    const delNewer2 = merge(
      base2,
      { x: withTitle(base2.x, 'A改', 200, 'A') },
      {},
      { conflictPolicy: 'newest-wins' },
      [],
      { theirsDeletionStamps: { x: stamp(400, 'B', 1) } },
    );
    expect(delNewer2.conflicts).toEqual([]);
    expect('x' in delNewer2.tree).toBe(false);
  });
});

describe('文件夹删除展开、记忆闭环与指纹复用', () => {
  it('场景4 文件夹 F 删除展开：未改子项随删，修改子项 modify-delete 带 groupFolderId，定稿保留后健康', () => {
    const F = makeFolder('F', 'root:bar', '被删文件夹');
    const c1 = makeBm('c1', 'F', '未改子项');
    const c2 = makeBm('c2', 'F', '原c2标题');
    const base: NodeMap = { F, c1, c2 };

    const ours: NodeMap = {}; // 删除展开：F、c1、c2 全不在 ours
    const theirs: NodeMap = {
      F: cloneTree({ F }).F,
      c1: cloneTree({ c1 }).c1,
      c2: withTitle(c2, 'c2被B改过', 600, 'B'),
    };

    const m = merge(base, ours, theirs);
    const c2Conf = m.conflicts.find((c) => c.nodeId === 'c2');
    expect(c2Conf).toBeDefined();
    expect(c2Conf!.kind).toBe('modify-delete');
    expect(c2Conf!.groupFolderId).toBe('F');
    expect(c2Conf!.groupFolderTitle).toBe('被删文件夹');
    expect(m.conflicts.some((c) => c.nodeId === 'F')).toBe(false);
    expect(m.conflicts.some((c) => c.nodeId === 'c1')).toBe(false);
    expect('F' in m.tree).toBe(false);
    expect('c1' in m.tree).toBe(false);

    // ours 删除侧 -> 保留修改方用 theirs 决策
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions: { [c2Conf!.id]: { type: 'theirs' } },
      stampFactory: createStampFactory('resolver', 1),
      authorClientId: 'resolver',
    });
    expect(fin.unresolved).toEqual([]);
    expect(fin.tree.c2).toBeDefined();
    expect(fin.tree.c2.title).toBe('c2被B改过');
    expect(fin.tree.c2.parentId).not.toBe('F');
    expectHealthy(fin.tree);
  });

  it('场景5 三端同步闭环：冲突 custom 解决后推入 resolvedTree，其它端自动合并不重复弹冲突', () => {
    const xBase = makeBm('x', 'root:bar', 'base');
    const base: NodeMap = { x: xBase };
    const aTheirs: NodeMap = { x: withTitle(xBase, 'A', 200, 'clientA') };
    const bOurs: NodeMap = { x: withTitle(xBase, 'B', 150, 'clientB') };

    const m = merge(base, bOurs, aTheirs);
    expect(m.conflicts).toHaveLength(1);
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions: { [m.conflicts[0].id]: { type: 'custom', title: 'R', parentId: 'root:bar' } },
      stampFactory: createStampFactory('resolver', 1),
      authorClientId: 'resolver-client',
    });
    expect(fin.unresolved).toEqual([]);
    expect(fin.tree.x.title).toBe('R');
    const resolvedTree = fin.tree;
    const resolutions = fin.resolutions;
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0].resultNode?.title).toBe('R');

    const xBTree: NodeMap = { x: JSON.parse(JSON.stringify(bOurs.x)) as SyncNode };

    // B 端：base 为 xBTree，本地未再改仍为 xBTree，远端为 resolvedTree
    const bSync = merge(xBTree, xBTree, resolvedTree);
    expect(bSync.conflicts).toEqual([]);
    expect(bSync.tree.x.title).toBe('R');

    // 第三方 C：base 为原 base('base')，本地未改
    const cSync = merge(base, cloneTree(base), resolvedTree);
    expect(cSync.conflicts).toEqual([]);
    expect(cSync.tree.x.title).toBe('R');

    // A 端：base 与本地均已是 resolvedTree
    const aSync = merge(resolvedTree, cloneTree(resolvedTree), cloneTree(resolvedTree));
    expect(aSync.conflicts).toEqual([]);
    expect(aSync.tree.x.title).toBe('R');
    expect(aSync.resolutions).toEqual([]);
  });

  it('场景6 同 fingerprint 记忆复用（跨 Stamp 时间戳），reuseResolutions:false 时不复用', () => {
    const xBase = makeBm('x', 'root:bar', 'base');
    const base: NodeMap = { x: xBase };
    const firstM = merge(
      base,
      { x: withTitle(xBase, 'B', 150, 'B') },
      { x: withTitle(xBase, 'A', 200, 'A') },
    );
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree: firstM.tree,
      conflicts: firstM.conflicts,
      decisions: { [firstM.conflicts[0].id]: { type: 'custom', title: 'R', parentId: 'root:bar' } },
      stampFactory: createStampFactory('resolver', 5),
      authorClientId: 'resolver',
    });
    const known: ResolutionRecord[] = fin.resolutions;

    const base2: NodeMap = { x: makeBm('x', 'root:bar', 'base', undefined, 100) };
    base2.x.stamps.title = stamp(12345, 'other', 77);
    const ours2: NodeMap = { x: withTitle(base2.x, 'B', 88888, 'devB') };
    const theirs2: NodeMap = { x: withTitle(base2.x, 'A', 77777, 'devA') };

    const reuse = merge(base2, ours2, theirs2, { reuseResolutions: true }, known);
    expect(reuse.conflicts).toEqual([]);
    expect(reuse.tree.x.title).toBe('R');
    expect(reuse.resolutions.length).toBeGreaterThanOrEqual(1);

    const noReuse = merge(base2, ours2, theirs2, { reuseResolutions: false }, known);
    expect(noReuse.conflicts).toHaveLength(1);
    expect(noReuse.conflicts[0].kind).toBe('title');
  });
});

describe('环、孤儿与并发去重', () => {
  it('场景7 非重叠移动 A 把 X 移进 Y、B 把 Y 移进 X 不静默产生健康合并树，定稿后无环无孤儿', () => {
    const X = makeFolder('X', 'root:bar', 'X');
    const Y = makeFolder('Y', 'root:bar', 'Y');
    const base: NodeMap = { X, Y };
    const ours: NodeMap = {
      X: { ...X, parentId: 'Y' },
      Y: cloneTree({ Y }).Y,
    };
    const theirs: NodeMap = {
      X: cloneTree({ X }).X,
      Y: { ...Y, parentId: 'X' },
    };
    const m = merge(base, ours, theirs);
    expect(m.conflicts.length).toBeGreaterThan(0);

    const decisions: Record<string, { type: 'ours' }> = {};
    for (const c of m.conflicts) decisions[c.id] = { type: 'ours' };
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree: m.tree,
      conflicts: m.conflicts,
      decisions,
      stampFactory: createStampFactory('resolver', 1),
      authorClientId: 'r',
    });
    expectHealthy(fin.tree);

  });

  it('finalize 对多决策组合形成的环也能打破并保证健康', () => {
    const X = makeFolder('X', 'root:bar', 'X');
    const Y = makeFolder('Y', 'root:other', 'Y');
    const base: NodeMap = { X, Y };
    const mkC = (nodeId: string): MergeConflict => ({
      id: 'conf-' + nodeId,
      fingerprint: 'fp-' + nodeId,
      nodeId,
      kind: 'location',
      fields: ['parentId'],
      base: { exists: true, node: JSON.parse(JSON.stringify(base[nodeId])) as SyncNode },
      ours: { exists: true, node: JSON.parse(JSON.stringify(base[nodeId])) as SyncNode },
      theirs: { exists: true, node: JSON.parse(JSON.stringify(base[nodeId])) as SyncNode },
      parentCandidates: [],
      reason: '测试环冲突',
    });
    const cX = mkC('X');
    const cY = mkC('Y');
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree: cloneTree(base),
      conflicts: [cX, cY],
      decisions: {
        [cX.id]: { type: 'custom', title: 'X', parentId: 'Y' },
        [cY.id]: { type: 'custom', title: 'Y', parentId: 'X' },
      },
      stampFactory: createStampFactory('resolver', 1),
      authorClientId: 'r',
    });
    expectHealthy(fin.tree);
  });
});

describe('并发新增 URL 去重、未解决占位与 stats', () => {
  it('场景8 dedupeConcurrentUrl 折叠两端并发新增的相同 URL 书签', () => {
    const base: NodeMap = {};
    const ours: NodeMap = { id2: makeBm('id2', 'root:bar', 'ours标题', 'https://a.com/', 200) };
    const theirs: NodeMap = { id1: makeBm('id1', 'root:bar', 'theirs标题', 'https://a.com', 300) };
    const m = merge(base, ours, theirs);
    expect(m.conflicts).toEqual([]);
    const bms = Object.values(m.tree).filter((n) => n.kind === 'bookmark');
    expect(bms).toHaveLength(1);
    expect(bms[0].id).toBe('id1');
    expect(bms[0].title).toBe('theirs标题'); // 300 > 200 title stamp 较新
    expect(m.stats.added).toBe(1);
  });

  it('场景9 去重不误删 base 已有节点，orderKey 排序确定且 stats 与 compareTreesForStats 一致', () => {
    const baseBm = makeBm('baseNode', 'root:bar', '已有', 'https://a.com/', 50);
    const base: NodeMap = { baseNode: baseBm };
    const keepBaseOurs = cloneTree(base).baseNode;
    const keepBaseTheirs = cloneTree(base).baseNode;
    const ours: NodeMap = { baseNode: keepBaseOurs, zId: makeBm('zId', 'root:bar', 'O新增', 'https://a.com', 200, 'k2') };
    const theirs: NodeMap = { baseNode: keepBaseTheirs, aId: makeBm('aId', 'root:bar', 'T新增', 'https://a.com', 210, 'k3') };

    const m = merge(base, ours, theirs, { dedupeConcurrentUrl: true });
    expect('baseNode' in m.tree).toBe(true);
    const aBms = Object.values(m.tree).filter(
      (n) => n.kind === 'bookmark' && n.url && n.url.startsWith('https://a.com'),
    );
    expect(aBms).toHaveLength(2); // baseNode 保留 + 并发新增折叠为 1

    const ordered = getChildren(m.tree, 'root:bar');
    const keys = ordered.map((n) => n.orderKey);
    const sorted = [...keys].sort();
    expect(keys).toEqual(sorted);

    expect(m.stats).toEqual(compareTreesForStats(base, m.tree));

    const noDedupe = merge(base, ours, theirs, { dedupeConcurrentUrl: false });
    const noDedupeBms = Object.values(noDedupe.tree).filter((n) => n.kind === 'bookmark');
    expect(noDedupeBms).toHaveLength(3);
  });

  it('同一节点最多一条冲突，finalize 删除父后存活子节点自动迁移而不误删', () => {
    const F = makeFolder('F', 'root:bar', 'F');
    const child = makeBm('child', 'F', 'child');
    const base: NodeMap = { F, child };
    const autoMergedTree: NodeMap = { child: cloneTree({ child }).child };
    const conflict: MergeConflict = {
      id: 'c-del-F',
      fingerprint: 'fp-del-F',
      nodeId: 'F',
      kind: 'modify-delete',
      fields: ['existence'],
      base: { exists: true, node: JSON.parse(JSON.stringify(F)) as SyncNode },
      ours: { exists: false },
      theirs: { exists: true, node: JSON.parse(JSON.stringify(F)) as SyncNode },
      parentCandidates: [],
      reason: '删改冲突',
    };
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree,
      conflicts: [conflict],
      decisions: { [conflict.id]: { type: 'delete' } },
      stampFactory: createStampFactory('r', 1),
      authorClientId: 'r',
    });
    expect('F' in fin.tree).toBe(false);
    expect('child' in fin.tree).toBe(true);
    expect(fin.tree.child.parentId).toBe('root:bar');
    expectHealthy(fin.tree);
    expect(fin.resolutions[0].resultNode).toBeNull();
  });
});

describe('补充合并边界', () => {
  it('A 移动 X 而 B 改 Y 标题 -> 自动合并无冲突且 moved/modified 各计 1', () => {
    const X = makeFolder('X', 'root:bar', 'X');
    const Y = makeFolder('Y', 'root:bar', 'Y');
    const base: NodeMap = { X, Y };
    const ours: NodeMap = { X: { ...X, parentId: 'root:other' }, Y: cloneTree({ Y }).Y };
    const theirs: NodeMap = { X: cloneTree({ X }).X, Y: withTitle(Y, 'Y新名', 300, 'B') };
    const m = merge(base, ours, theirs);
    expect(m.conflicts).toEqual([]);
    expect(m.tree.X.parentId).toBe('root:other');
    expect(m.tree.Y.title).toBe('Y新名');
    expect(m.stats).toEqual({ added: 0, modified: 1, moved: 1, deleted: 0 });
    expectHealthy(m.tree);
  });

  it('parent-deleted 冲突直接定稿到合法父目录且保证健康', () => {
    const child = makeBm('ch', 'goneFolder', '孤儿项');
    const base: NodeMap = {
      goneFolder: makeFolder('goneFolder', 'root:bar', '已删父目录'),
      ch: child,
    };
    const conflict: MergeConflict = {
      id: 'pc1',
      fingerprint: 'fp-pc1',
      nodeId: 'ch',
      kind: 'parent-deleted',
      fields: ['parentId'],
      base: { exists: true, node: cloneTree(base).ch },
      ours: { exists: true, node: child },
      theirs: { exists: false },
      parentCandidates: [{ id: 'root:bar', pathLabel: '书签栏' }],
      reason: '目标父文件夹已被删除或不存在',
    };
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree: {},
      conflicts: [conflict],
      decisions: { [conflict.id]: { type: 'ours' } },
      stampFactory: createStampFactory('r', 1),
      authorClientId: 'r',
    });
    expectHealthy(fin.tree);
    expect(fin.tree.ch.parentId).toBe('root:bar');
  });
});

import { describe, it, expect } from 'vitest';
import { buildSmartAlignment, buildRemoteWinsOnboardingTarget } from './align';
import { finalizeWithDecisions, merge } from './merge';
import { createStampFactory } from './stamp';
import { cloneTree, compareTreesForStats, getChildren, isVirtualRoot, logicalTreeFingerprint, normalizeUrl, validateTreeHealth } from './tree';
import type { ConflictDecision, NodeMap, Stamp, SyncNode } from './types';

function stamp(wall: number, clientId = 'c', seq = 1): Stamp {
  return { wall, seq, clientId };
}

function bm(
  id: string,
  parentId: string,
  title: string,
  url: string,
  orderKey = 'k-' + id,
  wall = 100,
  clientId = 'remote',
): SyncNode {
  return {
    id,
    kind: 'bookmark',
    parentId,
    orderKey,
    title,
    url,
    stamps: {
      title: stamp(wall, clientId, 1),
      url: stamp(wall, clientId, 2),
      parent: stamp(wall, clientId, 3),
      order: stamp(wall, clientId, 4),
    },
  };
}

function folder(id: string, parentId: string, title: string, orderKey = 'k-' + id, wall = 100): SyncNode {
  return {
    id,
    kind: 'folder',
    parentId,
    orderKey,
    title,
    stamps: {
      title: stamp(wall, 'base', 1),
      parent: stamp(wall, 'base', 2),
      order: stamp(wall, 'base', 3),
    },
  };
}

function assertTreeWellFormed(tree: NodeMap): void {
  const h = validateTreeHealth(tree);
  expect(h.orphanIds).toEqual([]);
  expect(h.cycleIds).toEqual([]);
  expect(h.invalidNodeIds).toEqual([]);
  for (const n of Object.values(tree)) {
    expect(isVirtualRoot(n.id)).toBe(false);
    if (!isVirtualRoot(n.parentId)) {
      expect(tree[n.parentId]).toBeDefined();
      expect(tree[n.parentId].kind).toBe('folder');
    }
    for (const k of ['title', 'parent', 'order'] as const) {
      const s = n.stamps[k];
      expect(s && typeof s.wall === 'number' && typeof s.seq === 'number' && typeof s.clientId === 'string').toBe(true);
    }
    if (n.kind === 'bookmark') {
      expect(typeof n.url).toBe('string');
      expect(n.stamps.url && typeof n.stamps.url.wall === 'number').toBe(true);
    }
  }
  const parents = new Set<string>(['root:bar', 'root:other', 'root:mobile']);
  for (const n of Object.values(tree)) if (n.kind === 'folder') parents.add(n.id);
  for (const p of parents) {
    const kids = getChildren(tree, p);
    const keys = kids.map((k) => k.orderKey);
    expect(new Set(keys).size).toBe(keys.length);
  }
}

function buildScenario() {
  const remoteTree: NodeMap = {
    'z-remote-folder-work': folder('z-remote-folder-work', 'root:bar', '工作资料'),
    'z-remote-b1': bm('z-remote-b1', 'z-remote-folder-work', 'b1', 'https://example.com/b1', 'k1'),
    'z-remote-b2': bm('z-remote-b2', 'z-remote-folder-work', 'b2', 'https://example.com/b2', 'k2'),
    'z-remote-b3': bm('z-remote-b3', 'z-remote-folder-work', 'b3', 'https://example.com/b3', 'k3'),
    'z-remote-proj': folder('z-remote-proj', 'z-remote-folder-work', '项目甲', 'k4'),
    'z-remote-b4': bm('z-remote-b4', 'z-remote-proj', 'b4', 'https://example.com/b4', 'k1'),
    'z-remote-root1': bm('z-remote-root1', 'root:bar', 'rootBm1', 'https://root1.example.com/', 'k5'),
    'z-remote-root2': bm('z-remote-root2', 'root:other', 'rootBmOther', 'https://root2.example.com/', 'k1'),
  };

  const localTree: NodeMap = {
    'a-local-folder-work': folder('a-local-folder-work', 'root:bar', '工作资料', 'k0', 100),
    'a-local-b1': bm('a-local-b1', 'a-local-folder-work', 'b1-B新标题', 'https://example.com/b1', 'k1', 300, 'clientB'),
    'a-local-b2': bm('a-local-b2', 'a-local-folder-work', 'b2', 'https://example.com/b2', 'k2'),
    'a-local-b3': bm('a-local-b3', 'a-local-folder-work', 'b3', 'https://example.com/b3', 'k3'),
    'a-local-extra': bm('a-local-extra', 'a-local-folder-work', 'bLocal', 'https://b-local.example.com/', 'k9', 200, 'clientB'),
    'Lf2': folder('Lf2', 'root:bar', '本地资料', 'k6'),
    'a-local-b5': bm('a-local-b5', 'Lf2', 'b5', 'https://local-only.example.com/b5', 'k1', 200, 'clientB'),
    'Lf2-sub': folder('Lf2-sub', 'Lf2', '子层', 'k2'),
    'a-local-bsub': bm('a-local-bsub', 'Lf2-sub', 'bsub', 'https://local-only.example.com/sub', 'k1', 200, 'clientB'),
  };
  return { localTree, remoteTree };
}

describe('buildSmartAlignment 层级保持与 canonical ID 对齐', () => {
  it('端到端场景：不拍平目录、文件夹唯一、远端 nodeId 稳定、本机独有目录/书签完整保留', () => {
    const { localTree, remoteTree } = buildScenario();
    const aligned = buildSmartAlignment(localTree, remoteTree);
    assertTreeWellFormed(aligned.syntheticBase);
    assertTreeWellFormed(aligned.alignedLocal);
    assertTreeWellFormed(aligned.alignedRemote);

    const m = merge(aligned.syntheticBase, aligned.alignedLocal, aligned.alignedRemote);
    expect(m.conflicts).toEqual([]);
    assertTreeWellFormed(m.tree);

    const workFolders = Object.values(m.tree).filter((n) => n.kind === 'folder' && n.title === '工作资料');
    expect(workFolders).toHaveLength(1);
    expect(workFolders[0].id).toBe('z-remote-folder-work');
    expect(workFolders[0].parentId).toBe('root:bar');

    expect(m.tree['z-remote-proj']).toBeDefined();
    expect(m.tree['z-remote-proj'].title).toBe('项目甲');
    expect(m.tree['z-remote-proj'].parentId).toBe('z-remote-folder-work');
    expect(m.tree['z-remote-b4'].parentId).toBe('z-remote-proj');

    for (const rid of ['z-remote-b1', 'z-remote-b2', 'z-remote-b3']) {
      expect(m.tree[rid]).toBeDefined();
      expect(m.tree[rid].parentId).toBe('z-remote-folder-work');
    }
    expect(m.tree['z-remote-b1'].title).toBe('b1-B新标题');

    const urls = Object.values(m.tree)
      .filter((n) => n.kind === 'bookmark')
      .map((n) => normalizeUrl(n.url));
    expect(new Set(urls).size).toBe(urls.length);
    expect(m.tree['a-local-b1']).toBeUndefined();

    expect(m.tree['a-local-extra'].parentId).toBe('z-remote-folder-work');
    expect(m.tree['a-local-extra'].title).toBe('bLocal');

    expect(m.tree['Lf2']).toBeDefined();
    expect(m.tree['Lf2'].parentId).toBe('root:bar');
    expect(m.tree['Lf2-sub'].parentId).toBe('Lf2');
    expect(m.tree['a-local-b5'].parentId).toBe('Lf2');
    expect(m.tree['a-local-bsub'].parentId).toBe('Lf2-sub');

    expect(m.tree['z-remote-root1'].parentId).toBe('root:bar');
    expect(m.tree['z-remote-root2'].parentId).toBe('root:other');

    for (const rid of Object.keys(remoteTree)) {
      expect(m.tree[rid]).toBeDefined();
    }

    const aMerge = merge(remoteTree, cloneTree(remoteTree), m.tree);
    expect(aMerge.conflicts).toEqual([]);
    expect(logicalTreeFingerprint(aMerge.tree)).toBe(logicalTreeFingerprint(m.tree));

    const selfAgain = merge(m.tree, cloneTree(m.tree), cloneTree(m.tree));
    expect(logicalTreeFingerprint(selfAgain.tree)).toBe(logicalTreeFingerprint(m.tree));
    expect(m.stats.moved).toBe(0);
  });

  it('跨目录全局唯一 URL 兜底配对：不同名文件夹内同 URL 合并为 1 个且留在真实文件夹内', () => {
    const remoteTree: NodeMap = {
      RfA: folder('RfA', 'root:bar', '资料A'),
      rbShared: bm('rbShared', 'RfA', '共享书签A', 'https://shared.example.com/doc', 'k1'),
    };
    const localTree: NodeMap = {
      LfB: folder('LfB', 'root:bar', '资料B'),
      aLocalShared: bm('aLocalShared', 'LfB', '共享书签B', 'HTTPS://SHARED.EXAMPLE.COM/doc', 'k1'),
      lbOther: bm('lbOther', 'LfB', '资料B独有', 'https://other-local.example.com/', 'k2'),
    };

    const aligned = buildSmartAlignment(localTree, remoteTree);
    const m = merge(aligned.syntheticBase, aligned.alignedLocal, aligned.alignedRemote);
    expect(m.conflicts).toEqual([]);
    assertTreeWellFormed(m.tree);

    expect(m.tree['rbShared']).toBeDefined();
    expect(m.tree['aLocalShared']).toBeUndefined();
    expect(m.tree['rbShared'].parentId).toBe('RfA');
    expect(isVirtualRoot(m.tree['rbShared'].parentId)).toBe(false);

    const sharedCount = Object.values(m.tree).filter(
      (n) => n.kind === 'bookmark' && normalizeUrl(n.url) === normalizeUrl('https://shared.example.com/doc'),
    ).length;
    expect(sharedCount).toBe(1);

    expect(m.tree['LfB']).toBeDefined();
    expect(m.tree['lbOther'].parentId).toBe('LfB');
  });

  it('保守文件夹匹配：同级多个同名文件夹不按名硬配；跨虚拟根同名不匹配；trim 规则一致', () => {
    const remoteTree: NodeMap = {
      rWork1: folder('rWork1', 'root:bar', ' 工作 '),
      rOtherBar: folder('rOtherBar', 'root:other', '独立目录'),
      rSubInOther: folder('rSubInOther', 'rOtherBar', '子目录X'),
    };
    const localTree: NodeMap = {
      lWorkA: folder('lWorkA', 'root:bar', '工作'),
      lWorkB: folder('lWorkB', 'root:bar', '工作'),
      lW1: bm('lW1', 'lWorkA', 'wA', 'https://la.example.com/'),
      lW2: bm('lW2', 'lWorkB', 'wB', 'https://lb.example.com/'),
      lTrimMatch: folder('lTrimMatch', 'root:other', '独立目录'),
      lSubInOther: folder('lSubInOther', 'lTrimMatch', '子目录X'),
      lOtherRootSameName: folder('lOtherRootSameName', 'root:mobile', '独立目录'),
    };

    const aligned = buildSmartAlignment(localTree, remoteTree);
    assertTreeWellFormed(aligned.alignedLocal);
    assertTreeWellFormed(aligned.alignedRemote);
    assertTreeWellFormed(aligned.syntheticBase);

    expect(aligned.alignedLocal['lWorkA']).toBeDefined();
    expect(aligned.alignedLocal['lWorkB']).toBeDefined();
    expect(aligned.alignedLocal['lW1'].parentId).toBe('lWorkA');
    expect(aligned.alignedLocal['lW2'].parentId).toBe('lWorkB');

    expect(aligned.alignedLocal['rOtherBar']).toBeDefined();
    expect(aligned.alignedLocal['rOtherBar'].parentId).toBe('root:other');
    expect(aligned.alignedLocal['lOtherRootSameName'].parentId).toBe('root:mobile');

    expect(aligned.alignedLocal['lTrimMatch']).toBeUndefined();
    expect(aligned.alignedLocal['rSubInOther'].parentId).toBe('rOtherBar');
    expect(aligned.alignedLocal['lSubInOther']).toBeUndefined();

    const m = merge(aligned.syntheticBase, aligned.alignedLocal, aligned.alignedRemote);
    expect(m.conflicts).toEqual([]);
    assertTreeWellFormed(m.tree);
    expect(m.tree['rWork1']).toBeDefined();
    expect(m.tree['lWorkA']).toBeDefined();
    expect(m.tree['lWorkB']).toBeDefined();
  });

  it('同父兄弟顺序在 smart-merge 后保留本地单边重排与各自新增', () => {
    const remoteTree: NodeMap = {
      Rf: folder('Rf', 'root:bar', '目录'),
      rbA: bm('rbA', 'Rf', 'A', 'https://s.example.com/A', 'k1'),
      rbB: bm('rbB', 'Rf', 'B', 'https://s.example.com/B', 'k2'),
      rbC: bm('rbC', 'Rf', 'C', 'https://s.example.com/C', 'k3'),
    };
    const localTree: NodeMap = {
      Lf: folder('Lf', 'root:bar', '目录'),
      lbC: bm('lbC', 'Lf', 'C', 'https://s.example.com/C', 'k1'),
      lbA: bm('lbA', 'Lf', 'A', 'https://s.example.com/A', 'k2'),
      lbLocalX: bm('lbLocalX', 'Lf', 'X', 'https://s.example.com/X', 'k3'),
      lbB: bm('lbB', 'Lf', 'B', 'https://s.example.com/B', 'k4'),
    };
    const aligned = buildSmartAlignment(localTree, remoteTree);
    const m = merge(aligned.syntheticBase, aligned.alignedLocal, aligned.alignedRemote);
    expect(m.conflicts).toEqual([]);
    const order = getChildren(m.tree, 'Rf').map((n) => n.id);
    expect(order).toEqual(['rbC', 'rbA', 'lbLocalX', 'rbB']);
  });

  it('smart 冲突解决会话路径：finalizeWithDecisions 使用 session.syntheticBase 与 canonical nodeId 落盘到正确目录', () => {
    const remoteTree: NodeMap = {
      Rf1: folder('Rf1', 'root:bar', '工作资料'),
      RfSub: folder('RfSub', 'Rf1', '子项目'),
      rb1: bm('rb1', 'Rf1', '远端标题', 'https://example.com/', 'k1', 100, 'clientA'),
    };
    const localTree: NodeMap = {
      Lf1: folder('Lf1', 'root:bar', '工作资料'),
      aLocal1: bm('aLocal1', 'Lf1', '本地标题', 'https://example.com', 'k1', 300, 'clientB'),
    };
    localTree['aLocal1'].stamps.url = stamp(100, 'clientB', 2);
    remoteTree['rb1'].stamps.url = stamp(400, 'clientA', 5);
    const aligned = buildSmartAlignment(localTree, remoteTree);
    const m = merge(aligned.syntheticBase, aligned.alignedLocal, aligned.alignedRemote, { strictNodeConflict: true });
    expect(m.conflicts).toHaveLength(1);
    const c = m.conflicts[0];
    expect(c.nodeId).toBe('rb1');
    expect(c.ours.node?.title).toBe('本地标题');
    expect(c.theirs.node?.title).toBe('远端标题');

    const makeFin = (d: ConflictDecision) =>
      finalizeWithDecisions({
        base: aligned.syntheticBase,
        autoMergedTree: m.tree,
        conflicts: m.conflicts,
        decisions: { [c.id]: d },
        stampFactory: createStampFactory('resolver', 1),
        authorClientId: 'resolver',
      });

    const fOurs = makeFin({ type: 'ours' });
    expect(fOurs.unresolved).toEqual([]);
    expect(fOurs.tree['rb1'].title).toBe('本地标题');
    expect(fOurs.tree['rb1'].parentId).toBe('Rf1');
    expect(fOurs.tree['aLocal1']).toBeUndefined();

    const fTheirs = makeFin({ type: 'theirs' });
    expect(fTheirs.tree['rb1'].title).toBe('远端标题');
    expect(fTheirs.tree['rb1'].parentId).toBe('Rf1');

    const fCustom = makeFin({ type: 'custom', title: '折中标题', parentId: 'RfSub' });
    expect(fCustom.unresolved).toEqual([]);
    expect(fCustom.tree['rb1'].title).toBe('折中标题');
    expect(fCustom.tree['rb1'].parentId).toBe('RfSub');
    expect(compareTreesForStats(remoteTree, fCustom.tree).moved).toBe(1);
    assertTreeWellFormed(fOurs.tree);
    assertTreeWellFormed(fTheirs.tree);
    assertTreeWellFormed(fCustom.tree);
  });
});

describe('buildRemoteWinsOnboardingTarget 以远端为主并保留本机额外项', () => {
  it('保留全部远端节点 id 与字段，去重已覆盖 URL，完整保留本地独有目录树与额外书签', () => {
    const remoteTree: NodeMap = {
      Rjia: folder('Rjia', 'root:bar', '甲'),
      r1: bm('r1', 'Rjia', '远端甲1', 'https://j.example.com/1', 'k1'),
      r2: bm('r2', 'Rjia', '远端甲2', 'https://j.example.com/2', 'k2'),
    };
    const localTree: NodeMap = {
      Ljia: folder('Ljia', 'root:bar', '甲'),
      l1: bm('l1', 'Ljia', '本地甲1', 'https://j.example.com/1', 'k1'),
      l2: bm('l2', 'Ljia', '本地甲2', 'https://j.example.com/2', 'k2'),
      lExtraJia: bm('lExtraJia', 'Ljia', '甲下本地独有', 'https://local-jia.example.com/', 'k3', 200, 'B'),
      Ly: folder('Ly', 'root:other', '乙'),
      lYbm: bm('lYbm', 'Ly', '乙内书签', 'https://y.example.com/1', 'k1', 200, 'B'),
      LySub: folder('LySub', 'Ly', '乙子目录'),
      lYSubBm: bm('lYSubBm', 'LySub', '乙子层书签', 'https://y.example.com/sub', 'k1', 200, 'B'),
      lRootOnly: bm('lRootOnly', 'root:bar', '根目录本地独有', 'https://root-local.example.com/', 'k0', 200, 'B'),
    };

    const target = buildRemoteWinsOnboardingTarget(remoteTree, localTree);
    assertTreeWellFormed(target);

    for (const rid of Object.keys(remoteTree)) {
      expect(target[rid]).toBeDefined();
      expect(target[rid].title).toBe(remoteTree[rid].title);
      expect(target[rid].parentId).toBe(remoteTree[rid].parentId);
    }

    const jiaFolders = Object.values(target).filter((n) => n.kind === 'folder' && n.title === '甲');
    expect(jiaFolders).toHaveLength(1);
    expect(jiaFolders[0].id).toBe('Rjia');
    expect(target['Ljia']).toBeUndefined();

    expect(target['lExtraJia'].parentId).toBe('Rjia');
    expect(target['lExtraJia'].title).toBe('甲下本地独有');

    const jiaChildren = getChildren(target, 'Rjia').map((n) => n.id);
    expect(jiaChildren.indexOf('r1')).toBeLessThan(jiaChildren.indexOf('r2'));
    expect(jiaChildren.indexOf('r2')).toBeLessThan(jiaChildren.indexOf('lExtraJia'));

    const countUrl = (u: string) =>
      Object.values(target).filter((n) => n.kind === 'bookmark' && normalizeUrl(n.url) === normalizeUrl(u)).length;
    expect(countUrl('https://j.example.com/1')).toBe(1);
    expect(countUrl('https://j.example.com/2')).toBe(1);

    expect(target['Ly']).toBeDefined();
    expect(target['Ly'].title).toBe('乙');
    expect(target['Ly'].parentId).toBe('root:other');
    expect(target['LySub'].parentId).toBe('Ly');
    expect(target['lYbm'].parentId).toBe('Ly');
    expect(target['lYSubBm'].parentId).toBe('LySub');
    expect(target['lRootOnly'].parentId).toBe('root:bar');
  });

  it('同父目录同 URL 本机数量多于远端时保留超出部分，ID 冲突时生成新 id 不丢数据', () => {
    const remoteTree: NodeMap = {
      Rf: folder('Rf', 'root:bar', '资料'),
      rDup: bm('rDup', 'Rf', '远端副本', 'https://dup.example.com/', 'k1'),
      sharedIdNode: bm('sharedIdNode', 'Rf', '远端占用同id', 'https://remote-own.example.com/', 'k9'),
    };
    const localTree: NodeMap = {
      Lf: folder('Lf', 'root:bar', '资料'),
      lDup1: bm('lDup1', 'Lf', '本地副本1', 'https://dup.example.com/', 'k1'),
      lDup2: bm('lDup2', 'Lf', '本地副本2', 'https://dup.example.com/', 'k2'),
      sharedIdNode: bm('sharedIdNode', 'Lf', '与远端同id的本地额外书签', 'https://unique-collision.example.com/', 'k3'),
    };
    const target = buildRemoteWinsOnboardingTarget(remoteTree, localTree);
    assertTreeWellFormed(target);

    expect(target['rDup'].title).toBe('远端副本');
    const dupCount = Object.values(target).filter(
      (n) => n.kind === 'bookmark' && normalizeUrl(n.url) === normalizeUrl('https://dup.example.com/'),
    ).length;
    expect(dupCount).toBe(2);

    const collisionBm = Object.values(target).find(
      (n) => n.kind === 'bookmark' && n.url === 'https://unique-collision.example.com/',
    );
    expect(collisionBm).toBeDefined();
    expect(collisionBm!.id).not.toBe('rDup');
    expect(collisionBm!.parentId).toBe('Rf');
  });
});

import { describe, it, expect } from 'vitest';
import { merge, finalizeWithDecisions, mergeSiblingOrder } from './merge';
import { createStampFactory } from './stamp';
import {
  assignOrderKeys,
  cloneTree,
  getChildren,
  logicalTreeFingerprint,
  validateTreeHealth,
} from './tree';
import type { NodeMap, Stamp, SyncNode } from './types';

function stamp(wall: number, clientId = 'c', seq = 1): Stamp {
  return { wall, seq, clientId };
}

function bm(
  id: string,
  parentId: string,
  orderKey: string,
  wall = 100,
  clientId = 'base',
  title = id,
): SyncNode {
  return {
    id,
    kind: 'bookmark',
    parentId,
    orderKey,
    title,
    url: `https://example.com/${id}`,
    stamps: {
      title: stamp(wall, clientId, 1),
      url: stamp(wall, clientId, 2),
      parent: stamp(wall, clientId, 3),
      order: stamp(wall, clientId, 4),
    },
  };
}

function folder(id: string, parentId: string, orderKey: string): SyncNode {
  return {
    id,
    kind: 'folder',
    parentId,
    orderKey,
    title: id,
    stamps: {
      title: stamp(100, 'base', 1),
      parent: stamp(100, 'base', 2),
      order: stamp(100, 'base', 3),
    },
  };
}

function withOrderSequence(ids: string[], parentId: string, clientId: string, wall: number): NodeMap {
  const keys = assignOrderKeys(ids);
  const out: NodeMap = {};
  for (const id of ids) {
    out[id] = bm(id, parentId, keys[id], wall, clientId);
  }
  return out;
}

function assertUniqueOrderKeys(tree: NodeMap, parentId: string): string[] {
  const kids = getChildren(tree, parentId);
  const keys = kids.map((n) => n.orderKey);
  expect(new Set(keys).size).toBe(keys.length);
  for (let i = 1; i < keys.length; i++) {
    expect(keys[i - 1] < keys[i]).toBe(true);
  }
  return kids.map((n) => n.id);
}

function assertAllParentsClean(tree: NodeMap): void {
  const h = validateTreeHealth(tree);
  expect(h.orphanIds).toEqual([]);
  expect(h.cycleIds).toEqual([]);
  expect(h.invalidNodeIds).toEqual([]);
  const parents = new Set<string>(['root:bar', 'root:other', 'root:mobile']);
  for (const n of Object.values(tree)) {
    if (n.kind === 'folder') parents.add(n.id);
  }
  for (const p of parents) assertUniqueOrderKeys(tree, p);
}

describe('三方兄弟顺序合并 mergeSiblingOrder 与 merge orderKey 规范化', () => {
  it('两边在相同邻居间插入新节点产生相同 orderKey -> 合并后 key 严格唯一且幂等收敛', () => {
    const a = bm('A', 'root:bar', 'kA');
    const b = bm('B', 'root:bar', 'kZ');
    const base: NodeMap = { A: a, B: b };

    const x = bm('xLocal', 'root:bar', 'kV', 200, 'clientA');
    const y = bm('yRemote', 'root:bar', 'kV', 201, 'clientB');
    const ours: NodeMap = { A: cloneTree({ A: a }).A, xLocal: x, B: cloneTree({ B: b }).B };
    const theirs: NodeMap = { A: cloneTree({ A: a }).A, yRemote: y, B: cloneTree({ B: b }).B };

    const m1 = merge(base, ours, theirs);
    expect(m1.conflicts).toEqual([]);
    const order1 = assertUniqueOrderKeys(m1.tree, 'root:bar');
    expect(order1).toHaveLength(4);
    expect(order1).toContain('xLocal');
    expect(order1).toContain('yRemote');
    expect(order1.indexOf('A')).toBeLessThan(order1.indexOf('B'));
    assertAllParentsClean(m1.tree);

    const m1Repeat = merge(base, ours, theirs);
    expect(logicalTreeFingerprint(m1Repeat.tree)).toBe(logicalTreeFingerprint(m1.tree));
    expect(getChildren(m1Repeat.tree, 'root:bar').map((n) => n.id)).toEqual(order1);

    const m2 = merge(base, ours, m1.tree);
    expect(m2.conflicts).toEqual([]);
    expect(getChildren(m2.tree, 'root:bar').map((n) => n.id)).toEqual(order1);
    const order2Keys = m2.tree;
    for (const id of order1) expect(order2Keys[id].orderKey).toBe(m1.tree[id].orderKey);
  });

  it('mergeSiblingOrder 对 ours/theirs 对称且跨调用完全确定', () => {
    const baseSeq = ['A', 'B', 'C', 'D'];
    const oursSeq = ['D', 'A', 'X', 'B'];
    const theirsSeq = ['C', 'Y', 'B', 'A', 'D'];
    const result: NodeMap = {};
    for (const id of new Set([...baseSeq, ...oursSeq, ...theirsSeq])) {
      result[id] = bm(id, 'root:bar', 'k' + id);
    }
    result['D'].parentId = 'root:other';

    const r1 = mergeSiblingOrder(baseSeq, oursSeq, theirsSeq, result, 'root:bar');
    const r2 = mergeSiblingOrder(baseSeq, theirsSeq, oursSeq, result, 'root:bar');
    expect(r1).toEqual(r2);
    expect(r1).not.toContain('D');
    expect([...r1].sort()).toEqual(['A', 'B', 'C', 'X', 'Y'].sort());
  });

  it('成对规则优先识别与 baseRel 不同的一侧，并在无 baseRel 时按 stamps.order 平局中 id 决胜负', () => {
    const baseSeq = ['A', 'B', 'C'];
    const oursSeq = ['B', 'A', 'C'];
    const theirsSeq = ['A', 'C', 'B'];
    const result: NodeMap = {};
    for (const id of ['A', 'B', 'C']) result[id] = bm(id, 'root:bar', 'k' + id);
    const out = mergeSiblingOrder(baseSeq, oursSeq, theirsSeq, result, 'root:bar');
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3);

    const p1 = bm('P1', 'root:bar', 'k', 100, 'c1');
    const p2 = bm('P2', 'root:bar', 'k', 500, 'c2');
    const r2: NodeMap = { P1: p1, P2: p2 };
    const tieOrder = mergeSiblingOrder(['A'], [p1.id, p2.id], [p2.id, p1.id], r2, 'root:bar');
    expect(tieOrder).toEqual(['P2', 'P1']);
  });

  it('环防御：成对偏好成环时仍终止并输出 S 的排列', () => {
    const result: NodeMap = {
      A: bm('A', 'root:bar', '1'),
      B: bm('B', 'root:bar', '2'),
      C: bm('C', 'root:bar', '3'),
    };
    const out = mergeSiblingOrder(['A', 'B', 'C'], ['B', 'C', 'A'], ['C', 'A', 'B'], result, 'root:bar');
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3);
    expect([...out].sort()).toEqual(['A', 'B', 'C']);
  });

  it('Chrome 语义单边重排 [A,B,C,D] -> [D,B,A,C]，另一侧改标题/新增书签 -> 顺序精确为 [D,B,A,C]', () => {
    const base = withOrderSequence(['A', 'B', 'C', 'D'], 'root:bar', 'base', 100);
    const keysOurs = assignOrderKeys(['D', 'B', 'A', 'C']);
    const ours: NodeMap = cloneTree(base);
    for (const id of ['D', 'B', 'A', 'C']) {
      ours[id].orderKey = keysOurs[id];
      ours[id].stamps.order = stamp(500, 'clientA', 9);
    }
    const theirs = cloneTree(base);
    theirs['B'] = { ...theirs['B'], title: 'B新标题', stamps: { ...theirs['B'].stamps, title: stamp(400, 'clientB', 2) } };
    const tPrevKeys: Record<string, string> = {};
    for (const id of ['A', 'B', 'C', 'D']) tPrevKeys[id] = base[id].orderKey;
    const tKeys = assignOrderKeys(['A', 'B', 'C', 'D', 'E'], tPrevKeys);
    for (const id of ['A', 'B', 'C', 'D']) theirs[id].orderKey = tKeys[id];
    theirs['E'] = bm('E', 'root:bar', tKeys['E'], 450, 'clientB');

    const m = merge(base, ours, theirs);
    expect(m.conflicts).toEqual([]);
    const order = assertUniqueOrderKeys(m.tree, 'root:bar');
    const baseFourInResult = order.filter((id) => id !== 'E');
    expect(baseFourInResult).toEqual(['D', 'B', 'A', 'C']);
    expect(order).toContain('E');
    expect(m.tree['B'].title).toBe('B新标题');
    assertAllParentsClean(m.tree);

    const mAgain = merge(base, m.tree, m.tree);
    expect(getChildren(mAgain.tree, 'root:bar').map((n) => n.id)).toEqual(order);
  });

  it('两边各自重排不同区域确定性收敛，且合并规范化不改动 stamps.order', () => {
    const base = withOrderSequence(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], 'root:bar', 'base', 100);
    const oOrder = ['C', 'A', 'B', 'D', 'E', 'F', 'G', 'H'];
    const tOrder = ['A', 'B', 'C', 'D', 'E', 'H', 'G', 'F'];
    const keysO = assignOrderKeys(oOrder);
    const keysT = assignOrderKeys(tOrder);
    const ours = cloneTree(base);
    const theirs = cloneTree(base);
    for (const id of oOrder) {
      ours[id].orderKey = keysO[id];
      ours[id].stamps.order = stamp(600, 'clientA', 1);
    }
    for (const id of tOrder) {
      theirs[id].orderKey = keysT[id];
      theirs[id].stamps.order = stamp(700, 'clientB', 1);
    }

    const m1 = merge(base, ours, theirs);
    const m2 = merge(base, ours, theirs);
    expect(getChildren(m1.tree, 'root:bar').map((n) => n.id)).toEqual(
      getChildren(m2.tree, 'root:bar').map((n) => n.id),
    );
    assertAllParentsClean(m1.tree);

    for (const id of Object.keys(m1.tree)) {
      const maxOrderWall = Math.max(
        base[id].stamps.order.wall,
        ours[id].stamps.order.wall,
        theirs[id].stamps.order.wall,
      );
      expect(m1.tree[id].stamps.order.wall).toBe(maxOrderWall);
    }

    expect(getChildren(m1.tree, 'root:bar').map((n) => n.id)).toEqual([
      'C', 'A', 'B', 'D', 'E', 'H', 'G', 'F',
    ]);
    const mSwap = merge(base, theirs, ours);
    expect(getChildren(mSwap.tree, 'root:bar').map((n) => n.id)).toEqual(
      getChildren(m1.tree, 'root:bar').map((n) => n.id),
    );
    const cross1 = merge(m1.tree, cloneTree(m1.tree), cloneTree(m1.tree));
    expect(getChildren(cross1.tree, 'root:bar').map((n) => n.id)).toEqual(
      getChildren(m1.tree, 'root:bar').map((n) => n.id),
    );
  });

  it('finalizeWithDecisions 后同父 orderKey 无重复且保持决策后的顺序与 stamps.order', () => {
    const F1 = folder('F1', 'root:bar', 'kF1');
    const F2 = folder('F2', 'root:bar', 'kF2');
    const a = bm('a', 'F1', 'dup', 100, 'base');
    const b = bm('b', 'F1', 'dup', 100, 'base');
    const c = bm('c', 'F1', 'dup', 100, 'base');
    const base: NodeMap = { F1, F2, a, b, c };

    const autoMergedTree: NodeMap = cloneTree(base);
    const conflicts = [
      {
        id: 'cf-a',
        fingerprint: 'cfp-a',
        nodeId: 'a',
        kind: 'location' as const,
        fields: ['parentId'],
        base: { exists: true, node: cloneTree(base).a },
        ours: { exists: true, node: { ...cloneTree(base).a, parentId: 'F2', orderKey: 'sameKey' } },
        theirs: { exists: true, node: cloneTree(base).a },
        parentCandidates: [{ id: 'F2', pathLabel: 'F2' }],
        reason: 'test',
      },
    ];

    const orderAStampBefore = { ...autoMergedTree.a.stamps.order };
    const fin = finalizeWithDecisions({
      base,
      autoMergedTree,
      conflicts,
      decisions: { 'cf-a': { type: 'ours' } },
      stampFactory: createStampFactory('resolver', 50),
      authorClientId: 'resolver',
    });
    expect(fin.unresolved).toEqual([]);
    assertAllParentsClean(fin.tree);
    expect(fin.tree.a.parentId).toBe('F2');
    expect(fin.tree.a.stamps.order).toEqual(orderAStampBefore);
  });

  it('父目录 900 个子节点并发插入与重排时仍快速生成唯一且确定的顺序', () => {
    const baseIds = Array.from({ length: 900 }, (_, i) => `n${String(i).padStart(4, '0')}`);
    const base = withOrderSequence(baseIds, 'root:bar', 'base', 100);
    const oursIds = [...baseIds];
    const theirsIds = [...baseIds];
    for (let k = 0; k < 60; k++) {
      oursIds.splice(100 + k * 10, 0, `ox${k}`);
      theirsIds.splice(120 + k * 10, 0, `ty${k}`);
    }
    const ours = withOrderSequence(oursIds, 'root:bar', 'clientA', 200);
    const theirs = withOrderSequence(theirsIds, 'root:bar', 'clientB', 210);
    for (let k = 0; k < 60; k++) {
      ours[`ox${k}`].orderKey = 'kV';
      theirs[`ty${k}`].orderKey = 'kV';
    }

    const t0 = Date.now();
    const m = merge(base, ours, theirs);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(3000);
    const order = assertUniqueOrderKeys(m.tree, 'root:bar');
    expect(order).toHaveLength(1020);
    const mAgain = merge(m.tree, m.tree, m.tree);
    expect(getChildren(mAgain.tree, 'root:bar').map((n) => n.id)).toEqual(order);
  });
});

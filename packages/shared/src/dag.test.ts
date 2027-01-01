import { describe, it, expect } from 'vitest';
import {
  ancestorsOf,
  isAncestor,
  filterMaximalIds,
  minimalMaximalParents,
  lowestCommonAncestors,
  computeCompactionKeep,
  createCommit,
} from './dag';

const makeGetter = (graph: Record<string, string[] | undefined>) => {
  return (id: string): readonly string[] | undefined => graph[id];
};

describe('dag 祖先与最大元工具', () => {
  const graph: Record<string, string[]> = {
    A: [],
    B: ['A'],
    C: ['B'],
    D: ['B'],
    E: ['C', 'D'],
  };
  const getParents = makeGetter(graph);

  it('ancestorsOf 返回严格祖先集合且不含自身，缺失父视为叶', () => {
    const anc = ancestorsOf('E', getParents);
    expect(Array.from(anc).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(anc.has('E')).toBe(false);
    expect(ancestorsOf('A', getParents).size).toBe(0);
    expect(ancestorsOf('missing-commit', getParents).size).toBe(0);
    expect(isAncestor('A', 'missing-commit', getParents)).toBe(false);
  });

  it('自环图中也不包含 id 自身，且遍历安全终止', () => {
    const loopGraph: Record<string, string[]> = { X: ['X'], Y: ['X'] };
    const get = makeGetter(loopGraph);
    expect(ancestorsOf('X', get).has('X')).toBe(false);
    expect(ancestorsOf('Y', get).has('Y')).toBe(false);
    expect(ancestorsOf('Y', get).has('X')).toBe(true);
  });

  it('isAncestor 为真祖先判断（不含自身）', () => {
    expect(isAncestor('A', 'E', getParents)).toBe(true);
    expect(isAncestor('C', 'E', getParents)).toBe(true);
    expect(isAncestor('E', 'A', getParents)).toBe(false);
    expect(isAncestor('A', 'A', getParents)).toBe(false);
  });

  it('filterMaximalIds / minimalMaximalParents 去重、滤掉陈旧祖先并排序', () => {
    expect(filterMaximalIds(['C', 'B', 'A', 'C', 'D'], getParents)).toEqual(['C', 'D']);
    expect(minimalMaximalParents(['E', 'C', 'B', 'E'], getParents)).toEqual(['E']);
    expect(minimalMaximalParents([], getParents)).toEqual([]);
  });

  it('lowestCommonAncestors 处理普通分叉、merge 双父与多最大元', () => {
    expect(lowestCommonAncestors(['C'], ['D'], getParents)).toEqual(['B']);
    expect(lowestCommonAncestors(['E'], ['C'], getParents)).toEqual(['C']);
    expect(lowestCommonAncestors(['C', 'D'], ['E'], getParents)).toEqual(['C', 'D']);
    expect(lowestCommonAncestors(['C'], ['D'], getParents)).toEqual(['B']);
  });

  it('lowestCommonAncestors 在双 merge 父场景下返回多最大元', () => {
    const g: Record<string, string[]> = {
      r1: [],
      r2: [],
      c1: ['r1'],
      c2: ['r2'],
      m1: ['c1', 'c2'],
      m2: ['c2', 'c1'],
    };
    expect(lowestCommonAncestors(['m1'], ['m2'], makeGetter(g))).toEqual(['c1', 'c2']);
  });
});

describe('computeCompactionKeep', () => {
  const now = 1_000_000_000_000;
  const dayMs = 86400000;
  const created: Record<string, number> = {};
  const ids: string[] = [];
  for (let i = 0; i < 40; i++) {
    const id = 'c' + String(i).padStart(3, '0');
    ids.push(id);
    created[id] = now - (60 - i) * dayMs;
  }

  it('30 天窗口 + minKeepCount + tips 保留，prune 与 keep 互补且不包含未知 tip', () => {
    const getCreatedAt = (id: string) => created[id];
    const res = computeCompactionKeep({
      allCommitIds: [...ids, 'c000'],
      now,
      keepDays: 30,
      minKeepCount: 5,
      currentTipIds: ['c000', 'not-in-all'],
      getParents: () => undefined,
      getCreatedAt,
    });
    const keepSet = new Set(res.keepIds);
    const pruneSet = new Set(res.pruneIds);
    expect(keepSet.has('not-in-all')).toBe(false);
    expect(keepSet.has('c000')).toBe(true);
    for (const id of ids) {
      if (created[id] >= now - 30 * dayMs) expect(keepSet.has(id)).toBe(true);
    }
    expect(res.keepIds.length + res.pruneIds.length).toBe(40);
    for (const k of res.keepIds) expect(pruneSet.has(k)).toBe(false);
    for (const p of res.pruneIds) expect(keepSet.has(p)).toBe(false);
    expect([...res.keepIds].sort()).toEqual(res.keepIds);
    expect([...res.pruneIds].sort()).toEqual(res.pruneIds);
    expect(new Set([...res.keepIds, ...res.pruneIds]).size).toBe(40);
  });

  it('全部 commit 都很旧时按 minKeepCount 与 (createdAt 降序, id 升序) 保留', () => {
    const nowMs = 1_700_000_000_000;
    const day = 86400000;
    const all = ['a', 'b', 'c', 'd'];
    const times: Record<string, number> = {
      a: nowMs - 40 * day,
      b: nowMs - 40 * day,
      c: nowMs - 40 * day,
      d: nowMs - 50 * day,
    };
    const res = computeCompactionKeep({
      allCommitIds: all,
      now: nowMs,
      keepDays: 1,
      minKeepCount: 2,
      currentTipIds: ['a'],
      getParents: () => undefined,
      getCreatedAt: (id) => times[id],
    });
    expect(res.keepIds).toEqual(['a', 'b']);
    expect(res.pruneIds).toEqual(['c', 'd']);
  });
});

describe('dag createCommit 再导出', () => {
  it('createCommit 可直接从 dag 导入使用', () => {
    const c = createCommit({
      parents: ['p1'],
      treeHash: 't',
      createdAt: 123,
      author: { clientId: 'client', label: 'label' },
      message: 'msg',
    });
    expect(c.id).toHaveLength(64);
    expect(c.parents).toEqual(['p1']);
  });
});

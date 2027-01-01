import { describe, it, expect } from 'vitest';
import {
  VIRTUAL_ROOT_SET,
  isVirtualRoot,
  filterTreeToVirtualRoots,
  virtualRootTitle,
  normalizeUrl,
  uuidV4,
  orderKeyBetween,
  assignOrderKeys,
  getChildren,
  getSubtreeIds,
  getBreadcrumbPath,
  isDescendant,
  validateTreeHealth,
  logicalTreeFingerprint,
  compareTreesForStats,
} from './tree';
import type { NodeMap, SyncNode, Stamp } from './types';

function makeStamp(wall = 1000, seq = 1, clientId = 'c'): Stamp {
  return { wall, seq, clientId };
}

function makeNode(
  id: string,
  parentId: string,
  orderKey: string,
  extra?: Partial<SyncNode>,
): SyncNode {
  const kind = extra?.kind ?? 'folder';
  const n: SyncNode = {
    id,
    kind,
    parentId,
    orderKey,
    title: extra?.title ?? id,
    stamps: {
      title: makeStamp(),
      parent: makeStamp(),
      order: makeStamp(),
      ...(kind === 'bookmark' ? { url: makeStamp() } : {}),
    },
  };
  if (kind === 'bookmark') n.url = extra?.url ?? 'https://example.com/' + id;
  if (extra) Object.assign(n, extra);
  return n;
}

describe('虚拟根与 URL/UUID 工具', () => {
  it('isVirtualRoot / VIRTUAL_ROOT_SET / virtualRootTitle', () => {
    expect(isVirtualRoot('root:bar')).toBe(true);
    expect(isVirtualRoot('root:other')).toBe(true);
    expect(isVirtualRoot('root:mobile')).toBe(true);
    expect(isVirtualRoot('1')).toBe(false);
    expect(VIRTUAL_ROOT_SET.size).toBe(3);
    expect(virtualRootTitle('root:bar')).toBe('书签栏');
    expect(virtualRootTitle('root:other')).toBe('其他书签');
    expect(virtualRootTitle('root:mobile')).toBe('移动设备书签');
  });

  it('normalizeUrl 规范化 http(s) 并 trim', () => {
    expect(normalizeUrl(undefined)).toBe('');
    expect(normalizeUrl('  ')).toBe('');
    expect(normalizeUrl('  HTTPS://Example.COM:443/Path  ')).toBe('https://example.com/Path');
    expect(normalizeUrl('http://EXAMPLE.com')).toBe('http://example.com/');
    expect(normalizeUrl('not a url')).toBe('not a url');
    expect(normalizeUrl('chrome://bookmarks')).toBe('chrome://bookmarks');
  });

  it('uuidV4 生成合法 v4 UUID', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const id = uuidV4();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(50);
  });
});

describe('orderKeyBetween 与 assignOrderKeys', () => {
  function assertStrictlyIncreasing(keys: string[]) {
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1] < keys[i]).toBe(true);
    }
  }

  it('连续向头部插入 200 次严格递减且 key 长度合理', () => {
    let minKey: string | null = null;
    const all: string[] = [];
    let maxLen = 0;
    for (let i = 0; i < 200; i++) {
      const k = orderKeyBetween(null, minKey);
      if (minKey !== null) expect(k < minKey).toBe(true);
      minKey = k;
      all.unshift(k);
      maxLen = Math.max(maxLen, k.length);
    }
    assertStrictlyIncreasing(all);
    expect(maxLen).toBeLessThan(100);
  });

  it('连续尾部追加 200 次严格递增且 key 长度合理', () => {
    let maxKey: string | null = null;
    const all: string[] = [];
    let maxLen = 0;
    for (let i = 0; i < 200; i++) {
      const k = orderKeyBetween(maxKey, null);
      if (maxKey !== null) expect(k > maxKey).toBe(true);
      maxKey = k;
      all.push(k);
      maxLen = Math.max(maxLen, k.length);
    }
    assertStrictlyIncreasing(all);
    expect(maxLen).toBeLessThan(60);
  });

  it('随机位置插入 1000 次保持严格有序且不死循环', () => {
    const keys: string[] = [];
    let seed = 987654321;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    let maxLen = 0;
    for (let i = 0; i < 1000; i++) {
      const idx = Math.floor(rand() * (keys.length + 1));
      const left = idx === 0 ? null : keys[idx - 1];
      const right = idx === keys.length ? null : keys[idx];
      const k = orderKeyBetween(left, right);
      if (left !== null) expect(left < k).toBe(true);
      if (right !== null) expect(k < right).toBe(true);
      keys.splice(i === 0 && idx >= keys.length ? keys.length : idx, 0, k);
      maxLen = Math.max(maxLen, k.length);
    }
    assertStrictlyIncreasing(keys);
    expect(maxLen).toBeLessThan(100);
  });

  it('相邻接近的边界 key 之间也能插入', () => {
    const a = '0';
    const b = '1';
    const r = orderKeyBetween(a, b);
    expect(r > a && r < b).toBe(true);
  });

  it('assignOrderKeys 中间插入时保留全部旧 key，首尾插入保留原 key', () => {
    const base = assignOrderKeys(['A', 'B', 'C', 'D']);
    const mid = assignOrderKeys(['A', 'X', 'B', 'C', 'D'], base);
    expect(mid.A).toBe(base.A);
    expect(mid.B).toBe(base.B);
    expect(mid.C).toBe(base.C);
    expect(mid.D).toBe(base.D);
    expect(mid.A < mid.X && mid.X < mid.B).toBe(true);

    const edges = assignOrderKeys(['S', 'A', 'B', 'C', 'D', 'E'], base);
    for (const k of ['A', 'B', 'C', 'D']) expect(edges[k]).toBe(base[k]);
    expect(edges.S < base.A).toBe(true);
    expect(edges.E > base.D).toBe(true);
  });

  it('assignOrderKeys 重排时保持最大可保留集合且结果严格递增', () => {
    const base = assignOrderKeys(['A', 'B', 'C', 'D', 'E']);
    const reordered = assignOrderKeys(['E', 'B', 'C', 'A', 'D'], base);
    const vals = ['E', 'B', 'C', 'A', 'D'].map((id) => reordered[id]);
    assertStrictlyIncreasing(vals);
    let preserved = 0;
    for (const id of ['A', 'B', 'C', 'D', 'E']) {
      if (reordered[id] === base[id]) preserved++;
    }
    expect(preserved).toBeGreaterThanOrEqual(3);
    expect(assignOrderKeys([], {})).toEqual({});
  });
});

describe('树遍历、路径与健康检查', () => {
  it('getChildren 按 orderKey 再按 id 排序，getSubtreeIds 深度优先且防环', () => {
    const tree: NodeMap = {
      a: makeNode('a', 'root:bar', '1'),
      c: makeNode('c', 'root:bar', '2'),
      b: makeNode('b', 'root:bar', '2'),
      child: makeNode('child', 'a', '0'),
    };
    expect(getChildren(tree, 'root:bar').map((n) => n.id)).toEqual(['a', 'b', 'c']);
    expect(getSubtreeIds(tree, 'a')).toEqual(['a', 'child']);
    expect(getSubtreeIds(tree, 'missing')).toEqual([]);

    tree.a.parentId = 'child';
    const sub = getSubtreeIds(tree, 'a');
    expect(sub).toContain('a');
    expect(sub).toContain('child');
    expect(new Set(sub).size).toBe(sub.length);
  });

  it('getBreadcrumbPath 与 isDescendant', () => {
    const tree: NodeMap = {
      f: makeNode('f', 'root:bar', '1', { title: '工作' }),
      sub: makeNode('sub', 'f', '1', { title: '项目' }),
      bm: makeNode('bm', 'sub', '1', { kind: 'bookmark', title: '文档', url: 'https://doc.com' }),
    };
    expect(getBreadcrumbPath(tree, 'root:bar')).toBe('书签栏');
    expect(getBreadcrumbPath(tree, 'root:other')).toBe('其他书签');
    expect(getBreadcrumbPath(tree, 'root:mobile')).toBe('移动设备书签');
    expect(getBreadcrumbPath(tree, 'bm')).toBe('书签栏 / 工作 / 项目 / 文档');
    expect(getBreadcrumbPath(tree, 'not-exist')).toBe('(已删除)');
    expect(isDescendant(tree, 'f', 'bm')).toBe(true);
    expect(isDescendant(tree, 'bm', 'bm')).toBe(false);
    expect(isDescendant(tree, 'bm', 'f')).toBe(false);

    tree.sub.parentId = 'bm';
    expect(typeof getBreadcrumbPath(tree, 'bm')).toBe('string');
  });

  it('validateTreeHealth 准确区分孤儿、环与非法节点', () => {
    const tree: NodeMap = {
      okF: makeNode('okF', 'root:bar', '1'),
      okB: makeNode('okB', 'okF', '1', { kind: 'bookmark', url: 'https://ok.com' }),
      orphanMissing: makeNode('orphanMissing', 'no-such-folder', '1'),
      orphanNonFolder: makeNode('orphanNonFolder', 'okB', '1'),
      cyc1: makeNode('cyc1', 'cyc2', '1'),
      cyc2: makeNode('cyc2', 'cyc1', '1'),
      badBookmark: makeNode('badBookmark', 'root:bar', '2', { kind: 'bookmark', url: undefined }),
    };
    delete (tree.badBookmark as Partial<SyncNode>).url;
    const badKind = makeNode('badKind', 'root:bar', '3');
    (badKind as { kind: string }).kind = 'weird';
    tree.badKind = badKind;

    const h = validateTreeHealth(tree);
    expect(h.orphanIds).toEqual(['orphanMissing', 'orphanNonFolder']);
    expect(h.cycleIds).toEqual(['cyc1', 'cyc2']);
    expect(h.invalidNodeIds).toEqual(['badBookmark', 'badKind']);
  });

  it('logicalTreeFingerprint 忽略 Stamp 与 orderKey 字面量但感知顺序/标题/URL/父子', () => {
    const t1: NodeMap = {
      f1: makeNode('f1', 'root:bar', '10', { title: 'F1' }),
      b1: makeNode('b1', 'f1', '10', { kind: 'bookmark', title: 'B1', url: 'https://1.com' }),
      b2: makeNode('b2', 'f1', '20', { kind: 'bookmark', title: 'B2', url: 'https://2.com' }),
    };
    const t2: NodeMap = {
      f1: makeNode('f1', 'root:bar', 'zz', { title: 'F1' }),
      b1: makeNode('b1', 'f1', 'zz', { kind: 'bookmark', title: 'B1', url: 'https://1.com' }),
      b2: makeNode('b2', 'f1', 'aa', { kind: 'bookmark', title: 'B2', url: 'https://2.com' }),
    };
    t2.b1.orderKey = 'k1';
    t2.b2.orderKey = 'k2';
    for (const n of Object.values(t2)) {
      n.stamps.title = makeStamp(999999, 42, 'other-client');
      n.stamps.parent = makeStamp(888888, 99, 'other-client');
    }
    expect(logicalTreeFingerprint(t1)).toBe(logicalTreeFingerprint(t2));

    const t3 = JSON.parse(JSON.stringify(t2)) as NodeMap;
    t3.b2.orderKey = 'a';
    t3.b1.orderKey = 'z';
    expect(logicalTreeFingerprint(t1)).not.toBe(logicalTreeFingerprint(t3));

    const t4 = JSON.parse(JSON.stringify(t2)) as NodeMap;
    t4.b1.title = 'Changed';
    expect(logicalTreeFingerprint(t1)).not.toBe(logicalTreeFingerprint(t4));

    const t5 = JSON.parse(JSON.stringify(t2)) as NodeMap;
    t5.f1.parentId = 'root:other';
    expect(logicalTreeFingerprint(t1)).not.toBe(logicalTreeFingerprint(t5));
  });

  it('compareTreesForStats 统计 added/deleted/moved/modified 且 moved 与 modified 不重叠', () => {
    const base: NodeMap = {
      stay: makeNode('stay', 'root:bar', '1'),
      mv: makeNode('mv', 'root:bar', '2'),
      mod: makeNode('mod', 'root:bar', '3', { kind: 'bookmark', url: 'https://a.com' }),
      del: makeNode('del', 'root:bar', '4'),
      both: makeNode('both', 'root:bar', '5'),
    };
    const next: NodeMap = {
      stay: makeNode('stay', 'root:bar', '1'),
      mv: makeNode('mv', 'root:other', '2', { title: '也改了标题但只计 moved' }),
      mod: makeNode('mod', 'root:bar', '3', { kind: 'bookmark', url: 'https://a.com', title: '新标题' }),
      add: makeNode('add', 'root:bar', '6'),
      both: makeNode('both', 'root:bar', '5', { kind: 'bookmark', url: 'https://x.com' }),
    };
    expect(compareTreesForStats(base, next)).toEqual({
      added: 1,
      modified: 2,
      moved: 1,
      deleted: 1,
    });
  });
});


describe('filterTreeToVirtualRoots 按启用虚拟根裁剪子树', () => {
  it('只保留启用虚拟根下的完整子树与祖先链，不留下孤儿引用', () => {
    const tree: NodeMap = {
      fBar: makeNode('fBar', 'root:bar', '1', { kind: 'folder', title: '栏目录' }),
      fBarSub: makeNode('fBarSub', 'fBar', '1', { kind: 'folder', title: '子目录' }),
      bmBar: makeNode('bmBar', 'fBarSub', '1', { kind: 'bookmark', url: 'https://bar.example/' }),
      fOther: makeNode('fOther', 'root:other', '2', { kind: 'folder', title: '其它目录' }),
      fMob: makeNode('fMob', 'root:mobile', '3', { kind: 'folder', title: '手机目录' }),
      bmMob: makeNode('bmMob', 'fMob', '2', { kind: 'bookmark', url: 'https://mob.example/' }),
    };
    const filtered = filterTreeToVirtualRoots(tree, ['root:bar', 'root:other']);
    expect(Object.keys(filtered).sort()).toEqual(['bmBar', 'fBar', 'fBarSub', 'fOther']);
    expect(filtered.bmBar.parentId).toBe('fBarSub');
    expect(filtered.fBarSub.parentId).toBe('fBar');

    const onlyMobile = filterTreeToVirtualRoots(tree, ['root:mobile']);
    expect(Object.keys(onlyMobile).sort()).toEqual(['bmMob', 'fMob']);
    expect(Object.keys(filterTreeToVirtualRoots(tree, [])).length).toBe(0);
    expect(Object.keys(filterTreeToVirtualRoots(tree, ['root:bar', 'root:other', 'root:mobile']))).toHaveLength(6);
  });
});

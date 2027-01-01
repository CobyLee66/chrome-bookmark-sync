import { describe, it, expect } from 'vitest';
import {
  buildObservedState,
  applyLocalObservationToBranch,
} from './localDiff';
import type { ChromeNodeLike } from './localDiff';
import { createStampFactory } from './stamp';
import { getChildren } from './tree';
import type { NodeMap, RootIdMap, SyncNode } from './types';

const rootIds: RootIdMap = {
  'root:bar': '101',
  'root:other': '102',
  'root:mobile': '103',
};

function makeChromeTree(visibleExtra: ChromeNodeLike[] = []): ChromeNodeLike[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          id: '101',
          title: '书签栏',
          folderType: 'bookmarks-bar',
          children: [
            {
              id: 'mg1',
              title: '托管书签',
              url: 'https://managed.example/',
              unmodifiable: 'managed',
            },
            {
              id: 'mf1',
              title: '托管文件夹',
              folderType: 'managed',
              children: [{ id: 'mf-child', title: '内部', url: 'https://inner.example/' }],
            },
            ...visibleExtra,
          ],
        },
        {
          id: '102',
          title: '其他书签',
          folderType: 'other',
          children: [{ id: 'o1', title: '其它根书签', url: 'https://other.example/' }],
        },
        {
          id: '103',
          title: '移动书签',
          folderType: 'mobile',
          children: [{ id: 'm1', title: '移动根书签', url: 'https://mobile.example/' }],
        },
      ],
    },
  ];
}

describe('buildObservedState', () => {
  it('按 rootIds 定位虚拟根、跳过托管项、parentId 指向虚拟根或父内部 UUID，遵守 enabledRoots', () => {
    const bm: ChromeNodeLike = { id: 'c-bm', title: '普通书签', url: 'https://a.example/', index: 5 };
    const folder: ChromeNodeLike = {
      id: 'c-f',
      title: '文件夹',
      index: 10,
      children: [{ id: 'c-child', title: '子书签', url: 'https://child.example/', index: 0 }],
    };
    const tree = makeChromeTree([bm, folder]);
    const { state, mappingChanged } = buildObservedState({
      chromeTree: tree,
      rootIds,
      enabledRoots: ['root:bar', 'root:other'],
      previous: null,
      now: 10000,
      stampFactory: createStampFactory('dev1'),
    });
    expect(mappingChanged).toBe(true);
    const nodes = Object.values(state.tree);
    expect(nodes).toHaveLength(4); // bar: bm + folder + child; other: o1（mobile 未启用）

    const bmNode = nodes.find((n) => n.title === '普通书签')!;
    expect(bmNode.parentId).toBe('root:bar');
    expect(bmNode.kind).toBe('bookmark');
    expect(typeof bmNode.url).toBe('string');
    expect('url' in (nodes.find((n) => n.kind === 'folder')!)).toBe(false);

    const fNode = nodes.find((n) => n.title === '文件夹')!;
    const cNode = nodes.find((n) => n.title === '子书签')!;
    expect(fNode.parentId).toBe('root:bar');
    expect(cNode.parentId).toBe(fNode.id);
    expect(nodes.some((n) => n.title === '托管书签' || n.title === '托管文件夹' || n.title === '内部' || n.title === '移动根书签')).toBe(false);

    const o1 = nodes.find((n) => n.title === '其它根书签')!;
    expect(o1.parentId).toBe('root:other');

    // 双向映射互逆且数量等于树节点数
    const bC = Object.keys(state.mapping.byChromeId).length;
    const bM = Object.keys(state.mapping.byNodeId).length;
    expect(bC).toBe(4);
    expect(bM).toBe(4);
    for (const [cid, nid] of Object.entries(state.mapping.byChromeId)) {
      expect(state.mapping.byNodeId[nid]).toBe(cid);
    }
    // 首轮 dateAdded 合理时优先作为 wall
    expect(bmNode.stamps.title.wall).toBe(10000);

    // rootIds 对应真实根目录不存在时该虚拟根视为空
    const emptyRes = buildObservedState({
      chromeTree: [{ id: '0', title: '', children: [{ id: '999', title: '其它栏', folderType: 'bookmarks-bar', children: [bm] }] }],
      rootIds,
      enabledRoots: ['root:bar'],
      previous: null,
      now: 10000,
      stampFactory: createStampFactory('dev'),
    });
    expect(Object.keys(emptyRes.state.tree)).toHaveLength(0);
  });

  it('Chrome 重启 id 全变后 1:1 指纹保守重连复用 nodeId 并清理消失映射', () => {
    const t1 = makeChromeTree([{ id: 'c1', title: '唯一标题', url: 'https://unique.example/page', index: 0 }]);
    const r1 = buildObservedState({
      chromeTree: t1,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: null,
      now: 1000,
      stampFactory: createStampFactory('dev'),
    });
    const oldNodeId = r1.state.mapping.byChromeId['c1'];
    expect(oldNodeId).toBeTruthy();

    const t2 = makeChromeTree([
      { id: 'brand-new-id', title: '唯一标题', url: 'https://unique.example/page', index: 0 },
      { id: 'another-new-id', title: '新出现', url: 'https://new.example/', index: 1 },
    ]);
    const r2 = buildObservedState({
      chromeTree: t2,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: r1.state,
      now: 2000,
      stampFactory: createStampFactory('dev'),
    });
    const reused = r2.state.mapping.byChromeId['brand-new-id'];
    expect(reused).toBe(oldNodeId);
    expect(r2.state.mapping.byNodeId[oldNodeId]).toBe('brand-new-id');
    expect('c1' in r2.state.mapping.byChromeId).toBe(false);
    expect(Object.keys(r2.state.tree)).toHaveLength(2);
    expect(r2.mappingChanged).toBe(true);
  });

  it('同指纹 2:2 歧义不复用旧 nodeId，生成全新 UUID', () => {
    const t1 = makeChromeTree([
      { id: 'c1', title: '同名', url: 'https://dup.example/', index: 0 },
      { id: 'c2', title: '同名', url: 'https://dup.example/', index: 1 },
    ]);
    const r1 = buildObservedState({
      chromeTree: t1,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: null,
      now: 1000,
      stampFactory: createStampFactory('dev'),
    });
    const oldIds = [r1.state.mapping.byChromeId['c1'], r1.state.mapping.byChromeId['c2']];
    expect(oldIds[0]).not.toBe(oldIds[1]);

    const t2 = makeChromeTree([
      { id: 'nc1', title: '同名', url: 'https://dup.example/', index: 0 },
      { id: 'nc2', title: '同名', url: 'https://dup.example/', index: 1 },
    ]);
    const r2 = buildObservedState({
      chromeTree: t2,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: r1.state,
      now: 2000,
      stampFactory: createStampFactory('dev'),
    });
    const newIds = [r2.state.mapping.byChromeId['nc1'], r2.state.mapping.byChromeId['nc2']];
    expect(newIds[0]).toBeTruthy();
    expect(newIds[1]).toBeTruthy();
    expect(newIds[0]).not.toBe(newIds[1]);
    expect(oldIds).not.toContain(newIds[0]);
    expect(oldIds).not.toContain(newIds[1]);
  });

  it('只改 title 时 url/order/parent Stamp 保持旧值，带 hint 时用 hint 时间', () => {
    const t1 = makeChromeTree([{ id: 'c1', title: '初始', url: 'https://a.example/', index: 0 }]);
    const r1 = buildObservedState({
      chromeTree: t1,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: null,
      now: 1000,
      stampFactory: createStampFactory('dev', 100),
    });
    const id = r1.state.mapping.byChromeId['c1'];
    const prevNode = r1.state.tree[id];

    const t2 = makeChromeTree([{ id: 'c1', title: '改过', url: 'https://a.example/', index: 0 }]);
    const r2 = buildObservedState({
      chromeTree: t2,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: r1.state,
      eventHints: [{ kind: 'changed', chromeId: 'c1', time: 1800, fields: ['title'] }],
      now: 2000,
      stampFactory: createStampFactory('dev', 500),
    });
    const n2 = r2.state.tree[id];
    expect(n2.title).toBe('改过');
    expect(n2.stamps.title.wall).toBe(1800);
    expect(n2.stamps.url).toEqual(prevNode.stamps.url);
    expect(n2.stamps.order).toEqual(prevNode.stamps.order);
    expect(n2.stamps.parent).toEqual(prevNode.stamps.parent);
    expect(n2.orderKey).toBe(prevNode.orderKey);

    // 无 hint 时用 now
    const r3 = buildObservedState({
      chromeTree: makeChromeTree([{ id: 'c1', title: '再改', url: 'https://a.example/', index: 0 }]),
      rootIds,
      enabledRoots: ['root:bar'],
      previous: r2.state,
      now: 3000,
      stampFactory: createStampFactory('dev', 900),
    });
    expect(r3.state.tree[id].stamps.title.wall).toBe(3000);
    expect(r3.state.tree[id].stamps.url).toEqual(prevNode.stamps.url);
  });

  it('中间插入新兄弟书签时其它兄弟 orderKey 与 order Stamp 不变', () => {
    const t1 = makeChromeTree([
      { id: 'b0', title: '第0', url: 'https://0.example/', index: 0 },
      { id: 'b1', title: '第1', url: 'https://1.example/', index: 1 },
      { id: 'b2', title: '第2', url: 'https://2.example/', index: 2 },
    ]);
    const r1 = buildObservedState({
      chromeTree: t1,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: null,
      now: 1000,
      stampFactory: createStampFactory('dev'),
    });
    const t2 = makeChromeTree([
      { id: 'b0', title: '第0', url: 'https://0.example/', index: 0 },
      { id: 'bnew', title: '插入', url: 'https://new.example/', index: 1 },
      { id: 'b1', title: '第1', url: 'https://1.example/', index: 2 },
      { id: 'b2', title: '第2', url: 'https://2.example/', index: 3 },
    ]);
    const r2 = buildObservedState({
      chromeTree: t2,
      rootIds,
      enabledRoots: ['root:bar'],
      previous: r1.state,
      now: 2000,
      stampFactory: createStampFactory('dev'),
    });
    for (const cid of ['b0', 'b1', 'b2']) {
      const id = r1.state.mapping.byChromeId[cid];
      expect(r2.state.tree[id].orderKey).toBe(r1.state.tree[id].orderKey);
      expect(r2.state.tree[id].stamps.order).toEqual(r1.state.tree[id].stamps.order);
    }
    const ordered = getChildren(r2.state.tree, 'root:bar');
    expect(ordered.map((n) => n.title)).toEqual(['第0', '插入', '第1', '第2']);
  });
});

describe('applyLocalObservationToBranch', () => {
  it('只合入本地 diff，保留未修改项 branch Stamp 与 branch 独有远端项，不修改入参', () => {
    const mk = (id: string, title: string, wall: number): SyncNode => ({
      id,
      kind: 'bookmark',
      parentId: 'root:bar',
      orderKey: 'k-' + id,
      title,
      url: 'https://' + id + '.com/',
      stamps: {
        title: { wall, seq: 1, clientId: 'src' },
        url: { wall, seq: 1, clientId: 'src' },
        parent: { wall, seq: 1, clientId: 'src' },
        order: { wall, seq: 1, clientId: 'src' },
      },
    });
    const previousTree: NodeMap = {
      a: mk('a', 'a0', 10),
      b: mk('b', 'b0', 10),
      gone: mk('gone', 'g0', 10),
    };
    const nextTree: NodeMap = {
      a: mk('a', 'a-local-new', 50),
      b: mk('b', 'b0', 10),
      cNew: mk('cNew', 'c-local-new', 60),
    };
    const branchTree: NodeMap = {
      a: mk('a', 'a-branch-remote', 30),
      b: mk('b', 'b-branch-remote', 40),
      remoteOnly: mk('remoteOnly', 'r-remote', 35),
      gone: mk('gone', 'g-branch', 20),
    };
    const branchSnapshot = JSON.parse(JSON.stringify(branchTree)) as NodeMap;
    const out = applyLocalObservationToBranch(previousTree, nextTree, branchTree);

    expect(out.a.title).toBe('a-local-new');
    expect(out.a.stamps.title.wall).toBe(50);
    expect(out.b.title).toBe('b-branch-remote');
    expect(out.b.stamps.title.wall).toBe(40);
    expect('gone' in out).toBe(false);
    expect(out.remoteOnly).toEqual(branchTree.remoteOnly);
    expect(out.cNew.title).toBe('c-local-new');
    expect(branchTree).toEqual(branchSnapshot);
  });
});

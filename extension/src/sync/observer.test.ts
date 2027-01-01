import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MappingState, NodeMap, RootIdMap, Stamp, SyncNode, VirtualRootId } from '@bookmark-sync/shared/types';
import type { ChromeNodeLike } from '@bookmark-sync/shared/localDiff';
import type { Settings } from '../storage/settings';

type ChromeNode = chrome.bookmarks.BookmarkTreeNode;
type ExtraNode = ChromeNode & { syncing?: boolean };

const putBackupMock = vi.fn(async () => {});
const kvSetMock = vi.fn(async () => {});
const saveMetaMock = vi.fn(async () => {});

vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    onChanged: { addListener: vi.fn() },
  },
  runtime: {
    id: 'test-ext',
    getURL: (p: string) => p,
    onInstalled: { addListener: vi.fn() },
    onStartup: { addListener: vi.fn() },
  },
  bookmarks: {},
});

vi.mock('../storage/db', async () => {
  const { createStampFactory } = await import('@bookmark-sync/shared/stamp');
  return {
    getObserved: vi.fn(async () => null),
    nextStampFactory: vi.fn(async (clientId: string) => createStampFactory(clientId, 100)),
    putBackup: (...args: unknown[]) => putBackupMock(...(args as [])),
    saveMeta: (...args: unknown[]) => saveMetaMock(...(args as [])),
    kvSet: (...args: unknown[]) => kvSetMock(...(args as [])),
  };
});

const {
  locateRoots,
  collectExtraRootIds,
  flattenChromeTree,
  createInitialExecCtx,
  execMove,
  alignAppliedOrderInChrome,
  observeLocalChrome,
  applyTreeToChrome,
  isApplyingTreeToChrome,
} = await import('./observer');
const { buildObservedState } = await import('@bookmark-sync/shared/localDiff');
const { planApply } = await import('@bookmark-sync/shared/applyPlan');
const { getChildren, assignOrderKeys } = await import('@bookmark-sync/shared/tree');
const { createStampFactory } = await import('@bookmark-sync/shared/stamp');

function makeNode(
  id: string,
  title: string,
  extra: Partial<ExtraNode> = {},
): ExtraNode {
  return { id, title, ...extra } as ExtraNode;
}

function asChromeTree(nodes: ChromeNodeLike[]): ChromeNode[] {
  return nodes as unknown as ChromeNode[];
}

function makeSettings(patch: Partial<Settings> = {}): Settings {
  return {
    profileLabel: 'test',
    profileLabelCustom: false,
    clientId: 'dev',
    backendType: 'local-file',
    localRepoDir: '',
    localRepoId: null,
    weiyunToken: '',
    weiyunCloudPath: '',
    weiyunEndpoint: '',
    weiyunBinding: null,
    syncBar: true,
    syncOther: true,
    syncMobile: true,
    autoSync: false,
    autoPushDebounceSeconds: 10,
    pullIntervalMinutes: 5,
    conflictPolicy: 'manual',
    strictNodeConflict: false,
    dedupeConcurrentUrl: true,
    reuseResolutions: true,
    largeDeleteConfirmThreshold: 20,
    ...patch,
  };
}

interface RecNode {
  id: string;
  parentId: string;
  title: string;
  url?: string;
  folderType?: string;
  unmodifiable?: string;
  syncing?: boolean;
}

class MockBookmarks {
  nodes = new Map<string, RecNode>();
  childIds = new Map<string, string[]>();
  failNextMoves = 0;

  seed(tree: ExtraNode[]): void {
    this.nodes.clear();
    this.childIds.clear();
    const visit = (n: ExtraNode, parentId: string) => {
      const rec: RecNode = { id: n.id, parentId, title: n.title ?? '' };
      if (n.url !== undefined) rec.url = n.url;
      if (n.folderType !== undefined) rec.folderType = n.folderType;
      if (n.unmodifiable !== undefined) rec.unmodifiable = n.unmodifiable;
      if (n.syncing !== undefined) rec.syncing = n.syncing;
      this.nodes.set(n.id, rec);
      if (!this.childIds.has(parentId)) this.childIds.set(parentId, []);
      if (!this.childIds.get(parentId)!.includes(n.id)) {
        this.childIds.get(parentId)!.push(n.id);
      }
      if (n.children) {
        for (const child of n.children) {
          visit(child as ExtraNode, n.id);
        }
      }
    };
    for (const root of tree) visit(root, '');
  }

  private toNode(id: string): ChromeNode {
    const r = this.nodes.get(id)!;
    const siblings = this.childIds.get(r.parentId) ?? [];
    const base: Record<string, unknown> = {
      id: r.id,
      parentId: r.parentId || undefined,
      title: r.title,
      index: siblings.indexOf(id),
    };
    if (r.url !== undefined) base.url = r.url;
    if (r.folderType !== undefined) base.folderType = r.folderType;
    if (r.unmodifiable !== undefined) base.unmodifiable = r.unmodifiable;
    if (r.syncing !== undefined) base.syncing = r.syncing;
    if (this.childIds.has(id)) {
      base.children = (this.childIds.get(id) ?? []).map((cid) => this.toNode(cid));
    }
    return base as unknown as ChromeNode;
  }

  tree(): ChromeNode[] {
    return (this.childIds.get('') ?? []).map((id) => this.toNode(id));
  }

  getChildrenSync(parentId: string): ChromeNode[] {
    return (this.childIds.get(parentId) ?? []).map((id) => this.toNode(id));
  }

  childOrder(parentId: string): string[] {
    return [...(this.childIds.get(parentId) ?? [])];
  }

  setOrder(parentId: string, orderedIds: string[]): void {
    const cur = this.childIds.get(parentId);
    if (!cur) throw new Error(`no parent ${parentId}`);
    this.childIds.set(parentId, orderedIds.slice());
    for (const id of orderedIds) {
      this.nodes.get(id)!.parentId = parentId;
    }
  }

  api() {
    return {
      getTree: vi.fn(async () => this.tree()),
      getChildren: vi.fn(async (id: string) => this.getChildrenSync(id)),
      getSubTree: vi.fn(async (id: string) => [this.toNode(id)]),
      get: vi.fn(async (id: string) => {
        if (!this.nodes.has(id)) throw new Error(`bookmark not found: ${id}`);
        return [this.toNode(id)];
      }),
      move: vi.fn(async (id: string, details: { parentId?: string; index?: number }) => {
        if (this.failNextMoves > 0) {
          this.failNextMoves--;
          throw new Error('simulated chrome.bookmarks.move failure');
        }
        const rec = this.nodes.get(id);
        if (!rec) throw new Error(`move node not found: ${id}`);
        const targetPid = details.parentId ?? rec.parentId;
        const targetArr = this.childIds.get(targetPid);
        if (!targetArr) throw new Error(`target parent not found: ${targetPid}`);
        const preLen = targetArr.length;
        const index = details.index ?? preLen;
        if (!Number.isInteger(index) || index < 0 || index > preLen) {
          throw new RangeError(`Chrome move index ${index} out of bounds [0, ${preLen}]`);
        }

        const srcPid = rec.parentId;
        if (srcPid === targetPid) {
          const oldIdx = targetArr.indexOf(id);
          targetArr.splice(oldIdx, 1);
          const insertAt = index > oldIdx ? index - 1 : index;
          targetArr.splice(Math.max(0, Math.min(insertAt, targetArr.length)), 0, id);
        } else {
          const srcArr = this.childIds.get(srcPid);
          if (!srcArr) throw new Error(`source parent not found: ${srcPid}`);
          const si = srcArr.indexOf(id);
          if (si < 0) throw new Error(`id ${id} missing from source ${srcPid}`);
          srcArr.splice(si, 1);
          targetArr.splice(Math.min(index, targetArr.length), 0, id);
          rec.parentId = targetPid;
        }
        return this.toNode(id);
      }),
      create: vi.fn(async (details: { parentId: string; title?: string; url?: string }) => {
        const id = `gen-${this.nodes.size + 1}`;
        const rec: RecNode = { id, parentId: details.parentId, title: details.title ?? '' };
        if (details.url !== undefined) rec.url = details.url;
        this.nodes.set(id, rec);
        if (!this.childIds.has(details.parentId)) this.childIds.set(details.parentId, []);
        this.childIds.get(details.parentId)!.push(id);
        this.childIds.set(id, this.childIds.get(id) ?? []);
        return this.toNode(id);
      }),
      update: vi.fn(async (id: string, changes: { title?: string; url?: string }) => {
        const rec = this.nodes.get(id);
        if (!rec) throw new Error(`update node not found: ${id}`);
        if (changes.title !== undefined) rec.title = changes.title;
        if (changes.url !== undefined) rec.url = changes.url;
        return this.toNode(id);
      }),
      remove: vi.fn(async (id: string) => {
        this.removeNode(id);
      }),
      removeTree: vi.fn(async (id: string) => {
        this.removeNode(id);
      }),
    };
  }

  private removeNode(id: string): void {
    const rec = this.nodes.get(id);
    if (!rec) return;
    const sibs = this.childIds.get(rec.parentId);
    if (sibs) {
      const i = sibs.indexOf(id);
      if (i >= 0) sibs.splice(i, 1);
    }
    for (const cid of [...(this.childIds.get(id) ?? [])]) this.removeNode(cid);
    this.childIds.delete(id);
    this.nodes.delete(id);
  }
}

function installMockBookmarks(tree: ExtraNode[]): MockBookmarks {
  const mock = new MockBookmarks();
  mock.seed(tree);
  const g = globalThis as unknown as { chrome: { bookmarks: Record<string, unknown> } };
  g.chrome.bookmarks = mock.api();
  return mock;
}

describe('locateRoots 多根与 mobile 识别', () => {
  it('两个 bookmarks-bar + 一个 other 且无可见 mobile：优先 syncing 账号 bar，绝不把第二个 bar 当 mobile', () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar', syncing: false, children: [] }),
          makeNode('101', '书签栏', {
            folderType: 'bookmarks-bar',
            syncing: true,
            children: [makeNode('b1', 'A', { url: 'https://a.example/', parentId: '101', index: 0 })],
          }),
          makeNode('2', '其他书签', { folderType: 'other', syncing: true, children: [] }),
        ],
      }),
    ];
    const res = locateRoots(asChromeTree(tree));
    expect(res.mobilePresent).toBe(false);
    expect(res.rootIds['root:bar']).toBe('101');
    expect(res.rootIds['root:other']).toBe('2');
    expect(res.rootIds['root:bar']).not.toBe(res.rootIds['root:other']);
    expect(res.rootIds['root:bar']).not.toBe(res.rootIds['root:mobile']);
    expect(collectExtraRootIds(asChromeTree(tree), res.rootIds)).toEqual({ 'root:bar': ['1'] });
  });

  it('多个候选均无 syncing 字段时优先非空（children 较多）的根', () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar', syncing: false, children: [] }),
          makeNode('104', '书签栏', {
            folderType: 'bookmarks-bar',
            children: [
              makeNode('b1', 'A', { url: 'https://a.example/' }),
              makeNode('b2', 'B', { url: 'https://b.example/' }),
            ],
          }),
          makeNode('2', '其他书签', { folderType: 'other', children: [] }),
        ],
      }),
    ];
    const res = locateRoots(asChromeTree(tree));
    expect(res.rootIds['root:bar']).toBe('104');
    expect(res.mobilePresent).toBe(false);
    expect(collectExtraRootIds(asChromeTree(tree), res.rootIds)['root:bar']).toEqual(['1']);
  });

  it('正常 bar/other/mobile 三根一一对应', () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar' }),
          makeNode('2', '其他书签', { folderType: 'other' }),
          makeNode('3', '移动书签', { folderType: 'mobile' }),
        ],
      }),
    ];
    const res = locateRoots(asChromeTree(tree));
    expect(res.mobilePresent).toBe(true);
    expect(res.rootIds).toEqual({ 'root:bar': '1', 'root:other': '2', 'root:mobile': '3' });
    expect(collectExtraRootIds(asChromeTree(tree), res.rootIds)).toEqual({});
  });

  it('普通无 folderType 顶层目录与非匹配标题不误判为 mobile；匹配标题但带 folderType 的也不走标题兜底', () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar' }),
          makeNode('2', '其他书签', { folderType: 'other' }),
          makeNode('9', '工作收藏', { children: [] }),
          makeNode('8', '移动书签', { folderType: 'other' }),
        ],
      }),
    ];
    const res = locateRoots(asChromeTree(tree));
    expect(res.mobilePresent).toBe(false);
    expect(res.rootIds['root:mobile']).toBe('2');
    expect(collectExtraRootIds(asChromeTree(tree), res.rootIds)['root:mobile']).toBeUndefined();

    const untyped: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar' }),
          makeNode('2', '其他书签', { folderType: 'other' }),
          makeNode('3', 'Mobile Bookmarks', {}),
        ],
      }),
    ];
    const r2 = locateRoots(asChromeTree(untyped));
    expect(r2.mobilePresent).toBe(true);
    expect(r2.rootIds['root:mobile']).toBe('3');
  });

  it('managed / unmodifiable 根不作为候选主根', () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('m1', 'Managed Bookmarks', { folderType: 'managed' }),
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar', unmodifiable: 'managed' }),
          makeNode('101', '书签栏', { folderType: 'bookmarks-bar', syncing: true }),
          makeNode('2', '其他书签', { folderType: 'other' }),
        ],
      }),
    ];
    const res = locateRoots(asChromeTree(tree));
    expect(res.rootIds['root:bar']).toBe('101');
    expect(res.rootIds['root:other']).toBe('2');
    expect(res.mobilePresent).toBe(false);
    expect(collectExtraRootIds(asChromeTree(tree), res.rootIds)).toEqual({});
  });
});

describe('额外根子树观测与 planApply 交互', () => {
  const multiRootTree: ExtraNode[] = [
    makeNode('0', '', {
      children: [
        makeNode('1', '本地书签栏', {
          folderType: 'bookmarks-bar',
          syncing: false,
          children: [
            makeNode('cb', 'B', { url: 'https://b.example/' }),
            makeNode('cf', '文件夹F', {
              children: [makeNode('cb2', 'B2', { url: 'https://b2.example/' })],
            }),
          ],
        }),
        makeNode('101', '账号书签栏', {
          folderType: 'bookmarks-bar',
          syncing: true,
          children: [makeNode('ca', 'A', { url: 'https://a.example/' })],
        }),
        makeNode('2', '其他书签', {
          folderType: 'other',
          children: [makeNode('co', 'O', { url: 'https://o.example/' })],
        }),
      ],
    }),
  ];

  it('主根与额外根书签都采集到同一虚拟根，planApply 归拢到主根且不产生非预期 remove、不动永久根', () => {
    const chromeTree = asChromeTree(multiRootTree);
    const { rootIds, mobilePresent } = locateRoots(chromeTree);
    expect(mobilePresent).toBe(false);
    const extraRootIds = collectExtraRootIds(chromeTree, rootIds);
    expect(extraRootIds).toEqual({ 'root:bar': ['1'] });

    const { state } = buildObservedState({
      chromeTree: chromeTree as unknown as ChromeNodeLike[],
      rootIds,
      enabledRoots: ['root:bar', 'root:other'],
      extraRootIds,
      previous: null,
      now: 1000,
      stampFactory: createStampFactory('dev'),
    });

    const titles = Object.values(state.tree).map((n) => n.title).sort();
    expect(titles).toEqual(['A', 'B', 'B2', 'O', '文件夹F'].sort());
    const byTitle = (t: string) => Object.values(state.tree).find((n) => n.title === t)!;
    expect(byTitle('A').parentId).toBe('root:bar');
    expect(byTitle('B').parentId).toBe('root:bar');
    expect(byTitle('文件夹F').parentId).toBe('root:bar');
    expect(byTitle('B2').parentId).toBe(byTitle('文件夹F').id);
    expect(byTitle('O').parentId).toBe('root:other');
    expect(state.mapping.byChromeId['1']).toBeUndefined();
    expect(state.mapping.byChromeId['101']).toBeUndefined();
    expect(state.mapping.byChromeId['2']).toBeUndefined();

    const currentFlat = flattenChromeTree(chromeTree);
    const plan = planApply({
      target: state.tree,
      currentFlat,
      rootIds,
      mapping: state.mapping,
    });
    expect(plan.steps.filter((s) => s.op === 'remove')).toHaveLength(0);
    for (const s of plan.steps) {
      if ('chromeId' in s) {
        expect(s.chromeId).not.toBe('1');
        expect(s.chromeId).not.toBe('101');
        expect(s.chromeId).not.toBe('2');
        expect(s.chromeId).not.toBe('0');
      }
    }
    const bMove = plan.steps.find(
      (s) => s.op === 'move' && s.chromeId === state.mapping.byNodeId[byTitle('B').id],
    );
    expect(bMove && bMove.op === 'move' && bMove.parentChromeId).toBe('101');
  });
});

describe('execMove 与收尾顺序对齐（真实移除前 move 语义 mock）', () => {
  function makeBarTargetAndChrome(): {
    mock: MockBookmarks;
    target: NodeMap;
    rootIds: RootIdMap;
    currentFlat: ReturnType<typeof flattenChromeTree>;
    mapping: MappingState;
  } {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('101', '书签栏', {
            folderType: 'bookmarks-bar',
            children: [
              makeNode('ca', 'A', { url: 'https://a.example/' }),
              makeNode('cb', 'B', { url: 'https://b.example/' }),
              makeNode('cc', 'C', { url: 'https://c.example/' }),
              makeNode('cd', 'D', { url: 'https://d.example/' }),
              makeNode('ce', 'E', { url: 'https://e.example/' }),
            ],
          }),
          makeNode('102', '其他书签', {
            folderType: 'other',
            children: [
              makeNode('cx', 'X', { url: 'https://x.example/' }),
              makeNode('cy', 'Y', { url: 'https://y.example/' }),
            ],
          }),
        ],
      }),
    ];
    const mock = installMockBookmarks(tree);
    const chromeTree = mock.tree();
    const currentFlat = flattenChromeTree(chromeTree);
    const obs = buildObservedState({
      chromeTree: chromeTree as unknown as ChromeNodeLike[],
      rootIds: { 'root:bar': '101', 'root:other': '102', 'root:mobile': '102' },
      enabledRoots: ['root:bar', 'root:other'],
      previous: null,
      now: 1000,
      stampFactory: createStampFactory('dev'),
    }).state;

    const target: NodeMap = {};
    for (const [k, n] of Object.entries(obs.tree)) target[k] = { ...n };

    const setSiblings = (parentId: string, chromeOrder: string[]) => {
      const nodeIds = chromeOrder.map((cid) => obs.mapping.byChromeId[cid]);
      const keys = assignOrderKeys(nodeIds);
      nodeIds.forEach((nid, i) => {
        target[nid] = { ...target[nid], parentId, orderKey: keys[nid] };
      });
    };
    setSiblings('root:bar', ['ce', 'ca', 'cy', 'cd', 'cb']);
    setSiblings('root:other', ['cc', 'cx']);

    return {
      mock,
      target,
      rootIds: { 'root:bar': '101', 'root:other': '102', 'root:mobile': '102' },
      currentFlat,
      mapping: obs.mapping,
    };
  }

  it('连续执行 planApply 的多个同父/跨父 move 后，模拟 children 与真实 Chrome 每一步完全一致', async () => {
    const { mock, target, rootIds, currentFlat, mapping } = makeBarTargetAndChrome();
    const plan = planApply({ target, currentFlat, rootIds, mapping });
    expect(plan.steps.length).toBeGreaterThan(0);
    expect(plan.steps.every((s) => s.op === 'move')).toBe(true);

    const errors: Array<{ nodeId: string; op: string; message: string }> = [];
    const warnings: string[] = [];
    const ctx = createInitialExecCtx(
      target,
      rootIds,
      currentFlat,
      plan.adoptedMapping,
      errors,
      warnings,
    );

    for (const step of plan.steps) {
      if (step.op !== 'move') continue;
      await execMove(
        ctx,
        step.nodeId,
        step.chromeId,
        step.parentNodeId,
        step.parentChromeId,
        step.index,
      );
      expect(errors).toEqual([]);
      expect(ctx.simChildren.get('101')).toEqual(mock.childOrder('101'));
      expect(ctx.simChildren.get('102')).toEqual(mock.childOrder('102'));
    }

    expect(mock.childOrder('101')).toEqual(['ce', 'ca', 'cy', 'cd', 'cb']);
    expect(mock.childOrder('102')).toEqual(['cc', 'cx']);

    await alignAppliedOrderInChrome(ctx, ['root:bar', 'root:other'], rootIds);
    expect(errors).toEqual([]);
    expect(mock.childOrder('101')).toEqual(['ce', 'ca', 'cy', 'cd', 'cb']);
    expect(ctx.simChildren.get('101')).toEqual(mock.childOrder('101'));
  });

  it('execMove 失败后从 chrome.bookmarks.getChildren 重建模拟数组并记录错误', async () => {
    const { mock, target, rootIds, currentFlat, mapping } = makeBarTargetAndChrome();
    const errors: Array<{ nodeId: string; op: string; message: string }> = [];
    const warnings: string[] = [];
    const ctx = createInitialExecCtx(target, rootIds, currentFlat, mapping, errors, warnings);
    const barNodeId = mapping.byChromeId['cc'];
    mock.failNextMoves = 1;

    await execMove(ctx, barNodeId, 'cc', 'root:bar', '101', 0);
    expect(errors).toHaveLength(1);
    expect(errors[0].op).toBe('move');
    expect(errors[0].message).toContain('simulated');
    expect(ctx.simChildren.get('101')).toEqual(mock.childOrder('101'));
    expect(ctx.simParent.get('cc')).toBe('101');
  });

  it('对齐 pass 把漂移后的真实 Chrome 顺序对齐到 getChildren(target)，含保护子项的目录跳过并告警', async () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('101', '书签栏', {
            folderType: 'bookmarks-bar',
            children: [
              makeNode('cd', 'D', { url: 'https://d.example/' }),
              makeNode('cb', 'B', { url: 'https://b.example/' }),
              makeNode('ca', 'A', { url: 'https://a.example/' }),
              makeNode('cc', 'C', { url: 'https://c.example/' }),
            ],
          }),
          makeNode('102', '其他书签', {
            folderType: 'other',
            children: [
              makeNode('p1', 'P1', { url: 'https://p1.example/' }),
              makeNode('guard', 'Managed', { url: 'https://m.example/', unmodifiable: 'managed' }),
              makeNode('p2', 'P2', { url: 'https://p2.example/' }),
            ],
          }),
        ],
      }),
    ];
    const mock = installMockBookmarks(tree);
    const rootIds: RootIdMap = { 'root:bar': '101', 'root:other': '102', 'root:mobile': '102' };
    const mapping: MappingState = {
      byChromeId: { cd: 'nd', cb: 'nb', ca: 'na', cc: 'nc', p1: 'np1', p2: 'np2' },
      byNodeId: { nd: 'cd', nb: 'cb', na: 'ca', nc: 'cc', np1: 'p1', np2: 'p2' },
    };
    const target: NodeMap = {};
    const mk = (id: string, title: string, parentId: string, orderKey: string): SyncNode => ({
      id,
      kind: 'bookmark',
      title,
      url: `https://${title.toLowerCase()}.example/`,
      parentId,
      orderKey,
      stamps: {
        title: { wall: 1, seq: 1, clientId: 't' },
        url: { wall: 1, seq: 1, clientId: 't' },
        parent: { wall: 1, seq: 1, clientId: 't' },
        order: { wall: 1, seq: 1, clientId: 't' },
      },
    });
    target.na = mk('na', 'A', 'root:bar', 'k1');
    target.nb = mk('nb', 'B', 'root:bar', 'k2');
    target.nc = mk('nc', 'C', 'root:bar', 'k3');
    target.nd = mk('nd', 'D', 'root:bar', 'k4');
    target.np1 = mk('np1', 'P1', 'root:other', 'k1');
    target.np2 = mk('np2', 'P2', 'root:other', 'k2');

    const errors: Array<{ nodeId: string; op: string; message: string }> = [];
    const warnings: string[] = [];
    const ctx = createInitialExecCtx(target, rootIds, flattenChromeTree(mock.tree()), mapping, errors, warnings);
    const moveSpy = globalThis.chrome.bookmarks.move as unknown as ReturnType<typeof vi.fn>;

    await alignAppliedOrderInChrome(ctx, ['root:bar', 'root:other'], rootIds);

    expect(mock.childOrder('101')).toEqual(['ca', 'cb', 'cc', 'cd']);
    expect(ctx.simChildren.get('101')).toEqual(['ca', 'cb', 'cc', 'cd']);
    expect(errors).toEqual([]);
    expect(warnings.some((w) => w.includes('系统保护子项'))).toBe(true);
    expect(mock.childOrder('102')).toEqual(['p1', 'guard', 'p2']);
    expect(moveSpy.mock.calls.some(([id]) => id === 'guard')).toBe(false);
  });
});

describe('applyTreeToChrome 端到端（多根合并 + 顺序对齐 + 观测往返）', () => {
  beforeEach(() => {
    putBackupMock.mockClear();
    kvSetMock.mockClear();
    saveMetaMock.mockClear();
  });

  it('额外 bar 根书签被归拢不丢失，最终 observed 顺序与 orderKey/order Stamp 与 target 完全一致', async () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', {
            folderType: 'bookmarks-bar',
            syncing: false,
            children: [makeNode('c-l1', 'L1', { url: 'https://l1.example/' })],
          }),
          makeNode('101', '书签栏', {
            folderType: 'bookmarks-bar',
            syncing: true,
            children: [
              makeNode('c-a', 'A', { url: 'https://a.example/' }),
              makeNode('c-b', 'B', { url: 'https://b.example/' }),
            ],
          }),
          makeNode('2', '其他书签', {
            folderType: 'other',
            children: [makeNode('c-o', 'O', { url: 'https://o.example/' })],
          }),
        ],
      }),
    ];
    const mock = installMockBookmarks(tree);
    const settings = makeSettings({ syncBar: true, syncOther: true, syncMobile: true });

    const preObserved = await observeLocalChrome(settings, null, [], createStampFactory('dev', 1), 1000);
    const byTitle = (t: string) =>
      Object.values(preObserved.tree).find((n) => n.title === t)!;
    expect(byTitle('L1').parentId).toBe('root:bar');
    expect(byTitle('A').parentId).toBe('root:bar');

    const target: NodeMap = {};
    for (const [k, n] of Object.entries(preObserved.tree)) target[k] = { ...n };
    const barIds = [byTitle('B').id, byTitle('L1').id, byTitle('A').id];
    const keys = assignOrderKeys(barIds);
    barIds.forEach((nid, i) => {
      const orderStamp: Stamp = { wall: 7000 + i, seq: 50 + i, clientId: 'remote' };
      target[nid] = { ...target[nid], orderKey: keys[nid], stamps: { ...target[nid].stamps, order: orderStamp } };
    });
    const otherIds = [byTitle('O').id];
    const otherKeys = assignOrderKeys(otherIds);
    target[otherIds[0]] = { ...target[otherIds[0]], orderKey: otherKeys[otherIds[0]] };

    const result = await applyTreeToChrome(target, settings, 'unit-test');

    expect(result.errors).toEqual([]);
    expect(result.unappliedNodeIds).toEqual([]);
    expect(putBackupMock).toHaveBeenCalledTimes(1);

    expect(mock.childOrder('1')).toEqual([]);
    const barChromeOrder = mock.childOrder('101');
    const expectedChromeIds = getChildren(target, 'root:bar').map(
      (n) => result.observed.mapping.byNodeId[n.id] ?? preObserved.mapping.byNodeId[n.id],
    );
    expect(barChromeOrder).toEqual(expectedChromeIds);

    const gotBarTitles = getChildren(result.observed.tree, 'root:bar').map((n) => n.title);
    const wantBarTitles = getChildren(target, 'root:bar').map((n) => n.title);
    expect(gotBarTitles).toEqual(wantBarTitles);
    expect(wantBarTitles).toEqual(['B', 'L1', 'A']);

    for (const id of Object.keys(target)) {
      const v = result.observed.tree[id];
      expect(v).toBeTruthy();
      expect(v.orderKey).toBe(target[id].orderKey);
      expect(v.stamps.order).toEqual(target[id].stamps.order);
      expect(v.parentId).toBe(target[id].parentId);
    }

    const allChromeIds = Array.from(mock.nodes.keys());
    expect(allChromeIds).toContain('1');
    expect(allChromeIds).toContain('101');
    expect(allChromeIds).toContain('2');
  });
});


describe('applyTreeToChrome 非启用虚拟根作用域保护（移动设备书签根隔离）', () => {
  const makeSyncNode = (
    id: string,
    kind: 'folder' | 'bookmark',
    parentId: string,
    title: string,
    orderKey: string,
    url?: string,
  ): SyncNode => {
    const st = createStampFactory('remote', 8000);
    const stamps: SyncNode['stamps'] = { title: st(), parent: st(), order: st() };
    if (kind === 'bookmark') stamps.url = st();
    const n: SyncNode = { id, kind, parentId, title, orderKey, stamps };
    if (kind === 'bookmark') n.url = url ?? '';
    return n;
  };

  it('本机无可见 mobile 根（syncMobile=true 也无根）时，仓库的 root:mobile 目标绝不写入 other 根', async () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar', children: [makeNode('c-b', '栏内', { url: 'https://bar.example/' })] }),
          makeNode('2', '其他书签', { folderType: 'other', children: [makeNode('c-o', '其它内', { url: 'https://other.example/' })] }),
        ],
      }),
    ];
    const mock = installMockBookmarks(tree);
    const settings = makeSettings({ syncBar: true, syncOther: true, syncMobile: true });

    const target: NodeMap = {
      nb: makeSyncNode('nb', 'bookmark', 'root:bar', '栏内', '1', 'https://bar.example/'),
      no: makeSyncNode('no', 'bookmark', 'root:other', '其它内', '1', 'https://other.example/'),
      mf: makeSyncNode('mf', 'folder', 'root:mobile', '手机目录', '1'),
      mb: makeSyncNode('mb', 'bookmark', 'mf', '移动根下书签', '1', 'https://mob.example/'),
    };
    const result = await applyTreeToChrome(target, settings, 'scope-test');
    expect(result.errors).toEqual([]);
    expect(result.unappliedNodeIds).toEqual([]);
    expect(mock.childOrder('2')).toEqual(['c-o']);
    expect(mock.childOrder('1')).toEqual(['c-b']);
    expect(Array.from(mock.nodes.values()).some((n) => n.title === '手机目录')).toBe(false);
    expect(Array.from(mock.nodes.values()).some((n) => n.title === '移动根下书签')).toBe(false);
    expect(result.observed.tree.mf).toBeUndefined();
    expect(result.observed.tree.mb).toBeUndefined();
  });

  it('本机有 mobile 根但用户关闭 syncMobile 时，不改动移动根也不重复创建同名 URL 书签', async () => {
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar', children: [] }),
          makeNode('2', '其他书签', { folderType: 'other', children: [] }),
          makeNode('3', '移动书签', { folderType: 'mobile', children: [makeNode('c-m', '原移动书签', { url: 'https://mob.example/' })] }),
        ],
      }),
    ];
    const mock = installMockBookmarks(tree);
    const settings = makeSettings({ syncBar: true, syncOther: true, syncMobile: false });
    const target: NodeMap = {
      mbNew: makeSyncNode('mbNew', 'bookmark', 'root:mobile', '远端移动书签', '1', 'https://mob.example/'),
    };
    const result = await applyTreeToChrome(target, settings, 'scope-test-off');
    expect(result.errors).toEqual([]);
    expect(result.unappliedNodeIds).toEqual([]);
    expect(mock.childOrder('3')).toEqual(['c-m']);
    expect(Array.from(mock.nodes.values()).filter((n) => n.url === 'https://mob.example/')).toHaveLength(1);
  });
});

describe('isApplyingTreeToChrome 自身回显标记', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('应用期间为 true，结束后 2.5 秒静默窗口内为 true，窗口过后为 false；异常路径也不泄漏计数', async () => {
    const base = Date.now() + 20_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    const tree: ExtraNode[] = [
      makeNode('0', '', {
        children: [
          makeNode('1', '书签栏', { folderType: 'bookmarks-bar', children: [] }),
          makeNode('2', '其他书签', { folderType: 'other', children: [] }),
        ],
      }),
    ];
    installMockBookmarks(tree);
    const settings = makeSettings();
    const st = createStampFactory('echo-client', 1);
    const target: NodeMap = {
      b1: {
        id: 'b1',
        kind: 'bookmark',
        parentId: 'root:bar',
        title: '回显测试',
        orderKey: '1',
        url: 'https://echo.example/',
        stamps: { title: st(), parent: st(), order: st(), url: st() },
      },
    };

    expect(isApplyingTreeToChrome()).toBe(false);

    const g = globalThis as unknown as { chrome: { bookmarks: { getTree: () => Promise<unknown> } } };
    const origGetTree = g.chrome.bookmarks.getTree;
    let sawActiveDuringApply = false;
    g.chrome.bookmarks.getTree = async () => {
      if (isApplyingTreeToChrome()) sawActiveDuringApply = true;
      return origGetTree();
    };

    await applyTreeToChrome(target, settings, 'echo-test');
    expect(sawActiveDuringApply).toBe(true);
    expect(isApplyingTreeToChrome()).toBe(true); // quiet window

    nowSpy.mockReturnValue(base + 2_600);
    expect(isApplyingTreeToChrome()).toBe(false);

    nowSpy.mockReturnValue(base + 3_000);
    g.chrome.bookmarks.getTree = async () => {
      throw new Error('模拟 getTree 失败');
    };
    await expect(applyTreeToChrome(target, settings, 'echo-fail')).rejects.toThrow('模拟 getTree 失败');
    expect(isApplyingTreeToChrome()).toBe(true); // quiet window after failure too
    nowSpy.mockReturnValue(base + 6_000);
    expect(isApplyingTreeToChrome()).toBe(false); // counter decremented in finally
  });
});

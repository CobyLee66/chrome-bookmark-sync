import { describe, it, expect } from 'vitest';
import {
  ensureValidParents,
  buildVerifiedTree,
  buildSmartAlignment,
  buildRemoteWinsOnboardingTarget,
} from './engineHelpers';
import { validateTreeHealth, getChildren, isVirtualRoot } from '@bookmark-sync/shared/tree';
import type { NodeMap, Stamp, SyncNode } from '@bookmark-sync/shared/types';

function stamp(wall = 100, clientId = 'c', seq = 1): Stamp {
  return { wall, seq, clientId };
}

function folder(id: string, parentId: string, title = id): SyncNode {
  return {
    id,
    kind: 'folder',
    parentId,
    orderKey: 'k-' + id,
    title,
    stamps: { title: stamp(), parent: stamp(), order: stamp() },
  };
}

function bm(id: string, parentId: string, title = id, url = `https://example.com/${id}`): SyncNode {
  return {
    id,
    kind: 'bookmark',
    parentId,
    orderKey: 'k-' + id,
    title,
    url,
    stamps: { title: stamp(), url: stamp(), parent: stamp(), order: stamp() },
  };
}

describe('engineHelpers 纯函数测试（无 chrome 全局副作用）', () => {
  it('ensureValidParents 只在直接父目录缺失时兜底，不把父目录仍存在的子项拍平到 root:other', () => {
    const input: NodeMap = {
      orphanParent: folder('orphanParent', 'missingGrandParent'),
      childOfOrphan: folder('childOfOrphan', 'orphanParent'),
      bmInsideChild: bm('bmInsideChild', 'childOfOrphan'),
      missingDirect: bm('missingDirect', 'missingFolder'),
      selfParent: folder('selfParent', 'selfParent'),
    };
    const out = ensureValidParents(input);
    const h = validateTreeHealth(out);
    expect(h.orphanIds).toEqual([]);
    expect(h.cycleIds).toEqual([]);
    expect(out['childOfOrphan'].parentId).toBe('orphanParent');
    expect(out['bmInsideChild'].parentId).toBe('childOfOrphan');
    expect(out['orphanParent'].parentId).not.toBe('missingGrandParent');
    expect(isVirtualRoot(out['missingDirect'].parentId)).toBe(true);

    const out2 = ensureValidParents(out);
    expect(out2).toEqual(out);
  });

  it('ensureValidParents 打破环时保持其余层级健康，folder 去 url、bookmark 补 url', () => {
    const a = folder('a', 'c');
    const b = folder('b', 'a');
    const c = folder('c', 'b');
    const bmInB = bm('bmInB', 'b');
    const badBm = { ...bm('badBm', 'a'), url: undefined } as SyncNode;
    const fWithUrl = { ...folder('fWithUrl', 'root:bar'), url: 'https://should-remove.example/' } as SyncNode;
    const out = ensureValidParents({ a, b, c, bmInB, badBm, fWithUrl });
    const h = validateTreeHealth(out);
    expect(h.cycleIds).toEqual([]);
    expect(h.orphanIds).toEqual([]);
    expect(out['bmInB'].parentId).toBe('b');
    expect(out['badBm'].url).toBe('');
    expect('url' in out['fWithUrl']).toBe(false);
  });

  it('engineHelpers 导出的 buildSmartAlignment 不拍平目录且三树通过 ensureValidParents', () => {
    const remoteTree: NodeMap = {
      Rf: folder('Rf', 'root:bar', '资料'),
      rb: bm('rb', 'Rf', '书签', 'https://a.example.com/'),
    };
    const localTree: NodeMap = {
      Lf: folder('Lf', 'root:bar', '资料'),
      lb: bm('lb', 'Lf', '书签', 'https://a.example.com/'),
      lLocalOnly: bm('lLocalOnly', 'Lf', '本地独有', 'https://local.example.com/'),
    };
    const aligned = buildSmartAlignment(localTree, remoteTree);
    for (const t of [aligned.syntheticBase, aligned.alignedLocal, aligned.alignedRemote]) {
      const fixed = ensureValidParents(t);
      expect(Object.keys(fixed).sort()).toEqual(Object.keys(t).sort());
      for (const id of Object.keys(t)) {
        expect(fixed[id].parentId).toBe(t[id].parentId);
      }
    }
  });

  it('buildVerifiedTree 在 remote-wins / canonical id 场景不误删 target 中保留的本机额外书签', () => {
    const preApplyTree: NodeMap = {
      Ljia: folder('Ljia', 'root:bar', '甲'),
      l1: bm('l1', 'Ljia', '书签1', 'https://j.example.com/1'),
      lExtra: bm('lExtra', 'Ljia', '额外书签', 'https://j.example.com/extra'),
      lRootExtra: bm('lRootExtra', 'root:other', '其他根额外', 'https://other.example.com/extra'),
    };
    const remoteTree: NodeMap = {
      Rjia: folder('Rjia', 'root:bar', '甲'),
      r1: bm('r1', 'Rjia', '书签1远端名', 'https://j.example.com/1'),
    };
    const target = buildRemoteWinsOnboardingTarget(remoteTree, preApplyTree);

    const postApplyTree: NodeMap = {
      Rjia: { ...target['Rjia'], orderKey: target['Rjia'].orderKey },
      r1: { ...target['r1'] },
      lExtra: { ...target['lExtra'] },
      lRootExtra: { ...target['lRootExtra'] },
    };
    const verified = buildVerifiedTree(target, preApplyTree, postApplyTree, []);
    expect(verified['lExtra']).toBeDefined();
    expect(verified['lExtra'].parentId).toBe('Rjia');
    expect(verified['lRootExtra']).toBeDefined();
    expect(verified['lRootExtra'].parentId).toBe('root:other');
    expect(verified['r1']).toBeDefined();
    expect(verified['Rjia']).toBeDefined();
    expect(verified['Ljia']).toBeUndefined();
    expect(validateTreeHealth(verified).orphanIds).toEqual([]);
    expect(getChildren(verified, 'Rjia').map((n) => n.id).sort()).toEqual(['lExtra', 'r1'].sort());
  });
});


describe('buildVerifiedTree 对未在本机观测的根目录节点保留原样', () => {
  it('preApply/postApply 只有本机启用根观测结果时，target 里的 root:mobile 子树不被当成删除或改写', () => {
    const mobileFolder = folder('mf', 'root:mobile', '手机目录');
    const mobileBm: SyncNode = {
      id: 'mb',
      kind: 'bookmark',
      parentId: 'mf',
      orderKey: 'm1',
      title: '手机书签',
      url: 'https://mobile.example/',
      stamps: { title: stamp(), parent: stamp(), order: stamp(), url: stamp() },
    };
    const barFolder = folder('bf', 'root:bar', '栏目录');
    const targetTree: NodeMap = { mf: mobileFolder, mb: mobileBm, bf: barFolder };
    const preApply: NodeMap = { bf: barFolder };
    const postApply: NodeMap = { bf: barFolder };
    const verified = buildVerifiedTree(targetTree, preApply, postApply, []);
    expect(verified.mf).toBeTruthy();
    expect(verified.mb).toBeTruthy();
    expect(verified.mb.parentId).toBe('mf');
    expect(verified.bf).toBeTruthy();
  });
});

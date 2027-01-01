import { describe, it, expect } from 'vitest';
import { computeChromeMoveApiIndex } from './moveOrder';

class ToyChrome {
  children: Record<string, string[]>;

  constructor(initial: Record<string, string[]>) {
    this.children = {};
    for (const [pid, arr] of Object.entries(initial)) {
      this.children[pid] = [...arr];
    }
  }

  private locateParent(id: string): string | undefined {
    for (const [pid, arr] of Object.entries(this.children)) {
      if (arr.includes(id)) return pid;
    }
    return undefined;
  }

  move(id: string, details: { parentId: string; index: number }): void {
    const targetArr = this.children[details.parentId];
    if (!targetArr) throw new Error(`unknown parent ${details.parentId}`);
    const preLen = targetArr.length;
    const index = details.index;
    if (!Number.isInteger(index) || index < 0 || index > preLen) {
      throw new RangeError(`invalid Chrome move index ${index} for preRemovalLength ${preLen}`);
    }

    const srcParent = this.locateParent(id);
    if (!srcParent) throw new Error(`node ${id} not found`);

    if (srcParent === details.parentId) {
      const oldIdx = targetArr.indexOf(id);
      targetArr.splice(oldIdx, 1);
      const insertAt = index > oldIdx ? index - 1 : index;
      targetArr.splice(Math.max(0, Math.min(insertAt, targetArr.length)), 0, id);
    } else {
      const srcArr = this.children[srcParent];
      srcArr.splice(srcArr.indexOf(id), 1);
      const insertAt = Math.min(index, targetArr.length);
      targetArr.splice(insertAt, 0, id);
    }
  }
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = items.slice(0, i).concat(items.slice(i + 1));
    for (const p of permutations(rest)) {
      out.push([items[i], ...p]);
    }
  }
  return out;
}

describe('computeChromeMoveApiIndex', () => {
  it('toy Chrome 模型复现 Chrome 159 实测的移除前索引行为', () => {
    const toy = new ToyChrome({ P: ['A', 'B', 'C', 'D'] });
    toy.move('C', { parentId: 'P', index: 0 });
    expect(toy.children.P).toEqual(['C', 'A', 'B', 'D']);
    toy.move('C', { parentId: 'P', index: 2 });
    expect(toy.children.P).toEqual(['A', 'C', 'B', 'D']);
    expect(toy.children.P.indexOf('C')).toBe(1);
    toy.move('C', { parentId: 'P', index: 3 });
    expect(toy.children.P).toEqual(['A', 'B', 'C', 'D']);
    expect(toy.children.P.indexOf('C')).toBe(2);
  });

  it('同父与跨父公式边界值正确且始终返回整数', () => {
    expect(
      computeChromeMoveApiIndex({
        oldParentChromeId: 'P',
        oldIndexInTargetPreRemoval: 0,
        targetParentChromeId: 'P',
        desiredPostIndex: 3,
        targetPreRemovalLength: 4,
      }),
    ).toBe(4);
    expect(
      computeChromeMoveApiIndex({
        oldParentChromeId: 'P',
        oldIndexInTargetPreRemoval: 3,
        targetParentChromeId: 'P',
        desiredPostIndex: 1,
        targetPreRemovalLength: 4,
      }),
    ).toBe(1);
    expect(
      computeChromeMoveApiIndex({
        oldParentChromeId: 'S',
        oldIndexInTargetPreRemoval: -1,
        targetParentChromeId: 'P',
        desiredPostIndex: 3,
        targetPreRemovalLength: 3,
      }),
    ).toBe(3);
    expect(
      computeChromeMoveApiIndex({
        oldParentChromeId: undefined,
        oldIndexInTargetPreRemoval: -1,
        targetParentChromeId: 'P',
        desiredPostIndex: 99,
        targetPreRemovalLength: 2,
      }),
    ).toBe(2);
    const frac = computeChromeMoveApiIndex({
      oldParentChromeId: 'P',
      oldIndexInTargetPreRemoval: 1,
      targetParentChromeId: 'P',
      desiredPostIndex: 2.7,
      targetPreRemovalLength: 4,
    });
    expect(Number.isInteger(frac)).toBe(true);
    expect(frac).toBe(3);
  });

  for (let n = 1; n <= 8; n++) {
    it(`同父穷举：长度 ${n} 的全部排列 × 每个元素移到每个移除后位置`, { timeout: 30000 }, () => {
      const base = Array.from({ length: n }, (_, i) => `id-${i}`);
      const perms = permutations(base);
      let cases = 0;
      for (const start of perms) {
        for (let pick = 0; pick < n; pick++) {
          const id = start[pick];
          for (let desired = 0; desired < n; desired++) {
            const apiIndex = computeChromeMoveApiIndex({
              oldParentChromeId: 'P',
              oldIndexInTargetPreRemoval: start.indexOf(id),
              targetParentChromeId: 'P',
              desiredPostIndex: desired,
              targetPreRemovalLength: start.length,
            });
            const toy = new ToyChrome({ P: start });
            toy.move(id, { parentId: 'P', index: apiIndex });
            const expected = start.filter((x) => x !== id);
            expected.splice(desired, 0, id);
            if (toy.children.P.join(',') !== expected.join(',')) {
              throw new Error(
                `n=${n} start=[${start}] id=${id} desired=${desired} apiIndex=${apiIndex} got=[${toy.children.P}] want=[${expected}]`,
              );
            }
            cases++;
          }
        }
      }
      expect(cases).toBe(perms.length * n * n);
    });
  }

  it('同父越界 desiredPostIndex 会被安全收敛到合法范围', () => {
    const start = ['A', 'B', 'C', 'D'];
    for (const desired of [-10, -1, 4, 5, 100]) {
      const apiIndex = computeChromeMoveApiIndex({
        oldParentChromeId: 'P',
        oldIndexInTargetPreRemoval: 1,
        targetParentChromeId: 'P',
        desiredPostIndex: desired,
        targetPreRemovalLength: start.length,
      });
      const toy = new ToyChrome({ P: start });
      toy.move('B', { parentId: 'P', index: apiIndex });
      const clamped = Math.max(0, Math.min(desired, start.length - 1));
      const expected = start.filter((x) => x !== 'B');
      expected.splice(clamped, 0, 'B');
      expect(toy.children.P).toEqual(expected);
    }
  });

  it('跨父穷举：不同源/目标长度、排列与目标插入位置 0..m（含末尾）', () => {
    for (let srcLen = 1; srcLen <= 5; srcLen++) {
      for (let tgtLen = 0; tgtLen <= 5; tgtLen++) {
        const srcPerms = srcLen <= 4 ? permutations(Array.from({ length: srcLen }, (_, i) => `s${i}`)) : [
          Array.from({ length: srcLen }, (_, i) => `s${i}`),
          Array.from({ length: srcLen }, (_, i) => `s${srcLen - 1 - i}`),
        ];
        const tgtBase = Array.from({ length: tgtLen }, (_, i) => `t${i}`);
        const tgtPerms = tgtLen <= 3
          ? permutations(tgtBase)
          : [tgtBase, [...tgtBase].reverse()];
        for (const src of srcPerms) {
          for (const tgt of tgtPerms) {
            for (const id of src) {
              for (let desired = 0; desired <= tgtLen; desired++) {
                const apiIndex = computeChromeMoveApiIndex({
                  oldParentChromeId: 'S',
                  oldIndexInTargetPreRemoval: tgt.indexOf(id),
                  targetParentChromeId: 'T',
                  desiredPostIndex: desired,
                  targetPreRemovalLength: tgt.length,
                });
                expect(apiIndex).toBe(desired);
                const toy = new ToyChrome({ S: src, T: tgt });
                toy.move(id, { parentId: 'T', index: apiIndex });
                const expectedT = tgt.slice();
                expectedT.splice(desired, 0, id);
                expect(toy.children.T).toEqual(expectedT);
                expect(toy.children.S).toEqual(src.filter((x) => x !== id));
              }
            }
          }
        }
      }
    }
  });

  it('连续多次同父/跨父移动序列不发生模拟漂移', () => {
    const base = ['A', 'B', 'C', 'D'];
    for (const start of permutations(base)) {
      for (let firstPick = 0; firstPick < 4; firstPick++) {
        for (let firstPos = 0; firstPos < 4; firstPos++) {
          for (let secondPick = 0; secondPick < 4; secondPick++) {
            for (let secondPos = 0; secondPos < 5; secondPos++) {
              const toy = new ToyChrome({ P: start, Q: ['X', 'Y'] });
              const simP = start.slice();
              const simQ = ['X', 'Y'];

              const applySim = (id: string, targetSim: string[], postIdx: number) => {
                const oldIdx = targetSim.indexOf(id);
                if (oldIdx >= 0) targetSim.splice(oldIdx, 1);
                targetSim.splice(Math.min(postIdx, targetSim.length), 0, id);
              };

              const id1 = simP[firstPick];
              const old1 = simP.indexOf(id1);
              const api1 = computeChromeMoveApiIndex({
                oldParentChromeId: 'P',
                oldIndexInTargetPreRemoval: old1,
                targetParentChromeId: 'P',
                desiredPostIndex: firstPos,
                targetPreRemovalLength: simP.length,
              });
              toy.move(id1, { parentId: 'P', index: api1 });
              applySim(id1, simP, firstPos);
              expect(toy.children.P).toEqual(simP);

              const movingCross = simQ[secondPick % simQ.length];
              const targetPos = Math.min(secondPos, simP.length);
              const api2 = computeChromeMoveApiIndex({
                oldParentChromeId: 'Q',
                oldIndexInTargetPreRemoval: simP.indexOf(movingCross),
                targetParentChromeId: 'P',
                desiredPostIndex: targetPos,
                targetPreRemovalLength: simP.length,
              });
              toy.move(movingCross, { parentId: 'P', index: api2 });
              const qIdx = simQ.indexOf(movingCross);
              if (qIdx >= 0) simQ.splice(qIdx, 1);
              applySim(movingCross, simP, targetPos);
              expect(toy.children.P).toEqual(simP);
              expect(toy.children.Q).toEqual(simQ);
            }
          }
        }
      }
    }
  });
});

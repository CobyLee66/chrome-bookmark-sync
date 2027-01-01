import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  sha256Hex,
  computeCommitId,
  createCommit,
  computeTreeHash,
} from './canonical';
import { compareStamp, maxStamp, createStampFactory } from './stamp';
import {
  exportSnapshotToHtml,
  snapshotToBackupJson,
  parseSnapshotBackupJson,
} from './backup';
import type { Snapshot, SyncNode } from './types';

describe('canonicalJson', () => {
  it('递归排序 key、忽略 undefined、保留数组顺序且与 Python 紧凑格式一致', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: undefined }, z: [3, { y: 1, x: 0 }] })).toBe(
      '{"a":{"d":2},"b":1,"z":[3,{"x":0,"y":1}]}',
    );
    expect(canonicalJson({ s: '中文🚀\n"\\' })).toBe(JSON.stringify({ s: '中文🚀\n"\\' }));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(null)).toBe('null');
    expect(() => canonicalJson(NaN)).toThrow();
    expect(() => canonicalJson(Infinity)).toThrow();
  });

  it('键插入顺序不影响 canonical 输出', () => {
    const a = { x: 1, y: 2, z: [1, 2] };
    const b = { z: [1, 2], y: 2, x: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
});

describe('sha256Hex 纯 TS 同步实现', () => {
  it('标准测试向量', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('块边界长度字符串与 Node crypto 完全一致', () => {
    for (const len of [0, 1, 31, 32, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1024]) {
      const s = 'a'.repeat(len);
      expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
    }
  });

  it('中文、emoji 与随机字符串与 Node crypto 一致', () => {
    const samples = [
      '中文测试字符串：书签同步与冲突合并',
      '🚀🎉🌏🔥 混合 ASCII and emojis ✨',
      '\u0000\u0001\n\r\t"\\特殊控制字符',
    ];
    for (let i = 0; i < 40; i++) {
      let s = '样本' + i + '😀';
      for (let j = 0; j < i * 3; j++) s += String.fromCodePoint(0x4e00 + ((i * 31 + j) % 500));
      samples.push(s);
    }
    for (const s of samples) {
      expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
    }
  });

  it('超过 64KB 的长字符串与 Node crypto 一致', () => {
    let longS = '';
    for (let i = 0; i < 3000; i++) longS += `第${i}行：中文与 emoji 🚀🌈 及随机数 ${Math.sin(i)}\n`;
    longS += 'x'.repeat(70000);
    expect(longS.length).toBeGreaterThan(65536);
    expect(sha256Hex(longS)).toBe(createHash('sha256').update(longS, 'utf8').digest('hex'));
  });
});

describe('Commit ID / TreeHash / Stamp', () => {
  const baseFields = {
    parents: ['p1', 'p2'],
    treeHash: 'a'.repeat(64),
    createdAt: 1700000000000,
    author: { clientId: 'client-a', label: '设备 A' },
    message: 'merge 提交',
  };

  it('computeCommitId 遵循白名单、stats/resolutions 包含规则与 parents 顺序', () => {
    const id1 = computeCommitId(baseFields);
    const id2 = computeCommitId({
      message: baseFields.message,
      author: baseFields.author,
      createdAt: baseFields.createdAt,
      treeHash: baseFields.treeHash,
      parents: ['p1', 'p2'],
    });
    expect(id1).toBe(id2);
    expect(id1).toHaveLength(64);

    expect(computeCommitId({ ...baseFields, stats: undefined })).toBe(id1);
    expect(computeCommitId({ ...baseFields, resolutions: [] })).toBe(id1);
    expect(computeCommitId({ ...baseFields, resolutions: undefined })).toBe(id1);

    const withStats = computeCommitId({ ...baseFields, stats: { added: 1, modified: 0, moved: 0, deleted: 0 } });
    expect(withStats).not.toBe(id1);

    const withRes = computeCommitId({
      ...baseFields,
      resolutions: [
        {
          conflictFingerprint: 'fp',
          nodeId: 'n1',
          kind: 'title',
          choice: 'ours',
          resultNode: null,
          resolvedAt: 1,
          resolvedBy: 'c',
        },
      ],
    });
    expect(withRes).not.toBe(id1);

    expect(computeCommitId({ ...baseFields, parents: ['p2', 'p1'] })).not.toBe(id1);
    const extra = { ...baseFields, extraField: 'should-be-ignored' } as typeof baseFields;
    expect(computeCommitId(extra)).toBe(id1);
  });

  it('createCommit 与 computeTreeHash', () => {
    const c = createCommit(baseFields);
    expect(c.id).toBe(computeCommitId(baseFields));
    expect(computeCommitId(c)).toBe(c.id);
    expect(c.author).toEqual(baseFields.author);

    const snap = { nodes: {} };
    expect(computeTreeHash(snap)).toBe(sha256Hex(canonicalJson(snap)));
  });

  it('compareStamp 与 createStampFactory 单调 seq', () => {
    const a = { wall: 100, seq: 1, clientId: 'a' };
    const b = { wall: 100, seq: 1, clientId: 'b' };
    const c = { wall: 100, seq: 2, clientId: 'a' };
    const d = { wall: 101, seq: 1, clientId: 'a' };
    expect(compareStamp(a, a)).toBe(0);
    expect(compareStamp(a, b)).toBeLessThan(0);
    expect(compareStamp(b, a)).toBeGreaterThan(0);
    expect(compareStamp(b, c)).toBeLessThan(0);
    expect(compareStamp(c, d)).toBeLessThan(0);
    expect(maxStamp(a, c)).toBe(c);
    expect(maxStamp(d, c)).toBe(d);

    const factory = createStampFactory('client-x', 10);
    const s1 = factory(500);
    const s2 = factory(500);
    const s3 = factory(100);
    expect(s1).toEqual({ wall: 500, seq: 11, clientId: 'client-x' });
    expect(s2.seq).toBe(12);
    expect(s3.seq).toBe(13);
    expect(s3.wall).toBe(100);
    expect(compareStamp(s1, s2)).toBeLessThan(0);
    expect(s3.seq > s2.seq).toBe(true);

    const autoFactory = createStampFactory('auto');
    const before = Date.now();
    const autoStamp = autoFactory();
    expect(autoStamp.wall).toBeGreaterThanOrEqual(before);
    expect(autoStamp.seq).toBe(1);
  });
});

describe('backup 导出与解析', () => {
  it('exportSnapshotToHtml 输出 Netscape 格式并正确转义', () => {
    const bm: SyncNode = {
      id: 'b1',
      kind: 'bookmark',
      parentId: 'root:bar',
      orderKey: 'k1',
      title: '标题 <A> & "B"',
      url: 'https://example.com/?a=1&b=2',
      stamps: {
        title: { wall: 1700000000000, seq: 1, clientId: 'c' },
        parent: { wall: 1700000000000, seq: 1, clientId: 'c' },
        order: { wall: 1700000000000, seq: 1, clientId: 'c' },
        url: { wall: 1700000000000, seq: 1, clientId: 'c' },
      },
    };
    const snap: Snapshot = { nodes: { b1: bm } };
    const html = exportSnapshotToHtml(snap);
    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain('<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">');
    expect(html).toContain('<TITLE>Bookmarks</TITLE>');
    expect(html).toContain('<H1>Bookmarks</H1>');
    expect(html).toContain('<DL><p>');
    expect(html).toContain('PERSONAL_TOOLBAR_FOLDER="true"');
    expect(html).toContain('其他书签');
    expect(html).toContain('移动设备书签');
    expect(html).toContain('ADD_DATE="1700000000"');
    expect(html).toContain('HREF="https://example.com/?a=1&amp;b=2"');
    expect(html).toContain('标题 &lt;A&gt; &amp; &quot;B&quot;');
  });

  it('JSON 备份往返与非法输入报错', () => {
    const snap: Snapshot = {
      nodes: {
        f: {
          id: 'f',
          kind: 'folder',
          parentId: 'root:other',
          orderKey: 'k',
          title: '文件夹',
          stamps: {
            title: { wall: 1, seq: 1, clientId: 'c' },
            parent: { wall: 1, seq: 1, clientId: 'c' },
            order: { wall: 1, seq: 1, clientId: 'c' },
          },
        },
      },
    };
    const text = snapshotToBackupJson(snap, { label: '备份1' });
    expect(JSON.parse(text).label).toBe('备份1');
    expect(parseSnapshotBackupJson(text)).toEqual(snap);
    expect(parseSnapshotBackupJson(JSON.stringify({ nodes: snap.nodes }))).toEqual(snap);

    expect(() => parseSnapshotBackupJson('not json')).toThrow(/备份/);
    expect(() => parseSnapshotBackupJson('{"foo": 1}')).toThrow(/备份/);
    expect(() => parseSnapshotBackupJson(JSON.stringify({ snapshot: { nodes: { bad: { id: 1 } } } }))).toThrow(/备份/);
  });
});

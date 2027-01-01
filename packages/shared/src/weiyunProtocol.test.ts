import { describe, it, expect, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WEIYUN_BLOCK_SIZE,
  IncrementalSha1,
  IncrementalMd5,
  bytesToBase64,
  base64ToBytes,
  utf8Encode,
  calcUploadParamsFromBytes,
} from './weiyunProtocol';
import type { WeiyunUploadHashParams } from './weiyunProtocol';

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pseudoRandomBytes(size: number, seed: number): Uint8Array {
  const rand = makePrng(seed);
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    out[i] = Math.floor(rand() * 256);
  }
  return out;
}

function nodeSha1Hex(data: Uint8Array): string {
  return createHash('sha1').update(data).digest('hex');
}

function nodeMd5Hex(data: Uint8Array): string {
  return createHash('md5').update(data).digest('hex');
}

describe('IncrementalSha1', () => {
  it('WEIYUN_BLOCK_SIZE 常量与空输入摘要', () => {
    expect(WEIYUN_BLOCK_SIZE).toBe(524288);
    expect(new IncrementalSha1().hexDigest()).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
  });

  const sizes = [
    0, 1, 55, 56, 63, 64, 65, 127, 128, 129,
    524287, 524288, 524289, 2 * 524288 + 13,
  ];

  it('hexDigest 与 Node SHA-1 一致且多次调用不破坏内部状态', () => {
    for (const size of sizes) {
      const data = pseudoRandomBytes(size, 1000 + size);
      const expected = nodeSha1Hex(data);
      const sha = new IncrementalSha1();
      sha.update(data);
      expect(sha.hexDigest(), `one-shot size=${size}`).toBe(expected);
      expect(sha.hexDigest(), `repeat digest size=${size}`).toBe(expected);

      const sha2 = new IncrementalSha1();
      const mid = Math.floor(size / 2);
      sha2.update(data.subarray(0, mid));
      expect(sha2.hexDigest()).toBe(nodeSha1Hex(data.subarray(0, mid)));
      sha2.update(data.subarray(mid));
      expect(sha2.hexDigest(), `continue after hexDigest size=${size}`).toBe(expected);
    }
  });

  it('1、7、63、64 字节及随机步长分段 update 结果一致', () => {
    for (const size of sizes) {
      const data = pseudoRandomBytes(size, 2000 + size);
      const expected = nodeSha1Hex(data);
      for (const step of [1, 7, 63, 64]) {
        const sha = new IncrementalSha1();
        for (let pos = 0; pos < size; pos += step) {
          sha.update(data.subarray(pos, Math.min(pos + step, size)));
        }
        expect(sha.update(new Uint8Array(0))).toBe(sha);
        expect(sha.hexDigest(), `step=${step} size=${size}`).toBe(expected);
      }

      const rand = makePrng(3000 + size);
      const sha = new IncrementalSha1();
      let pos = 0;
      while (pos < size) {
        const len = 1 + Math.floor(rand() * 4096);
        sha.update(data.subarray(pos, Math.min(pos + len, size)));
        pos += len;
      }
      expect(sha.hexDigest(), `random step size=${size}`).toBe(expected);
    }
  });

  it('stateHex 在非 64 字节倍数抛错，在 64 字节倍数返回 40 位小写 hex', () => {
    for (const size of [1, 55, 56, 63, 65, 127, 129, 524287, 524289]) {
      const sha = new IncrementalSha1();
      sha.update(pseudoRandomBytes(size, size + 7));
      expect(() => sha.stateHex(), `unaligned size=${size}`).toThrow();
    }

    for (const size of [0, 64, 128, 524288]) {
      const sha = new IncrementalSha1();
      sha.update(pseudoRandomBytes(size, size + 11));
      expect(sha.stateHex()).toMatch(/^[0-9a-f]{40}$/);
    }

    expect(new IncrementalSha1().stateHex()).toBe('0123456789abcdeffedcba9876543210f0e1d2c3');
  });
});

describe('IncrementalMd5', () => {
  it('符合 RFC 1321 标准测试向量', () => {
    const vectors: Array<[string, string]> = [
      ['', 'd41d8cd98f00b204e9800998ecf8427e'],
      ['a', '0cc175b9c0f1b6a831c399e269772661'],
      ['abc', '900150983cd24fb0d6963f7d28e17f72'],
      ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
      ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
      [
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
        'd174ab98d277d9f5a5611c2c9f419d9f',
      ],
      [
        '12345678901234567890123456789012345678901234567890123456789012345678901234567890',
        '57edf4a22be3c955ac49da2e2107b67a',
      ],
    ];
    for (const [text, expected] of vectors) {
      const bytes = utf8Encode(text);
      expect(new IncrementalMd5().update(bytes).hexDigest(), `vector ${text}`).toBe(expected);
      const split = new IncrementalMd5();
      for (const byte of bytes) {
        split.update(new Uint8Array([byte]));
      }
      expect(split.hexDigest(), `byte-by-byte vector ${text}`).toBe(expected);
    }
  });

  it('多尺寸伪随机输入与 Node MD5 一致且支持分块更新', () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 70000]) {
      const data = pseudoRandomBytes(size, 4000 + size);
      const expected = nodeMd5Hex(data);
      expect(new IncrementalMd5().update(data).hexDigest(), `one-shot size=${size}`).toBe(expected);

      const md5 = new IncrementalMd5();
      let pos = 0;
      const steps = [1, 13, 63, 64, 65, 127];
      let stepIdx = 0;
      while (pos < size) {
        const step = steps[stepIdx % steps.length];
        stepIdx++;
        md5.update(data.subarray(pos, Math.min(pos + step, size)));
        pos += step;
      }
      expect(md5.hexDigest(), `incremental size=${size}`).toBe(expected);
      expect(md5.hexDigest()).toBe(expected);
      md5.update(new Uint8Array(0));
      expect(md5.hexDigest()).toBe(expected);
    }
  });
});

describe('Base64 与 UTF-8 编码', () => {
  it('utf8Encode 与 TextEncoder / Buffer 一致', () => {
    for (const text of ['', 'hello', '中文文件名.json', '书签🚀\n"\\']) {
      expect(utf8Encode(text)).toEqual(new TextEncoder().encode(text));
      expect(Buffer.from(utf8Encode(text)).equals(Buffer.from(text, 'utf8'))).toBe(true);
    }
  });

  it('bytesToBase64 / base64ToBytes 与 Buffer 一致并支持大块往返', () => {
    for (const size of [0, 1, 2, 3, 524288 + 13, 1024 * 1024]) {
      const data = pseudoRandomBytes(size, 5000 + size);
      const b64 = bytesToBase64(data);
      expect(b64, `base64 size=${size}`).toBe(Buffer.from(data).toString('base64'));
      const decoded = base64ToBytes(b64);
      expect(Buffer.from(decoded).equals(Buffer.from(data))).toBe(true);
      const decodedFromNode = base64ToBytes(Buffer.from(data).toString('base64'));
      expect(Buffer.from(decodedFromNode).equals(Buffer.from(data))).toBe(true);
    }
    expect(base64ToBytes('Y W\nJj\r\n')).toEqual(utf8Encode('abc'));
  });
});

describe('calcUploadParamsFromBytes', () => {
  const sizes = [0, 1, 127, 128, 129, 1023, 524287, 524288, 524289, 1048576 + 137];

  it('7 个字段满足微云预上传公式并与 Node SHA-1/MD5 一致', () => {
    for (const size of sizes) {
      const data = pseudoRandomBytes(size, 6000 + size);
      const filename = size === 128 ? '中文远端文件.json' : `remote_${size}.json`;
      const params = calcUploadParamsFromBytes(data, filename);

      const lastBlockSize = size % WEIYUN_BLOCK_SIZE || WEIYUN_BLOCK_SIZE;
      const checkBlockSize = lastBlockSize % 128 || 128;
      const beforeBlockSize = Math.max(0, size - lastBlockSize);

      expect(params.filename).toBe(filename);
      expect(params.file_size).toBe(size);
      expect(params.file_sha).toBe(nodeSha1Hex(data));
      expect(params.file_md5).toBe(nodeMd5Hex(data));
      expect(params.block_sha_list).toHaveLength(Math.floor(beforeBlockSize / WEIYUN_BLOCK_SIZE) + 1);
      expect(params.block_sha_list[params.block_sha_list.length - 1]).toBe(params.file_sha);

      const tailStart = size - Math.min(size, checkBlockSize);
      const expectedTail = data.subarray(tailStart);
      expect(base64ToBytes(params.check_data)).toEqual(expectedTail);
      expect(params.check_data).toBe(Buffer.from(expectedTail).toString('base64'));

      const checkOffset = beforeBlockSize + Math.max(0, lastBlockSize - checkBlockSize);
      const refSha = new IncrementalSha1();
      refSha.update(data.subarray(0, checkOffset));
      expect(params.check_sha).toBe(refSha.stateHex());
    }
  });

  it('0 字节文件与参考实现行为一致', () => {
    expect(calcUploadParamsFromBytes(new Uint8Array(0), 'empty.bin')).toEqual({
      filename: 'empty.bin',
      file_size: 0,
      file_sha: 'da39a3ee5e6b4b0d3255bfef95601890afd80709',
      file_md5: 'd41d8cd98f00b204e9800998ecf8427e',
      block_sha_list: ['da39a3ee5e6b4b0d3255bfef95601890afd80709'],
      check_sha: '0123456789abcdeffedcba9876543210f0e1d2c3',
      check_data: '',
    });
  });
});

const REFERENCE_PROTOCOL = 'C:\\WeiYunSync\\app\\backends\\weiyun\\protocol.py';
const pythonProbe = spawnSync('python', ['--version'], { encoding: 'utf8' });
const pythonAvailable = !pythonProbe.error && pythonProbe.status === 0;
const crossCheckIt = pythonAvailable && existsSync(REFERENCE_PROTOCOL) ? it : it.skip;

const PYTHON_CROSS_CHECK_SCRIPT = `
import importlib.util, json, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("weiyun_protocol_ref", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)

keys = ("filename", "file_size", "file_sha", "file_md5", "block_sha_list", "check_sha", "check_data")
params_out = []
for arg in sys.argv[3:]:
    p = Path(arg)
    native_res = mod.calc_upload_params(p)
    saved = mod.SHA1State
    mod.SHA1State = mod.PureSHA1State
    try:
        pure_res = mod.calc_upload_params(p)
    finally:
        mod.SHA1State = saved
    for k in keys:
        assert native_res[k] == pure_res[k], f"SHA1 backend mismatch on {k}"
    params_out.append({k: pure_res[k] for k in keys})

probe_bytes = Path(sys.argv[2]).read_bytes()
sha = mod.PureSHA1State()
states = []
steps = [1, 7, 63, 64, 13, 4096]
pos = 0
idx = 0
while pos < len(probe_bytes):
    step = steps[idx % len(steps)]
    idx += 1
    chunk = probe_bytes[pos:pos + step]
    sha.update(chunk)
    pos += len(chunk)
    if pos % 64 == 0:
        states.append([pos, sha.state_hex()])
print(json.dumps({"params": params_out, "states": states, "probe_sha": sha.hexdigest()}))
`;

interface PythonCrossCheckResult {
  params: WeiyunUploadHashParams[];
  states: Array<[number, string]>;
  probe_sha: string;
}

describe('与参考 Python protocol.py 对拍', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  crossCheckIt(
    'calc_upload_params 七字段深度相等，PureSHA1State 中间 state_hex 一致',
    () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'weiyun-ref-'));
      tempDirs.push(tmpDir);

      const sizes = [
        0, 1, 64, 127, 128, 129, 1023,
        524287, 524288, 524289, 524288 * 2, 1048576 + 137,
      ];
      const filePaths: string[] = [];
      const tsResults: WeiyunUploadHashParams[] = [];
      for (const size of sizes) {
        const filename = size === 1023 ? '中文文件名.json' : `sample_${size}.bin`;
        const filePath = join(tmpDir, filename);
        const data = pseudoRandomBytes(size, 7000 + size);
        writeFileSync(filePath, data);
        filePaths.push(filePath);
        tsResults.push(calcUploadParamsFromBytes(data, filename));
      }

      const probePath = join(tmpDir, 'state_probe.bin');
      const probeData = pseudoRandomBytes(2 * 524288 + 977, 987654);
      writeFileSync(probePath, probeData);

      const stdout = execFileSync(
        'python',
        ['-B', '-c', PYTHON_CROSS_CHECK_SCRIPT, REFERENCE_PROTOCOL, probePath, ...filePaths],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        },
      );
      const parsed = JSON.parse(stdout) as PythonCrossCheckResult;

      expect(parsed.params).toHaveLength(tsResults.length);
      for (let i = 0; i < tsResults.length; i++) {
        expect(tsResults[i], `file=${filePaths[i]}`).toEqual(parsed.params[i]);
      }

      const sha = new IncrementalSha1();
      const steps = [1, 7, 63, 64, 13, 4096];
      let pos = 0;
      let idx = 0;
      let stateIdx = 0;
      while (pos < probeData.length) {
        const step = steps[idx % steps.length];
        idx++;
        const chunk = probeData.subarray(pos, Math.min(pos + step, probeData.length));
        sha.update(chunk);
        pos += chunk.length;
        if (pos % 64 === 0) {
          expect(parsed.states[stateIdx][0]).toBe(pos);
          expect(sha.stateHex(), `stateHex at byte ${pos}`).toBe(parsed.states[stateIdx][1]);
          stateIdx++;
        }
      }
      expect(stateIdx).toBe(parsed.states.length);
      expect(sha.hexDigest()).toBe(parsed.probe_sha);
    },
    60000,
  );
});

export const WEIYUN_BLOCK_SIZE = 524288;

export interface WeiyunUploadHashParams {
  filename: string;
  file_size: number;
  file_sha: string;
  file_md5: string;
  block_sha_list: string[];
  check_sha: string;
  check_data: string;
}

const HEX_CHARS = '0123456789abcdef';

function hexOfByte(byte: number): string {
  return HEX_CHARS[(byte >>> 4) & 0x0f] + HEX_CHARS[byte & 0x0f];
}

function uint32ToLittleEndianHex(value: number): string {
  return (
    hexOfByte(value & 0xff) +
    hexOfByte((value >>> 8) & 0xff) +
    hexOfByte((value >>> 16) & 0xff) +
    hexOfByte((value >>> 24) & 0xff)
  );
}

function uint32ToBigEndianHex(value: number): string {
  return (
    hexOfByte((value >>> 24) & 0xff) +
    hexOfByte((value >>> 16) & 0xff) +
    hexOfByte((value >>> 8) & 0xff) +
    hexOfByte(value & 0xff)
  );
}

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

const SHA1_INITIAL = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
const SHA1_W = new Uint32Array(80);

function sha1Compress(h: Uint32Array, block: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const j = offset + i * 4;
    SHA1_W[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
  }
  for (let i = 16; i < 80; i++) {
    SHA1_W[i] = rotl32(SHA1_W[i - 3] ^ SHA1_W[i - 8] ^ SHA1_W[i - 14] ^ SHA1_W[i - 16], 1);
  }

  let a = h[0];
  let b = h[1];
  let c = h[2];
  let d = h[3];
  let e = h[4];

  for (let i = 0; i < 80; i++) {
    let f: number;
    let k: number;
    if (i < 20) {
      f = (b & c) | (~b & d);
      k = 0x5a827999;
    } else if (i < 40) {
      f = b ^ c ^ d;
      k = 0x6ed9eba1;
    } else if (i < 60) {
      f = (b & c) | (b & d) | (c & d);
      k = 0x8f1bbcdc;
    } else {
      f = b ^ c ^ d;
      k = 0xca62c1d6;
    }
    const temp = (rotl32(a, 5) + f + e + k + SHA1_W[i]) >>> 0;
    e = d;
    d = c;
    c = rotl32(b, 30);
    b = a;
    a = temp;
  }

  h[0] = (h[0] + a) >>> 0;
  h[1] = (h[1] + b) >>> 0;
  h[2] = (h[2] + c) >>> 0;
  h[3] = (h[3] + d) >>> 0;
  h[4] = (h[4] + e) >>> 0;
}

function buildPaddingTail(
  remaining: Uint8Array,
  totalBytes: number,
  littleEndianLength: boolean,
): Uint8Array {
  const tail = new Uint8Array(Math.ceil((remaining.length + 1 + 8) / 64) * 64);
  tail.set(remaining, 0);
  tail[remaining.length] = 0x80;
  const bitLengthHigh = Math.floor(totalBytes / 0x20000000);
  const bitLengthLow = (totalBytes * 8) >>> 0;
  const end = tail.length;
  if (littleEndianLength) {
    tail[end - 8] = bitLengthLow & 0xff;
    tail[end - 7] = (bitLengthLow >>> 8) & 0xff;
    tail[end - 6] = (bitLengthLow >>> 16) & 0xff;
    tail[end - 5] = (bitLengthLow >>> 24) & 0xff;
    tail[end - 4] = bitLengthHigh & 0xff;
    tail[end - 3] = (bitLengthHigh >>> 8) & 0xff;
    tail[end - 2] = (bitLengthHigh >>> 16) & 0xff;
    tail[end - 1] = (bitLengthHigh >>> 24) & 0xff;
  } else {
    tail[end - 8] = (bitLengthHigh >>> 24) & 0xff;
    tail[end - 7] = (bitLengthHigh >>> 16) & 0xff;
    tail[end - 6] = (bitLengthHigh >>> 8) & 0xff;
    tail[end - 5] = bitLengthHigh & 0xff;
    tail[end - 4] = (bitLengthLow >>> 24) & 0xff;
    tail[end - 3] = (bitLengthLow >>> 16) & 0xff;
    tail[end - 2] = (bitLengthLow >>> 8) & 0xff;
    tail[end - 1] = bitLengthLow & 0xff;
  }
  return tail;
}

export class IncrementalSha1 {
  private readonly h = new Uint32Array(SHA1_INITIAL);
  private readonly block = new Uint8Array(64);
  private blockLength = 0;
  private totalBytes = 0;

  update(data: Uint8Array): this {
    const len = data.length;
    if (len === 0) {
      return this;
    }
    this.totalBytes += len;
    let pos = 0;

    if (this.blockLength > 0) {
      const need = 64 - this.blockLength;
      const take = Math.min(need, len);
      for (let k = 0; k < take; k++) {
        this.block[this.blockLength + k] = data[k];
      }
      this.blockLength += take;
      pos = take;
      if (this.blockLength < 64) {
        return this;
      }
      sha1Compress(this.h, this.block, 0);
      this.blockLength = 0;
    }

    while (pos + 64 <= len) {
      sha1Compress(this.h, data, pos);
      pos += 64;
    }

    if (pos < len) {
      const rest = len - pos;
      this.block.set(data.subarray(pos), 0);
      this.blockLength = rest;
    }
    return this;
  }

  stateHex(): string {
    if (this.blockLength !== 0) {
      throw new Error('SHA-1 中间状态必须位于 64 字节边界');
    }
    return (
      uint32ToLittleEndianHex(this.h[0]) +
      uint32ToLittleEndianHex(this.h[1]) +
      uint32ToLittleEndianHex(this.h[2]) +
      uint32ToLittleEndianHex(this.h[3]) +
      uint32ToLittleEndianHex(this.h[4])
    );
  }

  hexDigest(): string {
    const tempH = new Uint32Array(this.h);
    const tail = buildPaddingTail(this.block.subarray(0, this.blockLength), this.totalBytes, false);
    for (let pos = 0; pos < tail.length; pos += 64) {
      sha1Compress(tempH, tail, pos);
    }
    return (
      uint32ToBigEndianHex(tempH[0]) +
      uint32ToBigEndianHex(tempH[1]) +
      uint32ToBigEndianHex(tempH[2]) +
      uint32ToBigEndianHex(tempH[3]) +
      uint32ToBigEndianHex(tempH[4])
    );
  }
}

const MD5_INITIAL = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
const MD5_M = new Uint32Array(16);

function md5Compress(h: Uint32Array, block: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const j = offset + i * 4;
    MD5_M[i] = (block[j] | (block[j + 1] << 8) | (block[j + 2] << 16) | (block[j + 3] << 24)) >>> 0;
  }

  let a = h[0] | 0;
  let b = h[1] | 0;
  let c = h[2] | 0;
  let d = h[3] | 0;

  for (let i = 0; i < 64; i++) {
    let f: number;
    let g: number;
    if (i < 16) {
      f = (b & c) | (~b & d);
      g = i;
    } else if (i < 32) {
      f = (d & b) | (~d & c);
      g = (5 * i + 1) % 16;
    } else if (i < 48) {
      f = b ^ c ^ d;
      g = (3 * i + 5) % 16;
    } else {
      f = c ^ (b | ~d);
      g = (7 * i) % 16;
    }
    const sum = (a + f + MD5_K[i] + MD5_M[g]) | 0;
    const rotated = ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]))) >>> 0;
    a = d;
    d = c;
    c = b;
    b = (b + rotated) | 0;
  }

  h[0] = (h[0] + a) >>> 0;
  h[1] = (h[1] + b) >>> 0;
  h[2] = (h[2] + c) >>> 0;
  h[3] = (h[3] + d) >>> 0;
}

export class IncrementalMd5 {
  private readonly h = new Uint32Array(MD5_INITIAL);
  private readonly block = new Uint8Array(64);
  private blockLength = 0;
  private totalBytes = 0;

  update(data: Uint8Array): this {
    const len = data.length;
    if (len === 0) {
      return this;
    }
    this.totalBytes += len;
    let pos = 0;

    if (this.blockLength > 0) {
      const need = 64 - this.blockLength;
      const take = Math.min(need, len);
      for (let k = 0; k < take; k++) {
        this.block[this.blockLength + k] = data[k];
      }
      this.blockLength += take;
      pos = take;
      if (this.blockLength < 64) {
        return this;
      }
      md5Compress(this.h, this.block, 0);
      this.blockLength = 0;
    }

    while (pos + 64 <= len) {
      md5Compress(this.h, data, pos);
      pos += 64;
    }

    if (pos < len) {
      const rest = len - pos;
      this.block.set(data.subarray(pos), 0);
      this.blockLength = rest;
    }
    return this;
  }

  hexDigest(): string {
    const tempH = new Uint32Array(this.h);
    const tail = buildPaddingTail(this.block.subarray(0, this.blockLength), this.totalBytes, true);
    for (let pos = 0; pos < tail.length; pos += 64) {
      md5Compress(tempH, tail, pos);
    }
    return (
      uint32ToLittleEndianHex(tempH[0]) +
      uint32ToLittleEndianHex(tempH[1]) +
      uint32ToLittleEndianHex(tempH[2]) +
      uint32ToLittleEndianHex(tempH[3])
    );
  }
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_ENCODE = new Uint8Array(64);
const BASE64_DECODE = new Int16Array(256).fill(-1);

for (let i = 0; i < 64; i++) {
  const code = BASE64_ALPHABET.charCodeAt(i);
  BASE64_ENCODE[i] = code;
  BASE64_DECODE[code] = i;
}

const BASE64_PAD = 61;

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  const out = new Uint8Array(Math.ceil(len / 3) * 4);
  let o = 0;
  let i = 0;

  for (; i + 2 < len; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[o] = BASE64_ENCODE[v >>> 18];
    out[o + 1] = BASE64_ENCODE[(v >>> 12) & 63];
    out[o + 2] = BASE64_ENCODE[(v >>> 6) & 63];
    out[o + 3] = BASE64_ENCODE[v & 63];
    o += 4;
  }

  const rem = len - i;
  if (rem === 1) {
    const v = bytes[i] << 16;
    out[o] = BASE64_ENCODE[v >>> 18];
    out[o + 1] = BASE64_ENCODE[(v >>> 12) & 63];
    out[o + 2] = BASE64_PAD;
    out[o + 3] = BASE64_PAD;
  } else if (rem === 2) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out[o] = BASE64_ENCODE[v >>> 18];
    out[o + 1] = BASE64_ENCODE[(v >>> 12) & 63];
    out[o + 2] = BASE64_ENCODE[(v >>> 6) & 63];
    out[o + 3] = BASE64_PAD;
  }

  const parts: string[] = [];
  const batchSize = 8192;
  for (let p = 0; p < out.length; p += batchSize) {
    const slice = out.subarray(p, Math.min(p + batchSize, out.length));
    let chunk = '';
    for (let k = 0; k < slice.length; k++) {
      chunk += String.fromCharCode(slice[k]);
    }
    parts.push(chunk);
  }
  return parts.join('');
}

function isBase64Whitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 13 || code === 32;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = new Uint8Array(b64.length);
  let n = 0;
  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i);
    if (code > 127 || !isBase64Whitespace(code)) {
      clean[n++] = code;
    }
  }

  if (n % 4 !== 0) {
    throw new Error('Invalid base64 length');
  }
  if (n === 0) {
    return new Uint8Array(0);
  }

  let padding = 0;
  if (clean[n - 1] === BASE64_PAD) padding++;
  if (clean[n - 2] === BASE64_PAD) padding++;

  const out = new Uint8Array((n / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < n; i += 4) {
    const c0 = clean[i] < 128 ? BASE64_DECODE[clean[i]] : -1;
    const c1 = clean[i + 1] < 128 ? BASE64_DECODE[clean[i + 1]] : -1;
    const c2 = clean[i + 2] === BASE64_PAD ? 0 : clean[i + 2] < 128 ? BASE64_DECODE[clean[i + 2]] : -1;
    const c3 = clean[i + 3] === BASE64_PAD ? 0 : clean[i + 3] < 128 ? BASE64_DECODE[clean[i + 3]] : -1;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error('Invalid base64 character');
    }
    const v = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (o < out.length) out[o++] = (v >>> 16) & 0xff;
    if (o < out.length) out[o++] = (v >>> 8) & 0xff;
    if (o < out.length) out[o++] = v & 0xff;
  }
  return out;
}

export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function calcUploadParamsFromBytes(data: Uint8Array, filename: string): WeiyunUploadHashParams {
  const fileSize = data.length;
  const lastBlockSize = (fileSize % WEIYUN_BLOCK_SIZE) || WEIYUN_BLOCK_SIZE;
  const checkBlockSize = (lastBlockSize % 128) || 128;
  const beforeBlockSize = fileSize - lastBlockSize;
  const beforeBytes = Math.max(0, beforeBlockSize);

  const sha1 = new IncrementalSha1();
  const md5 = new IncrementalMd5();
  const blockShaList: string[] = [];

  for (let offset = 0; offset < beforeBlockSize; offset += WEIYUN_BLOCK_SIZE) {
    const block = data.subarray(offset, offset + WEIYUN_BLOCK_SIZE);
    sha1.update(block);
    md5.update(block);
    blockShaList.push(sha1.stateHex());
  }

  const betweenSize = Math.max(0, lastBlockSize - checkBlockSize);
  const betweenData = data.subarray(beforeBytes, beforeBytes + betweenSize);
  sha1.update(betweenData);
  md5.update(betweenData);
  const checkSha = sha1.stateHex();

  const checkDataStart = beforeBytes + betweenSize;
  const checkDataBytes = data.subarray(checkDataStart, checkDataStart + checkBlockSize);
  sha1.update(checkDataBytes);
  md5.update(checkDataBytes);

  const fileSha = sha1.hexDigest();
  blockShaList.push(fileSha);

  return {
    filename,
    file_size: fileSize,
    file_sha: fileSha,
    file_md5: md5.hexDigest(),
    block_sha_list: blockShaList,
    check_sha: checkSha,
    check_data: bytesToBase64(checkDataBytes),
  };
}

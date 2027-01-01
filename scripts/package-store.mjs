import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as H from '../e2e/helpers.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_DIR = path.join(ROOT, 'extension', 'dist');
const RELEASE_DIR = path.join(ROOT, 'release');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    (Math.floor(date.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function isForbiddenDistFile(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.map')) return true;
  if (name === '.DS_Store' || name === 'Thumbs.db') return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  if (name === '.env' || name.startsWith('.env.')) return true;
  return false;
}

function collectDistFiles(dir, baseDir = dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new Error('安全护栏：dist 中不允许包含符号链接: ' + abs);
    }
    if (lst.isDirectory()) {
      collectDistFiles(abs, baseDir, out);
    } else if (lst.isFile()) {
      if (isForbiddenDistFile(entry.name)) {
        throw new Error('安全护栏：dist 中发现疑似敏感或不应打包的文件，已中止: ' + abs);
      }
      const rel = path.relative(baseDir, abs).split(path.sep).join('/');
      out.push(rel);
    } else {
      throw new Error('安全护栏：dist 中存在非常规文件: ' + abs);
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function buildStoreZip(entries) {
  const { dosTime, dosDate } = dosDateTime();
  const flags = 0x0800;
  const method = 8;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = entry.data;
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw);
    const compSize = compressed.length;
    const uncompSize = raw.length;
    if (compSize > 0xffffffff || uncompSize > 0xffffffff || offset > 0xffffffff) {
      throw new Error('文件过大，超出非 zip64 范围: ' + entry.name);
    }

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compSize, 18);
    lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compSize, 20);
    ch.writeUInt32LE(uncompSize, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);

    localParts.push(lh, nameBuf, compressed);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  if (entries.length > 0xffff || offset > 0xffffffff || centralBuf.length > 0xffffffff) {
    throw new Error('条目数或目录大小超出非 zip64 范围');
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function unzipStoreBuffer(zipBuf, destDir) {
  let eocdPos = -1;
  const minPos = Math.max(0, zipBuf.length - 22 - 65535);
  for (let p = zipBuf.length - 22; p >= minPos; p--) {
    if (zipBuf.readUInt32LE(p) === 0x06054b50) {
      eocdPos = p;
      break;
    }
  }
  if (eocdPos < 0) throw new Error('自验证解压失败：未找到 EOCD');

  const diskNum = zipBuf.readUInt16LE(eocdPos + 4);
  const cdDisk = zipBuf.readUInt16LE(eocdPos + 6);
  const entriesOnDisk = zipBuf.readUInt16LE(eocdPos + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuf.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);
  if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('自验证解压失败：不支持的跨卷 ZIP');
  }
  if (cdOffset + cdSize !== eocdPos) {
    throw new Error('自验证解压失败：中央目录边界不一致');
  }

  const written = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('自验证解压失败：中央目录项签名错误 at ' + pos);
    }
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const crc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const nameBuf = zipBuf.subarray(pos + 46, pos + 46 + nameLen);
    const rel = nameBuf.toString('utf8');
    if ((flags & 0x0800) === 0) throw new Error('自验证解压失败：文件名缺少 UTF-8 标志位: ' + rel);
    if (method !== 8) throw new Error('自验证解压失败：非 deflate 方法: ' + rel);
    const segments = rel.split('/');
    if (rel.startsWith('/') || rel.includes('\\') || segments.some((s) => !s || s === '..')) {
      throw new Error('自验证解压失败：非法相对路径: ' + rel);
    }

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('自验证解压失败：本地文件头签名错误: ' + rel);
    }
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const lName = zipBuf.subarray(localOffset + 30, localOffset + 30 + lNameLen).toString('utf8');
    if (lName !== rel) throw new Error('自验证解压失败：本地头与中央目录文件名不一致: ' + rel);

    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = zlib.inflateRawSync(zipBuf.subarray(dataStart, dataStart + compSize));
    if (raw.length !== uncompSize || (crc32(raw) >>> 0) !== (crc >>> 0)) {
      throw new Error('自验证解压失败：CRC32 或长度校验不通过: ' + rel);
    }

    const destPath = path.join(destDir, ...segments);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, raw);
    written.push(rel);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (pos !== cdOffset + cdSize) throw new Error('自验证解压失败：中央目录消费位置不匹配');
  return written.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listAllFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) listAllFiles(abs, base, out);
    else if (entry.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateManifest(manifest, relFiles) {
  H.assert(manifest && typeof manifest === 'object', 'manifest.json 不是有效对象');
  H.assert(manifest.manifest_version === 3, 'manifest_version 必须为 3: ' + manifest.manifest_version);
  H.assert(
    typeof manifest.name === 'string' && manifest.name.length > 0 && manifest.name.length <= 45,
    `manifest.name 长度必须为 1–45，当前: ${typeof manifest.name === 'string' ? manifest.name.length : typeof manifest.name}`,
  );
  H.assert(
    typeof manifest.description === 'string' &&
      manifest.description.length > 0 &&
      manifest.description.length <= 132,
    `manifest.description 长度必须为 1–132，当前: ${typeof manifest.description === 'string' ? manifest.description.length : typeof manifest.description}`,
  );
  H.assert(
    typeof manifest.version === 'string' && /^\d+(\.\d+){0,3}$/.test(manifest.version),
    'manifest.version 格式不合法: ' + manifest.version,
  );
  for (const seg of manifest.version.split('.')) {
    const n = Number(seg);
    H.assert(Number.isInteger(n) && n >= 0 && n <= 65535, 'manifest.version 段超出 0–65535: ' + seg);
  }
  const fileSet = new Set(relFiles);
  const icons = manifest.icons;
  const iconPaths = icons
    ? Array.isArray(icons)
      ? icons
      : typeof icons === 'object'
        ? Object.values(icons)
        : []
    : [];
  for (const icon of iconPaths) {
    const norm = String(icon).replace(/\\/g, '/').replace(/^\.\//, '');
    H.assert(fileSet.has(norm), 'icons 声明的图标文件不在打包列表中: ' + icon);
  }
}

function assertOnlyKeyRemoved(orig, store) {
  H.assert(!('key' in store), '商店 manifest 仍包含 key 字段');
  const origKeys = Object.keys(orig).filter((k) => k !== 'key');
  H.assert(
    JSON.stringify(Object.keys(store)) === JSON.stringify(origKeys),
    '商店 manifest 字段集合与原 manifest（去掉 key 后）不一致',
  );
  for (const k of origKeys) {
    H.assert(
      JSON.stringify(store[k]) === JSON.stringify(orig[k]),
      '商店 manifest 字段被意外修改（只允许删除 key）: ' + k,
    );
  }
}

async function verifyInRealChrome(extractedDir, expectedVersion, runRoot) {
  const prof = await H.launchChromeProfile({
    name: 'store-verify',
    userDataDir: path.join(runRoot, 'chrome-profile'),
  });
  try {
    const browser = prof.context.browser();
    const session = await browser.newBrowserCDPSession();
    let storeId = '';
    let product = '';
    try {
      const ver = await session.send('Browser.getVersion');
      product = ver && ver.product ? ver.product : '';
      const loaded = await session.send('Extensions.loadUnpacked', { path: path.resolve(extractedDir) });
      H.assert(loaded && typeof loaded.id === 'string' && loaded.id.length > 0, 'Extensions.loadUnpacked 未返回有效 ID: ' + JSON.stringify(loaded));
      storeId = loaded.id;
    } finally {
      await session.detach().catch(() => {});
    }
    H.assert(storeId !== H.getExtensionId(), '去掉 key 后商店包扩展 ID 应不同于开发固定 ID（预期行为）: ' + storeId);

    const popupPage = await H.openExtPage(prof.context, storeId, 'popup.html');
    const popupRuntimeId = await popupPage.evaluate(() => chrome.runtime.id);
    H.assert(popupRuntimeId === storeId, 'popup.html chrome.runtime.id 不正确: ' + popupRuntimeId);

    const optionsPage = await H.openExtPage(prof.context, storeId, 'options.html');
    const optInfo = await optionsPage.evaluate(() => ({
      runtimeId: chrome.runtime.id,
      manifest: chrome.runtime.getManifest(),
    }));
    H.assert(optInfo.runtimeId === storeId, 'options.html chrome.runtime.id 不正确: ' + optInfo.runtimeId);
    H.assert(optInfo.manifest.version === expectedVersion, '运行时 manifest.version 不正确: ' + optInfo.manifest.version);
    H.assert(optInfo.manifest.key === undefined, '运行时 getManifest().key 应不存在');

    const st = await H.sendBg(optionsPage, { type: 'state.get' });
    H.assert(st && typeof st === 'object' && st.settings && typeof st.settings === 'object', 'state.get 返回结果未包含 settings: ' + JSON.stringify(st).slice(0, 300));

    console.log(`[pack:store] Chrome 实测加载通过：product=${product}，商店包 ID=${storeId}（不同于开发 ID ${H.getExtensionId()} 属预期）`);
    console.log(`[pack:store] popup.html / options.html chrome.runtime.id 校验通过；state.get 返回 settings 正常（backendType=${st.settings.backendType}）`);
    return { storeId, product };
  } finally {
    await prof.close();
  }
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'manifest.json'))) {
    throw new Error('未找到 ' + DIST_DIR + '，请先运行 npm run build');
  }

  const relFiles = collectDistFiles(DIST_DIR);
  H.assert(relFiles.length > 0, 'extension/dist 为空');

  const origManifestRaw = fs.readFileSync(path.join(DIST_DIR, 'manifest.json'), 'utf8');
  const origManifest = JSON.parse(origManifestRaw);
  const manifest = { ...origManifest };
  delete manifest.key;

  validateManifest(manifest, relFiles);
  console.log(`[pack:store] manifest 校验通过：name="${manifest.name}"（长度 ${manifest.name.length}/45），description 长度 ${manifest.description.length}/132，version=${manifest.version}，图标 ${manifest.icons ? Object.keys(manifest.icons).length : 0} 个均在打包列表中`);

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  const zipEntries = relFiles.map((rel) => ({
    name: rel,
    data: rel === 'manifest.json' ? manifestBuf : fs.readFileSync(path.join(DIST_DIR, rel)),
  }));

  const zipBuf = buildStoreZip(zipEntries);
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const zipName = `chrome-bookmark-sync-store-v${manifest.version}.zip`;
  const zipPath = path.join(RELEASE_DIR, zipName);
  fs.writeFileSync(zipPath, zipBuf);

  const zipSha = sha256(zipBuf);
  const sizeBytes = zipBuf.length;
  const sizeKb = (sizeBytes / 1024).toFixed(2);
  console.log(`[pack:store] 已生成 ZIP：${zipPath}`);
  console.log(`[pack:store] 文件数=${zipEntries.length}，大小=${sizeBytes} 字节（${sizeKb} KB），SHA-256=${zipSha}`);

  const verifyRoot = H.makeRunRoot('store-verify');
  const extractedDir = path.join(verifyRoot, 'extracted');
  fs.mkdirSync(extractedDir, { recursive: true });
  let chromeResult = null;
  try {
    const extractedFiles = unzipStoreBuffer(fs.readFileSync(zipPath), extractedDir);
    H.assert(extractedFiles.length === zipEntries.length, `解压文件数 (${extractedFiles.length}) 与打包文件数 (${zipEntries.length}) 不一致`);
    const diskFiles = listAllFiles(extractedDir);
    H.assert(JSON.stringify(diskFiles) === JSON.stringify(relFiles), '解压目录文件列表与 dist 文件列表不一致');

    for (const rel of relFiles) {
      const extractedBuf = fs.readFileSync(path.join(extractedDir, rel));
      if (rel === 'manifest.json') {
        H.assert(sha256(extractedBuf) === sha256(manifestBuf), '解压后的 manifest.json 与预期序列化结果不一致');
        const parsed = JSON.parse(extractedBuf.toString('utf8'));
        assertOnlyKeyRemoved(origManifest, parsed);
        H.assert(parsed.version === manifest.version, '解压后的 manifest.version 不正确');
      } else {
        const distBuf = fs.readFileSync(path.join(DIST_DIR, rel));
        H.assert(sha256(extractedBuf) === sha256(distBuf), '解压文件与 dist 字节（SHA-256）不一致: ' + rel);
      }
    }

    const extractedRootManifest = path.join(extractedDir, 'manifest.json');
    H.assert(fs.existsSync(extractedRootManifest) && fs.statSync(extractedRootManifest).isFile(), '解压目录根部缺少 manifest.json');
    console.log(`[pack:store] 解压逐文件 SHA-256 自验证通过（共 ${diskFiles.length} 个文件）：manifest.json 在根部、无 key、version=${manifest.version}，其余文件与 dist 字节完全一致`);

    chromeResult = await verifyInRealChrome(extractedDir, manifest.version, verifyRoot);
  } finally {
    await H.removeDirWithRetry(verifyRoot);
    try {
      fs.rmdirSync(H.TMP_E2E_ROOT);
    } catch {
      // .tmp-e2e 非空或不存在时忽略
    }
  }

  if (fs.existsSync(verifyRoot)) {
    throw new Error('验证临时目录未清理干净: ' + verifyRoot);
  }
  console.log(`[pack:store] 自验证临时目录已清理（${path.basename(verifyRoot)} 已删除）。全部验证通过。`);
  return { zipPath, sizeBytes, sizeKb, zipSha, fileCount: zipEntries.length, ...chromeResult };
}

main().catch((err) => {
  console.error('[pack:store] 失败：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

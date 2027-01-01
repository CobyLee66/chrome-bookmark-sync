import fs from 'node:fs';
import path from 'node:path';
import { WeiyunClient, isCredentialOrQuotaError } from '../extension/src/weiyun/weiyunClient';
import type { DirInfo, WeiyunListResult } from '../extension/src/weiyun/weiyunClient';

const FORMAT_COPY_RE = /^format\(\d+\)\.json$/;
const REPO_SUBDIRS = ['commits', 'snapshots', 'refs', '_archive'] as const;
const BATCH_SIZE = 100;

interface CliOptions {
  help: boolean;
  apply: boolean;
  tokenStdin: boolean;
  tokenFile: string;
  removeTokenFile: boolean;
  cloudDir: string;
  endpoint?: string;
  error?: string;
}

interface TargetFile {
  file_id: string;
  pdir_key: string;
}

interface ScanResult {
  exists: boolean;
  isRepoDir: boolean;
  repoRoot: DirInfo | null;
  formatFiles: TargetFile[];
  bySubdir: Record<string, TargetFile[]>;
  skippedRootFiles: number;
  totalTargets: TargetFile[];
}

function printHelp(): void {
  const text = [
    '清空腾讯微云上的书签同步仓库（直连官方 WeiyunClient，不经过扩展后台或桥接器）',
    '',
    '安全性设计：',
    '  - 默认是预览（dry-run），不加 --apply 绝不发任何删除请求。',
    '  - 只删除仓库目录根部的 format.json / format(N).json，以及 commits、snapshots、refs、_archive 子目录里的文件。',
    '  - 目录根部的其它个人文件、其它无关子目录一律不碰；不会删除目录本身或微云根目录。',
    '  - 所有删除均传 delete_completely=false（移入微云回收站），需要找回可在微云网页回收站恢复。',
    '  - 不在命令行参数里接收明文 Token（避免进入 shell 历史或进程列表）。',
    '',
    '用法：',
    '  npm run clear:weiyun -- --cloud-dir BookmarkSync --token-stdin',
    '  npm run clear:weiyun -- --cloud-dir BookmarkSync --token-stdin --apply',
    '',
    '参数说明：',
    '  --cloud-dir <path>     微云中的仓库云端目录，默认 BookmarkSync（与扩展默认一致；自定义过就填扩展里的目录）',
    '  --token-stdin          从标准输入读取 API Key（推荐配合 PowerShell SecureString 管道输入，不落盘）',
    '  --token-file <path>    从本地文件读取 API Key（文件内容首尾空白会被去掉）',
    '  --remove-token-file    本次运行结束后自动删除 --token-file 指定的文件（成功或失败都会尝试删）',
    '                         也可改用环境变量 WEIYUN_MCP_TOKEN 提供 API Key',
    '  --apply                实际执行移入回收站；不加此参数只列出将要清理的文件数量',
    '  --endpoint <url>       可选：自定义微云 MCP 端点（默认官方地址；仅允许 HTTPS 或 127.0.0.1 回环，供本地测试）',
    '  --help, -h             打印帮助并以退出码 0 结束',
    '',
    '退出码：0 成功（含目录不存在/已是干净状态）；1 执行失败或目标目录不像本扩展仓库而拒绝清理；2 参数或 Token 错误。',
  ].join('\n');
  console.log(text);
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    apply: false,
    tokenStdin: false,
    tokenFile: '',
    removeTokenFile: false,
    cloudDir: 'BookmarkSync',
  };
  const readValue = (
    index: number,
    inlineValue: string | undefined,
    flagName: string,
  ): { value: string; nextIndex: number } | { error: string } => {
    if (inlineValue !== undefined) {
      if (inlineValue === '') return { error: flagName + ' 的参数值不能为空' };
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      return { error: flagName + ' 缺少参数值' };
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = raw.startsWith('--') && eq > 0 ? raw.slice(0, eq) : raw;
    const inlineVal = raw.startsWith('--') && eq > 0 ? raw.slice(eq + 1) : undefined;

    if (flag === '--help' || flag === '-h') {
      opts.help = true;
      continue;
    }
    if (flag === '--token-stdin') {
      opts.tokenStdin = true;
      continue;
    }
    if (flag === '--apply') {
      opts.apply = true;
      continue;
    }
    if (flag === '--remove-token-file') {
      opts.removeTokenFile = true;
      continue;
    }
    if (flag === '--cloud-dir' || flag === '--token-file' || flag === '--endpoint') {
      const parsed = readValue(i, inlineVal, flag);
      if ('error' in parsed) {
        opts.error = parsed.error;
        return opts;
      }
      i = parsed.nextIndex;
      if (flag === '--cloud-dir') opts.cloudDir = parsed.value;
      if (flag === '--token-file') opts.tokenFile = parsed.value;
      if (flag === '--endpoint') opts.endpoint = parsed.value.trim();
      continue;
    }
    if (flag === '--token') {
      opts.error = '出于安全考虑不支持 --token 明文参数，请改用 --token-stdin、--token-file 或环境变量 WEIYUN_MCP_TOKEN';
      return opts;
    }
    opts.error = '不支持的参数: ' + raw;
    return opts;
  }
  return opts;
}

function splitSafeCloudPath(cloudDir: string): string[] {
  const parts = String(cloudDir ?? '')
    .split(/[/\\]+/)
    .filter(Boolean);
  if (!parts.length) {
    throw new Error('云端目录不能为空，且绝不允许指向微云根目录（/）');
  }
  for (const seg of parts) {
    if (seg === '.' || seg === '..' || seg.includes('\0')) {
      throw new Error('云端目录包含非法目录段：' + JSON.stringify(seg));
    }
  }
  return parts;
}

function resolveToken(opts: CliOptions): { token: string; usedTokenFile: string } {
  let token = '';
  let usedTokenFile = '';
  if (opts.tokenFile.trim()) {
    const abs = path.resolve(opts.tokenFile.trim());
    token = fs.readFileSync(abs, 'utf8').trim();
    usedTokenFile = abs;
  } else if (opts.tokenStdin) {
    const raw = fs.readFileSync(0, 'utf8');
    token = (raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0) ?? '').trim();
  } else if (process.env.WEIYUN_MCP_TOKEN) {
    token = process.env.WEIYUN_MCP_TOKEN.trim();
  }
  return { token, usedTokenFile };
}

function dedupeTargets(list: TargetFile[]): TargetFile[] {
  const seen = new Set<string>();
  const out: TargetFile[] = [];
  for (const t of list) {
    if (!t.file_id || !t.pdir_key) continue;
    const k = t.file_id + '\u0000' + t.pdir_key;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

async function listAllFilesUnderDir(
  client: WeiyunClient,
  dir: DirInfo,
  out: TargetFile[],
): Promise<void> {
  const listing: WeiyunListResult = await client.listDir(dir);
  for (const f of listing.files) {
    if (f.fileId) out.push({ file_id: String(f.fileId), pdir_key: dir.key });
  }
  for (const d of listing.dirs) {
    if (!d.dirKey) continue;
    const sub: DirInfo = { key: d.dirKey, parentKey: dir.key, path: 'd' };
    await listAllFilesUnderDir(client, sub, out);
  }
}

async function findExistingCloudDir(
  client: WeiyunClient,
  parts: string[],
): Promise<DirInfo | null> {
  let parentKey = '';
  let curInfo: DirInfo | null = null;
  for (let i = 0; i < parts.length; i++) {
    const listing: WeiyunListResult =
      i === 0 ? await client.listDir(null) : await client.listDir(curInfo as DirInfo);
    parentKey = listing.pdirKey || parentKey;
    const matches = listing.dirs.filter((d) => d.dirName === parts[i] && d.dirKey);
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new Error(
        `云端路径第 ${i + 1} 级存在 ${matches.length} 个同名目录 “${parts[i]}”，无法确定清理哪一个，已中止（请改用微云网页确认后手动处理）`,
      );
    }
    curInfo = { key: matches[0].dirKey, parentKey, path: 'd' };
  }
  return curInfo;
}

async function scanRepoTargets(client: WeiyunClient, parts: string[]): Promise<ScanResult> {
  const emptyBySubdir: Record<string, TargetFile[]> = {};
  for (const s of REPO_SUBDIRS) emptyBySubdir[s] = [];

  const repoRoot = await findExistingCloudDir(client, parts);
  if (!repoRoot) {
    return {
      exists: false,
      isRepoDir: false,
      repoRoot: null,
      formatFiles: [],
      bySubdir: emptyBySubdir,
      skippedRootFiles: 0,
      totalTargets: [],
    };
  }

  const rootListing = await client.listDir(repoRoot);
  const formatFiles: TargetFile[] = [];
  let skippedRootFiles = 0;
  for (const f of rootListing.files) {
    if (!f.fileId) continue;
    if (f.filename === 'format.json' || FORMAT_COPY_RE.test(f.filename)) {
      formatFiles.push({ file_id: String(f.fileId), pdir_key: repoRoot.key });
    } else {
      skippedRootFiles += 1;
    }
  }

  const bySubdir: Record<string, TargetFile[]> = { ...emptyBySubdir };
  const matchedSubdirs = rootListing.dirs.filter(
    (d) => d.dirKey && (REPO_SUBDIRS as readonly string[]).includes(d.dirName),
  );
  const hasFormatJson = rootListing.files.some((f) => f.filename === 'format.json');
  const hasCoreSubdir = rootListing.dirs.some((d) =>
    ['commits', 'snapshots', 'refs'].includes(d.dirName),
  );
  const isRepoDir = hasFormatJson || hasCoreSubdir;
  if (!isRepoDir) {
    return {
      exists: true,
      isRepoDir: false,
      repoRoot,
      formatFiles: [],
      bySubdir: emptyBySubdir,
      skippedRootFiles: rootListing.files.length,
      totalTargets: [],
    };
  }

  for (const d of matchedSubdirs) {
    const list = bySubdir[d.dirName];
    await listAllFilesUnderDir(client, { key: d.dirKey, parentKey: repoRoot.key, path: 'd' }, list);
  }

  const cleanBySubdir: Record<string, TargetFile[]> = {};
  for (const k of Object.keys(bySubdir)) cleanBySubdir[k] = dedupeTargets(bySubdir[k]);
  const cleanFormat = dedupeTargets(formatFiles);
  const totalTargets = dedupeTargets([
    ...cleanFormat,
    ...Object.values(cleanBySubdir).flat(),
  ]);

  return {
    exists: true,
    isRepoDir: true,
    repoRoot,
    formatFiles: cleanFormat,
    bySubdir: cleanBySubdir,
    skippedRootFiles,
    totalTargets,
  };
}

function printScanSummary(scan: ScanResult): void {
  console.log(
    `  format.json 及重名副本：${scan.formatFiles.length} 个文件`,
  );
  for (const s of REPO_SUBDIRS) {
    console.log(`  ${s}/ 内文件：${scan.bySubdir[s].length} 个`);
  }
  console.log(`  合计将清理的仓库文件：${scan.totalTargets.length} 个`);
  if (scan.skippedRootFiles > 0) {
    console.log(`  仓库根目录中非 format 的其它文件 ${scan.skippedRootFiles} 个将被保留，不会被删除。`);
  }
}

async function run(): Promise<number> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.error) {
    console.error('参数错误：' + opts.error);
    return 2;
  }

  const { token, usedTokenFile } = resolveToken(opts);
  try {
    if (!token) {
      console.error('缺少微云 API Key：请使用 --token-stdin、--token-file 或环境变量 WEIYUN_MCP_TOKEN。');
      return 2;
    }
    if (/\s/.test(token)) {
      console.error('微云 API Key 包含空白字符，格式不正确。');
      return 2;
    }

    let parts: string[];
    try {
      parts = splitSafeCloudPath(opts.cloudDir);
    } catch (e) {
      console.error('目录参数不合法：' + (e instanceof Error ? e.message : String(e)));
      return 2;
    }

    const noKeepAliveFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Connection', 'close');
      return fetch(input, { ...init, headers });
    };
    const clientOptions: ConstructorParameters<typeof WeiyunClient>[1] = { fetchImpl: noKeepAliveFetch };
    if (opts.endpoint) clientOptions.endpoint = opts.endpoint;
    const client = new WeiyunClient(token, clientOptions);

    const scan = await scanRepoTargets(client, parts);
    const label = parts.join('/');
    if (!scan.exists) {
      console.log(`云端目录 “${label}” 不存在，无需清空（脚本未创建任何目录、未删除任何文件）。`);
      return 0;
    }
    if (!scan.isRepoDir) {
      console.error(
        `目录 “${label}” 中既没有 format.json 也没有 commits/snapshots/refs 子目录，看起来不是本扩展的同步仓库。为保护你的其它文件，已拒绝清理（未删除任何文件）。如确实要清空该目录，请到微云网页手动确认删除。`,
      );
      return 1;
    }

    console.log(`扫描云端目录：微云/${label}`);
    printScanSummary(scan);

    if (!opts.apply) {
      console.log('当前为预览模式（dry-run），未删除任何文件。确认目标无误后追加 --apply 再运行即可移入微云回收站。');
      return 0;
    }

    if (scan.totalTargets.length === 0) {
      console.log('仓库文件数为 0，已经是空仓库（无需重复删除）。');
      return 0;
    }

    let deletedOk = 0;
    let failedBatches = 0;
    const targets = scan.totalTargets;
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const batch = targets.slice(i, i + BATCH_SIZE);
      try {
        await client.deleteFilesBatch(batch, false);
        deletedOk += batch.length;
      } catch (err) {
        failedBatches += 1;
        console.error(
          `第 ${Math.floor(i / BATCH_SIZE) + 1} 批（${batch.length} 个文件）移入回收站失败：` +
            (err instanceof Error ? err.message : String(err)),
        );
        if (isCredentialOrQuotaError(err)) {
          console.error('遇到授权或额度错误，已立即停止后续批次。');
          break;
        }
      }
    }

    const after = await scanRepoTargets(client, parts);
    const remaining = after.totalTargets.length;
    console.log(`本次已请求移入微云回收站的文件数：${deletedOk}（delete_completely=false，可在微云回收站恢复）。`);
    console.log(`复核剩余仓库文件数：${remaining}（format=${after.formatFiles.length}）。`);
    if (failedBatches > 0 || remaining > 0) {
      console.error('清理未完全完成，请稍后重试同一命令（可安全重复执行）。');
      return 1;
    }

    console.log('远端仓库已清空：所有提交、快照、ref 与 format.json 均已移入微云回收站，其它无关文件未动。');
    console.log('注意：如果你希望彻底释放微云空间，可在微云网页「回收站」中手动彻底删除这些回收项（恢复前请三思）。');
    return 0;
  } finally {
    if (opts.removeTokenFile && usedTokenFile) {
      try {
        fs.rmSync(usedTokenFile, { force: true });
        console.log('已按 --remove-token-file 删除临时 Token 文件：' + usedTokenFile);
      } catch (e) {
        console.error('删除临时 Token 文件失败，请手动删除 ' + usedTokenFile + '：' + String(e));
      }
    }
  }
}

run()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error('执行失败：' + (err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  });

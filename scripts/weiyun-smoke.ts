import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { WeiyunClient } from '../extension/src/weiyun/weiyunClient';
import type { DownloadWithCookieFn } from '../extension/src/weiyun/weiyunClient';
import { formatBridgeError } from '../extension/src/runtime/errors';

interface CliOptions {
  help: boolean;
  token?: string;
  tokenStdin: boolean;
  cloudDir: string;
  endpoint?: string;
  error?: string;
}

function printHelp(): void {
  const text = [
    '腾讯微云真实手动冒烟脚本（直连 WeiyunClient，不经过任何本地桥接器）',
    '',
    '用法：',
    '  npm run smoke:weiyun -- --token <API_KEY> [--cloud-dir <目录名>] [--endpoint <MCP地址>]',
    '  echo <API_KEY> | npm run smoke:weiyun -- --token-stdin',
    '  设置环境变量 WEIYUN_MCP_TOKEN 后直接运行 npm run smoke:weiyun',
    '',
    '参数说明：',
    '  --token <str>       微云 API Key（优先级最高）',
    '  --token-stdin       从标准输入读取第一行作为 API Key（优先级次于 --token）',
    '                      未指定上述两项时读取环境变量 WEIYUN_MCP_TOKEN',
    '  --cloud-dir <path>  微云中的父目录路径，默认 BookmarkSyncSmokeTest',
    '                      所有测试只在新建的 smoke-<时间戳> 子目录内进行，结束后移入回收站',
    '  --endpoint <url>    微云 MCP 端点地址（默认官方地址；仅限 HTTPS 或本机 127.0.0.1 回环地址）',
    '  --help, -h          打印本帮助并以退出码 0 结束',
    '',
    '退出码：0 成功；2 参数错误或缺少 Token（不发任何网络请求）；1 冒烟流程执行失败。',
  ].join('\n');
  console.log(text);
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    tokenStdin: false,
    cloudDir: 'BookmarkSyncSmokeTest',
  };

  const readValue = (index: number, inlineValue: string | undefined, flagName: string): { value: string; nextIndex: number } | { error: string } => {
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
    if (flag === '--token' || flag === '--cloud-dir' || flag === '--endpoint') {
      const parsed = readValue(i, inlineVal, flag);
      if ('error' in parsed) {
        opts.error = parsed.error;
        return opts;
      }
      i = parsed.nextIndex;
      if (flag === '--token') opts.token = parsed.value;
      if (flag === '--cloud-dir') opts.cloudDir = parsed.value.trim();
      if (flag === '--endpoint') opts.endpoint = parsed.value.trim();
      continue;
    }
    opts.error = '不支持的参数: ' + raw;
    return opts;
  }
  return opts;
}

function readTokenFromStdin(): string {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const firstLine = raw.split(/\r?\n/)[0] || '';
    return firstLine.trim();
  } catch {
    return '';
  }
}

const nodeFetchWithCookie: DownloadWithCookieFn = (url, cookie, signal) => {
  return new Promise<Response>((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      target,
      {
        method: 'GET',
        headers: { Cookie: cookie },
        signal,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('error', (err: Error) => {
          reject(err);
        });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(', '));
          }
          const status = res.statusCode || 200;
          const body = new Uint8Array(buf.length);
          body.set(buf);
          resolve(new Response(body, { status, headers }));
        });
      },
    );
    req.on('error', (err: Error) => {
      reject(err);
    });
    req.end();
  });
};

function assertBytesEqual(actual: Uint8Array, expected: Uint8Array, label: string): void {
  if (actual.byteLength !== expected.byteLength) {
    throw new Error(label + ' 下载长度不一致：实际 ' + actual.byteLength + '，预期 ' + expected.byteLength);
  }
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(label + ' 下载内容在第 ' + i + ' 字节处不一致');
    }
  }
}

async function runSmoke(opts: CliOptions, token: string): Promise<number> {
  const t0 = Date.now();
  const clientOptions: ConstructorParameters<typeof WeiyunClient>[1] = {
    downloadWithCookie: nodeFetchWithCookie,
  };
  if (opts.endpoint) clientOptions.endpoint = opts.endpoint;

  const client = new WeiyunClient(token, clientOptions);

  const conn = await client.testConnection();
  console.log('[1/5] 微云连接成功：根目录标识 rootPdirKey=' + conn.rootPdirKey + '，Token 指纹前 8 位=' + conn.tokenFingerprint.slice(0, 8));

  const baseDir = await client.ensureDir(opts.cloudDir);
  const ts = Date.now();
  const subDirName = 'smoke-' + ts;
  const subDir = await client.ensureDir(opts.cloudDir + '/' + subDirName);
  console.log('[2/5] 已确认父目录并创建专属测试子目录：' + subDir.path + ' (key=' + subDir.key + ')，其它目录文件不受影响');

  const enc = new TextEncoder();
  const smallPayload = {
    kind: 'weiyun-smoke-small',
    createdAt: ts,
    note: '约3KB微云冒烟小文件',
    filler: 'x'.repeat(2900),
  };
  const smallBytes = enc.encode(JSON.stringify(smallPayload));
  const fillerRepeat = Math.floor((650 * 1024 - 200) / 2);
  const largePayload = {
    kind: 'weiyun-smoke-large',
    createdAt: ts,
    note: '约650KB跨512KiB多块冒烟大文件',
    filler: 'ab'.repeat(fillerRepeat),
  };
  const largeBytes = enc.encode(JSON.stringify(largePayload));
  if (largeBytes.byteLength <= 524288) {
    throw new Error('内部错误：大文件载荷未超过 512KiB（' + largeBytes.byteLength + '）');
  }

  const smallName = 'small-' + ts + '.json';
  const largeName = 'large-' + ts + '.json';

  const upSmall = await client.uploadBytes(smallBytes, subDir.key, smallName);
  const upLarge = await client.uploadBytes(largeBytes, subDir.key, largeName);
  if (upSmall.fileSize !== smallBytes.byteLength || upLarge.fileSize !== largeBytes.byteLength) {
    throw new Error('上传后返回的 fileSize 与本地字节数不一致');
  }
  console.log('[3/5] 上传成功：' + upSmall.filename + ' (' + upSmall.fileSize + ' B)，' + upLarge.filename + ' (' + upLarge.fileSize + ' B ≈ ' + (upLarge.fileSize / 1024).toFixed(1) + ' KiB，跨 512KiB 多块)');

  const listed = await client.listDir(subDir);
  const fSmall = listed.files.find((f) => f.filename === smallName);
  const fLarge = listed.files.find((f) => f.filename === largeName);
  if (!fSmall || !fLarge) {
    throw new Error('listDir 子目录未找到刚上传的两个冒烟文件');
  }
  if (fSmall.fileSize !== smallBytes.byteLength || fLarge.fileSize !== largeBytes.byteLength) {
    throw new Error('listDir 返回的 file_size 与原始字节数不一致：small=' + fSmall.fileSize + ' large=' + fLarge.fileSize);
  }

  const dlSmall = await client.downloadFileBytes(
    { fileId: fSmall.fileId, filename: fSmall.filename, fileSize: fSmall.fileSize },
    subDir.key,
  );
  const dlLarge = await client.downloadFileBytes(
    { fileId: fLarge.fileId, filename: fLarge.filename, fileSize: fLarge.fileSize },
    subDir.key,
  );
  assertBytesEqual(dlSmall, smallBytes, '小文件');
  assertBytesEqual(dlLarge, largeBytes, '大文件');
  console.log('[4/5] listDir 大小核对与下载字节 100% 比对通过（小文件与大文件均一致）');

  await client.deleteFilesBatch(
    [
      { file_id: fSmall.fileId, pdir_key: subDir.key },
      { file_id: fLarge.fileId, pdir_key: subDir.key },
    ],
    false,
  );
  const afterDel = await client.listDir(subDir);
  if (afterDel.files.length !== 0) {
    throw new Error('删除后子目录仍存在文件，数量=' + afterDel.files.length);
  }
  console.log('[5/5] 两个测试文件已移入微云回收站（delete_completely=false，非彻底删除），子目录已清空');

  const elapsedMs = Date.now() - t0;
  console.log('冒烟汇总：目录 ' + opts.cloudDir + '/' + subDirName + '，耗时 ' + elapsedMs + ' ms');
  console.log('SMOKE PASSED');
  return 0;
}


function resolveToken(opts: CliOptions): { token: string; source: string } {
  if (typeof opts.token === 'string') {
    return { token: opts.token.trim(), source: '--token' };
  }
  if (opts.tokenStdin) {
    return { token: readTokenFromStdin(), source: '--token-stdin' };
  }
  return { token: String(process.env.WEIYUN_MCP_TOKEN || '').trim(), source: 'WEIYUN_MCP_TOKEN' };
}

async function main(): Promise<number> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.error) {
    console.error('参数错误：' + opts.error);
    console.error('运行 npm run smoke:weiyun -- --help 查看用法。');
    return 2;
  }
  if (!opts.cloudDir || opts.cloudDir === '.' || opts.cloudDir === '/') {
    console.error('--cloud-dir 不能为空或根路径标记。');
    return 2;
  }

  const resolved = resolveToken(opts);
  if (!resolved.token) {
    console.error('未提供微云 API Key（Token），冒烟脚本已在发起任何网络请求前退出。');
    console.error('请通过以下任一方式提供（优先级：--token > --token-stdin > 环境变量 WEIYUN_MCP_TOKEN）：');
    console.error('  1) npm run smoke:weiyun -- --token <你的微云API_Key>');
    console.error('  2) echo <你的微云API_Key> | npm run smoke:weiyun -- --token-stdin');
    console.error('  3) 先设置环境变量 WEIYUN_MCP_TOKEN 再运行 npm run smoke:weiyun');
    return 2;
  }

  try {
    return await runSmoke(opts, resolved.token);
  } catch (err) {
    const formatted = formatBridgeError(err);
    let msg = formatted.message;
    if (resolved.token) msg = msg.split(resolved.token).join('[已脱敏]');
    console.error('微云冒烟失败（来源 ' + resolved.source + '，kind=' + formatted.kind + '）：' + msg);
    return 1;
  }
}

void main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error('冒烟脚本异常终止：' + String(err && err.message ? err.message : err));
    process.exitCode = 1;
  },
);

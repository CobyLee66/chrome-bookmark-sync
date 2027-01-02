import http from 'node:http';
import crypto from 'node:crypto';

const BLOCK = 524288;

class BusinessError extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
    this.msg = msg;
  }
}

function sha1Hex(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function randHex(bytes = 8) {
  return crypto.randomBytes(bytes).toString('hex');
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function autoRename(name, existingNames) {
  if (!existingNames.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 100000; i++) {
    const candidate = `${stem}(${i})${ext}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  throw new Error('无法生成不重复的文件名');
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePathSegments(pathSegments) {
  let raw;
  if (Array.isArray(pathSegments)) {
    raw = pathSegments.flatMap((s) => String(s).split(/[/\\]+/));
  } else if (typeof pathSegments === 'string') {
    raw = pathSegments.split(/[/\\]+/);
  } else if (pathSegments === null || pathSegments === undefined) {
    raw = [];
  } else {
    raw = [String(pathSegments)];
  }
  return raw.filter((s) => s && s !== '.');
}

export async function startMockWeiyun(options = {}) {
  const validTokens = new Set(options.validTokens ?? ['test-weiyun-key-alpha', 'test-weiyun-key-beta']);
  const expiredTokens = new Set(options.expiredTokens ?? ['expired-test-token']);
  const quotaTokens = new Set(options.quotaTokens ?? ['quota-test-token']);
  const sseMode = Boolean(options.sseMode ?? false);

  const rootPdirKey = options.rootPdirKey || 'mock-root-pdir-key-0001';

  const dirs = new Map();
  const files = new Map();
  const recycledIds = [];
  const sessions = new Map();
  const sessionsByUploadKey = new Map();
  const issuedCookies = new Map();
  const downloadTokens = new Map();

  const stats = {
    toolCalls: {},
    uploadCalls: 0,
    downloadLinkCalls: 0,
    downloadGets: 0,
    securityViolations: 0,
    callsByToken: {},
    mcpRequests: 0,
    reqHeaderCount: 0,
    invalidReqHeaderCount: 0,
    resetCounters() {
      stats.toolCalls = {};
      stats.uploadCalls = 0;
      stats.downloadLinkCalls = 0;
      stats.downloadGets = 0;
      stats.securityViolations = 0;
      stats.callsByToken = {};
      stats.mcpRequests = 0;
      stats.reqHeaderCount = 0;
      stats.invalidReqHeaderCount = 0;
    },
  };

  let port = 0;
  let rateLimitFailuresRemaining = 0;

  function sessionKeyOf(args) {
    return `${args.filename}|${Number(args.file_size)}|${args.file_sha}`;
  }

  function findNextBlock(session, extraAssigned) {
    const assignedSet = new Set(session.assigned.values());
    if (extraAssigned) {
      for (const b of extraAssigned.values()) assignedSet.add(b);
    }
    for (let b = 0; b < session.totalBlocks; b++) {
      if (!session.doneBlocks.has(b) && !assignedSet.has(b)) return b;
    }
    return null;
  }

  function finalizeSession(session) {
    const content = Buffer.from(session.buffer);
    const sha1 = sha1Hex(content);
    const inDir = [...files.values()].filter((f) => f.parent_key === session.pdir_key);
    const sameContent = inDir.find(
      (f) => f.filename === session.filename && f.sha1 === sha1 && f.file_size === session.file_size,
    );
    let rec;
    if (sameContent) {
      rec = sameContent;
    } else {
      const existingNames = new Set(inDir.map((f) => f.filename));
      const actualName = autoRename(session.filename, existingNames);
      rec = {
        file_id: 'fid-' + randHex(10),
        filename: actualName,
        file_size: session.file_size,
        sha1,
        content,
        parent_key: session.pdir_key,
        ctime: nowSec(),
        mtime: nowSec(),
      };
      files.set(rec.file_id, rec);
    }
    sessions.delete(session.sessionKey);
    sessionsByUploadKey.delete(session.upload_key);
    return rec;
  }

  function handleList(args) {
    const rawLimit = args.limit === undefined || args.limit === null ? 50 : Number(args.limit);
    if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 50) {
      throw new BusinessError(40001, 'limit must be between 1 and 50');
    }
    const limit = Math.floor(rawLimit);
    const rawOffset = Number(args.offset ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const getType = Number(args.get_type ?? 0);

    let dirKey = rootPdirKey;
    if (args.dir_key !== undefined && args.dir_key !== null && args.dir_key !== '') {
      dirKey = String(args.dir_key);
      if (!dirs.has(dirKey)) {
        throw new BusinessError(31061, '目录不存在');
      }
    }

    const dirItems = [];
    for (const d of dirs.values()) {
      if (d.parent_key === dirKey) {
        dirItems.push({ dir_name: d.dir_name, dir_key: d.dir_key });
      }
    }
    dirItems.sort((a, b) => compareText(a.dir_name, b.dir_name) || compareText(a.dir_key, b.dir_key));

    const fileItems = [];
    if (getType !== 1) {
      for (const f of files.values()) {
        if (f.parent_key === dirKey) {
          fileItems.push({
            file_id: f.file_id,
            filename: f.filename,
            file_size: f.file_size,
            file_ctime: f.ctime,
            file_mtime: f.mtime,
          });
        }
      }
    }
    fileItems.sort((a, b) => compareText(a.filename, b.filename) || compareText(a.file_id, b.file_id));

    const combined = [
      ...dirItems.map((v) => ({ t: 'd', v })),
      ...fileItems.map((v) => ({ t: 'f', v })),
    ];
    const page = combined.slice(offset, offset + limit);
    return {
      pdir_key: dirKey,
      dir_list: page.filter((x) => x.t === 'd').map((x) => x.v),
      file_list: page.filter((x) => x.t === 'f').map((x) => x.v),
      finish_flag: offset + limit >= combined.length,
    };
  }

  function handleCreateDir(args) {
    const pdirKey = args.pdir_key ? String(args.pdir_key) : rootPdirKey;
    if (pdirKey !== rootPdirKey && !dirs.has(pdirKey)) {
      throw new BusinessError(31061, '父目录不存在');
    }
    const dirName = String(args.dir_name ?? '');
    if (!dirName) throw new BusinessError(40000, '目录名不能为空');
    for (const d of dirs.values()) {
      if (d.parent_key === pdirKey && d.dir_name === dirName) {
        return { dir_name: d.dir_name, dir_key: d.dir_key };
      }
    }
    const dirKey = 'dk-' + randHex(8);
    dirs.set(dirKey, { dir_key: dirKey, dir_name: dirName, parent_key: pdirKey });
    return { dir_name: dirName, dir_key: dirKey };
  }

  function handleUpload(args) {
    const pdirKey = args.pdir_key ? String(args.pdir_key) : rootPdirKey;
    if (pdirKey !== rootPdirKey && !dirs.has(pdirKey)) {
      throw new BusinessError(31061, '上传目标目录不存在');
    }
    const fileSize = Number(args.file_size);
    if (!Number.isFinite(fileSize) || fileSize < 0) {
      throw new BusinessError(40001, 'file_size 非法');
    }

    if (!args.upload_key) {
      for (const f of files.values()) {
        if (
          f.parent_key === pdirKey &&
          f.filename === args.filename &&
          f.file_size === fileSize &&
          f.sha1 === args.file_sha
        ) {
          return {
            file_exist: true,
            upload_state: 2,
            file_id: f.file_id,
          };
        }
      }

      const key = sessionKeyOf(args);
      let session = sessions.get(key);
      if (!session) {
        const size = Math.floor(fileSize);
        session = {
          sessionKey: key,
          upload_key: 'uk-' + randHex(12),
          filename: String(args.filename ?? ''),
          pdir_key: pdirKey,
          file_size: size,
          file_sha: args.file_sha,
          buffer: Buffer.alloc(size),
          doneBlocks: new Set(),
          assigned: new Map(),
          totalBlocks: Math.ceil(size / BLOCK),
          ex: 'ex-0',
          q: 0,
          dataCount: 0,
        };
        sessions.set(key, session);
        sessionsByUploadKey.set(session.upload_key, session);
      } else if (session.pdir_key !== pdirKey && session.doneBlocks.size === 0) {
        session.pdir_key = pdirKey;
      }

      if (session.totalBlocks === 0 || session.doneBlocks.size >= session.totalBlocks) {
        const rec = finalizeSession(session);
        return { upload_state: 2, file_id: rec.file_id, channel_list: [], ex: session.ex };
      }

      session.assigned.clear();
      const planned = new Map();
      for (const cid of [0, 1]) {
        const b = findNextBlock(session, planned);
        if (b !== null) {
          session.assigned.set(cid, b);
          planned.set(cid, b);
        }
      }
      session.q += 1;
      const channelList = [...session.assigned.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([cid, b]) => ({
          id: cid,
          offset: b * BLOCK,
          len: Math.min(BLOCK, session.file_size - b * BLOCK),
        }));
      return {
        upload_state: 1,
        upload_key: session.upload_key,
        channel_list: channelList,
        ex: session.ex,
      };
    }

    const key = sessionKeyOf(args);
    const session = sessions.get(key) || sessionsByUploadKey.get(String(args.upload_key));
    if (!session) {
      throw new BusinessError(50001, 'upload_key 无效');
    }

    const cid = Number(args.channel_id);
    const data = Buffer.from(String(args.file_data ?? ''), 'base64');
    let b = session.assigned.get(cid);
    if (b === undefined && Array.isArray(args.channel_list)) {
      const entry = args.channel_list.find((it) => Number(it?.id) === cid);
      if (entry && Number.isFinite(Number(entry.offset))) {
        b = Math.floor(Number(entry.offset) / BLOCK);
      }
    }
    if (b === undefined || b === null || b < 0 || b >= session.totalBlocks) {
      throw new BusinessError(50002, `无法定位通道 ${cid} 的上传分片`);
    }

    const offset = b * BLOCK;
    const expectedLen = Math.min(BLOCK, session.file_size - offset);
    if (offset < 0 || offset + data.length > session.file_size || data.length !== expectedLen) {
      throw new BusinessError(
        50003,
        `分片长度校验失败 offset=${offset} len=${data.length} expected=${expectedLen}`,
      );
    }

    data.copy(session.buffer, offset);
    session.doneBlocks.add(b);
    if (session.assigned.get(cid) === b) session.assigned.delete(cid);

    if (session.doneBlocks.size >= session.totalBlocks) {
      const rec = finalizeSession(session);
      return {
        upload_state: 2,
        file_id: rec.file_id,
        channel_list: [],
        ex: session.ex,
      };
    }

    session.dataCount += 1;
    const nextForCid = findNextBlock(session);
    if (nextForCid !== null) session.assigned.set(cid, nextForCid);

    const responseChannelList = [...session.assigned.entries()]
      .sort((a, b2) => a[0] - b2[0])
      .map(([id, blockIdx]) => {
        const off = blockIdx * BLOCK;
        const realLen = Math.min(BLOCK, session.file_size - off);
        let len = realLen;
        if (id === cid && realLen === Math.min(BLOCK, session.file_size - off) && session.dataCount % 3 === 0) {
          len = 0;
        }
        return { id, offset: off, len };
      });

    return {
      upload_state: 1,
      upload_key: session.upload_key,
      channel_list: responseChannelList,
      ex: session.ex,
    };
  }

  function handleRenameFile(args) {
    const f = files.get(String(args.file_id ?? ''));
    if (!f) throw new BusinessError(31010, '文件不存在');
    f.filename = String(args.new_filename ?? f.filename);
    f.mtime = nowSec();
    return { ok: true, file_id: f.file_id, filename: f.filename };
  }

  function handleMoveFile(args) {
    const f = files.get(String(args.file_id ?? ''));
    if (!f) throw new BusinessError(31010, '文件不存在');
    if (args.dst_pdir_key) f.parent_key = String(args.dst_pdir_key);
    if (args.filename) f.filename = String(args.filename);
    f.mtime = nowSec();
    return { ok: true, file_id: f.file_id, filename: f.filename };
  }

  function handleDownload(args) {
    stats.downloadLinkCalls += 1;
    const items = Array.isArray(args.items) ? args.items : [];
    if (items.length > 50) {
      throw new BusinessError(40001, 'items length must be between 1 and 50');
    }
    const out = [];
    for (const item of items) {
      const fileId = String(item?.file_id ?? '');
      const f = files.get(fileId);
      if (!f) continue;
      const token = 'dltok_' + randHex(16);
      const cookie = `dl_session_${f.file_id}_${randHex(8)}`;
      downloadTokens.set(token, { fileId: f.file_id, cookie });
      issuedCookies.set(cookie, { fileId: f.file_id, token });
      out.push({
        file_id: f.file_id,
        https_download_url: 'http://127.0.0.1:' + port + '/cdn/' + token,
        cookie,
      });
    }
    return { items: out };
  }

  function handleDelete(args) {
    const list = Array.isArray(args.file_list) ? args.file_list : [];
    if (list.length > 50) {
      throw new BusinessError(40001, 'file_list length must be between 1 and 50');
    }
    let freedSpace = 0;
    let freedCount = 0;
    for (const item of list) {
      const fileId = String(item?.file_id ?? '');
      const f = files.get(fileId);
      if (!f) continue;
      files.delete(fileId);
      freedSpace += f.file_size;
      freedCount += 1;
      if (args.delete_completely === false) {
        if (!recycledIds.includes(fileId)) recycledIds.push(fileId);
      }
    }
    return { freed_space: freedSpace, freed_index_cnt: freedCount };
  }

  async function dispatchTool(name, args) {
    switch (name) {
      case 'weiyun.list':
        return handleList(args);
      case 'weiyun.create_dir':
        return handleCreateDir(args);
      case 'weiyun.upload':
        return handleUpload(args);
      case 'weiyun.rename_file':
        return handleRenameFile(args);
      case 'weiyun.move_file':
        return handleMoveFile(args);
      case 'weiyun.download':
        return handleDownload(args);
      case 'weiyun.delete':
        return handleDelete(args);
      default:
        throw new BusinessError(40404, `未实现的工具: ${name}`);
    }
  }

  function sendJsonOrSse(res, statusCode, payload) {
    const bodyText = sseMode ? `data: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': sseMode ? 'text/event-stream' : 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(bodyText)),
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(bodyText);
  }

  function sendRpcResult(res, rpcId, resultObj) {
    sendJsonOrSse(res, 200, {
      jsonrpc: '2.0',
      id: rpcId ?? null,
      result: resultObj,
    });
  }

  function sendBusinessError(res, rpcId, errObj, isMcpErrorFlag = false) {
    const result = { content: [{ type: 'text', text: JSON.stringify({ error: errObj }) }] };
    if (isMcpErrorFlag) result.isError = true;
    sendRpcResult(res, rpcId, result);
  }

  function handleCdnGet(req, res, token) {
    stats.downloadGets += 1;

    const remote = req.socket.remoteAddress || '';
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) {
      stats.securityViolations += 1;
    }

    if (req.headers['wyheader'] !== undefined) {
      stats.securityViolations += 1;
      res.writeHead(403, { 'Content-Length': '0' });
      res.end();
      return;
    }

    const cookieHeader = req.headers['cookie'];
    if (!cookieHeader) {
      stats.securityViolations += 1;
      res.writeHead(401, { 'Content-Length': '0' });
      res.end();
      return;
    }

    const linkInfo = downloadTokens.get(token);
    const cookieInfo = issuedCookies.get(String(cookieHeader));
    const fileId = linkInfo?.fileId;
    if (
      !linkInfo ||
      !cookieInfo ||
      cookieInfo.fileId !== linkInfo.fileId ||
      !fileId ||
      !files.has(fileId)
    ) {
      res.writeHead(403, { 'Content-Length': '0' });
      res.end();
      return;
    }

    const file = files.get(fileId);
    const rangeHeader = req.headers['range'];
    if (rangeHeader) {
      const m = /bytes=(\d+)-(\d*)/.exec(String(rangeHeader));
      const start = m ? parseInt(m[1], 10) : NaN;
      if (!Number.isFinite(start) || start < 0 || start >= file.file_size) {
        res.writeHead(416, { 'Content-Length': '0' });
        res.end();
        return;
      }
      const body = file.content.subarray(start, file.file_size);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${file.file_size - 1}/${file.file_size}`,
        'Content-Length': String(body.length),
        'Content-Type': 'application/octet-stream',
      });
      res.end(body);
      return;
    }

    res.writeHead(200, {
      'Content-Length': String(file.file_size),
      'Content-Type': 'application/octet-stream',
    });
    res.end(file.content);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Content-Length': '0',
      });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      if (url.pathname.startsWith('/cdn/')) {
        handleCdnGet(req, res, decodeURIComponent(url.pathname.slice('/cdn/'.length)));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Length': '0' });
      res.end();
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', () => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    });
    req.on('end', async () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }

      stats.mcpRequests += 1;
      const rpcId = body?.id ?? null;
      const wyHeader = String(req.headers['wyheader'] ?? '');
      const m = /mcp_token=([^;\s]+)/i.exec(wyHeader);
      const token = m ? m[1] : '';
      if (token) {
        stats.callsByToken[token] = (stats.callsByToken[token] || 0) + 1;
      }

      let authError = null;
      if (expiredTokens.has(token)) {
        authError = { code: 117402, msg: '授权已失效或被禁用' };
      } else if (quotaTokens.has(token)) {
        authError = { code: 117401, msg: '今日调用额度已用完' };
      } else if (!validTokens.has(token)) {
        authError = { code: 117402, msg: '授权已失效或被禁用' };
      }

      if (authError) {
        sendBusinessError(res, rpcId, authError, true);
        return;
      }

      const toolName = String(body?.params?.name ?? '');
      const toolArgs =
        body?.params?.arguments && typeof body.params.arguments === 'object' ? body.params.arguments : {};

      if ('req_header' in toolArgs) {
        const rh = toolArgs.req_header;
        if (
          rh &&
          typeof rh === 'object' &&
          typeof rh.qua === 'string' &&
          rh.qua.length > 0 &&
          !/\s/.test(rh.qua) &&
          typeof rh.version === 'string' &&
          rh.version.length > 0
        ) {
          stats.reqHeaderCount += 1;
        } else {
          stats.invalidReqHeaderCount += 1;
        }
      }

      stats.toolCalls[toolName] = (stats.toolCalls[toolName] || 0) + 1;
      if (toolName === 'weiyun.upload') stats.uploadCalls++;

      if (rateLimitFailuresRemaining > 0) {
        rateLimitFailuresRemaining -= 1;
        sendBusinessError(res, rpcId, { code: 190054, msg: '(190054)请求次数超限' }, true);
        return;
      }

      let inner;
      try {
        inner = await dispatchTool(toolName, toolArgs);
      } catch (err) {
        if (err instanceof BusinessError) {
          sendBusinessError(res, rpcId, { code: err.code, msg: err.msg }, false);
          return;
        }
        console.error('[mock-weiyun] unexpected tool error', toolName, err);
        sendBusinessError(res, rpcId, { code: 59999, msg: String(err?.message || err) }, false);
        return;
      }
      sendRpcResult(res, rpcId, { content: [{ type: 'text', text: JSON.stringify(inner) }] });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = server.address().port;

  function resolveDirKeyByPath(pathSegments) {
    let curKey = rootPdirKey;
    for (const seg of normalizePathSegments(pathSegments)) {
      let next = null;
      for (const d of dirs.values()) {
        if (d.parent_key === curKey && d.dir_name === seg) {
          next = d.dir_key;
          break;
        }
      }
      if (!next) return null;
      curKey = next;
    }
    return curKey;
  }

  return {
    get url() {
      return `http://127.0.0.1:${port}/mcp`;
    },
    get port() {
      return port;
    },
    rootPdirKey,
    stats,
    listFilesInDirPath(pathSegments) {
      const dirKey = resolveDirKeyByPath(pathSegments);
      if (dirKey === null) return [];
      return [...files.values()]
        .filter((f) => f.parent_key === dirKey)
        .sort((a, b) => compareText(a.filename, b.filename) || compareText(a.file_id, b.file_id))
        .map((f) => ({
          fileId: f.file_id,
          filename: f.filename,
          fileSize: f.file_size,
          sha1: f.sha1,
          mtime: f.mtime,
        }));
    },
    readFileText(fileId) {
      const f = files.get(String(fileId));
      if (!f) throw new Error(`mock: 文件不存在 fileId=${fileId}`);
      return f.content.toString('utf8');
    },
    readFileBuffer(fileId) {
      const f = files.get(String(fileId));
      if (!f) throw new Error(`mock: 文件不存在 fileId=${fileId}`);
      return Buffer.from(f.content);
    },
    getDirectories() {
      return [...dirs.values()].map((d) => ({
        dir_key: d.dir_key,
        dir_name: d.dir_name,
        parent_key: d.parent_key,
      }));
    },
    getRecycleBinIds() {
      return recycledIds.slice();
    },
    injectRateLimitFailures(count) {
      rateLimitFailuresRemaining = Math.max(0, Math.floor(Number(count) || 0));
    },
    getRateLimitFailuresRemaining() {
      return rateLimitFailuresRemaining;
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}

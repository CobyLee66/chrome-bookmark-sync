import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as H from './helpers.mjs';
import { startMockWeiyun } from './mock-mcp-server.mjs';

const CONFLICT_UI = {
  cardSelector: ['article.conflict-card[data-conflict-id]'],
  customButtonName: /自定义编辑/,
  customTitleLabelRegex: /自定义标题/,
  submitButtonRegex: /提交解决方案并同步/,
  successTextRegex: /冲突已解决/,
};

const CLOUD_DIR = 'E2EWeiyunBridgeFree';
const TOKEN_A = 'test-weiyun-key-alpha';
const TOKEN_B = 'test-weiyun-key-beta';

function logStep(msg) {
  console.log('\n[weiyun-e2e ' + new Date().toISOString().slice(11, 19) + '] ' + msg);
}

async function getBookmarkParentTitle(page, parentId) {
  return page.evaluate(
    (pid) =>
      new Promise((resolve) => {
        chrome.bookmarks.get(pid, (arr) => {
          void chrome.runtime.lastError;
          resolve(arr && arr[0] ? arr[0].title : null);
        });
      }),
    parentId,
  );
}

async function main() {
  const startedAt = Date.now();
  if (!fs.existsSync(path.join(H.EXT_DIR, 'manifest.json'))) {
    throw new Error('未找到已构建扩展 ' + H.EXT_DIR + '，请先运行 npm run build');
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(H.EXT_DIR, 'manifest.json'), 'utf8'));
  H.assert(!(manifest.permissions || []).includes('nativeMessaging'), 'manifest 不含 nativeMessaging');

  const mock = await startMockWeiyun();
  const runRoot = H.makeRunRoot('weiyun');
  const artifactDir = path.join(runRoot, 'artifacts');
  const profiles = [];
  const extraPages = [];
  let exitCode = 0;
  const summary = { cloudPath: CLOUD_DIR, endpoint: mock.url };

  try {
    logStep('mock 微云地址 ' + mock.url + '（rootPdirKey=' + mock.rootPdirKey + '）');
    logStep('步骤 0：启动 Profile A / B，关闭自动同步并清空初始书签');
    const profA = await H.launchChromeProfile({
      name: 'wyA',
      userDataDir: path.join(runRoot, 'profiles', 'A'),
    });
    profiles.push(profA);
    const pageA = await H.prepareCleanProfile(profA, '微云账号A');

    const profB = await H.launchChromeProfile({
      name: 'wyB',
      userDataDir: path.join(runRoot, 'profiles', 'B'),
    });
    profiles.push(profB);
    const pageB = await H.prepareCleanProfile(profB, '微云账号B');

    logStep('步骤 1：A / B 分别 repo.testWeiyun 测连接 + repo.bindWeiyun 绑定同一云端目录');
    const tA = await H.sendBg(pageA, { type: 'repo.testWeiyun', token: TOKEN_A, endpoint: mock.url });
    H.assert(tA && tA.ok === true && typeof tA.tokenFingerprint === 'string' && tA.tokenFingerprint.length === 64, 'A testWeiyun 返回指纹');
    H.assert(tA.rootPdirKey === mock.rootPdirKey, 'A rootPdirKey 匹配');
    H.assert(!JSON.stringify(tA).includes(TOKEN_A), 'testWeiyun 返回不含 Token 明文');

    const tB = await H.sendBg(pageB, { type: 'repo.testWeiyun', token: TOKEN_B, endpoint: mock.url });
    H.assert(tB && tB.ok === true && typeof tB.tokenFingerprint === 'string' && tB.tokenFingerprint.length === 64, 'B testWeiyun 返回指纹');
    H.assert(!JSON.stringify(tB).includes(TOKEN_B), 'B testWeiyun 不含 Token 明文');

    const bindA = await H.sendBg(pageA, {
      type: 'repo.bindWeiyun',
      token: TOKEN_A,
      cloudPath: CLOUD_DIR,
      endpoint: mock.url,
    });
    H.assert(bindA && bindA.repoId && bindA.rootPdirKey === mock.rootPdirKey, 'A 绑定成功');

    const bindB = await H.sendBg(pageB, {
      type: 'repo.bindWeiyun',
      token: TOKEN_B,
      cloudPath: CLOUD_DIR,
      endpoint: mock.url,
    });
    H.assert(bindB && bindB.repoId === bindA.repoId && bindB.rootPdirKey === mock.rootPdirKey, 'B 绑定同一 repoId');
    await H.updateSettings(pageA, { autoSync: false });
    await H.updateSettings(pageB, { autoSync: false });

    for (const pg of [pageA, pageB]) {
      const st = await H.sendBg(pg, { type: 'state.get' });
      H.assert(st.settings.backendType === 'weiyun' && st.settings.hasWeiyunToken === true, '后端为 weiyun 且已存 Token');
      H.assert(!('weiyunToken' in st.settings) && !('weiyunEndpoint' in st.settings), '公开 settings 不含 Token/endpoint');
    }
    H.assert(bindA.tokenFingerprint !== TOKEN_A, '指纹非 Token 明文');

    logStep('场景 a：通过 mock 查看器验证云端 format.json 与 commits/snapshots/refs 目录');
    const dirs1 = mock.getDirectories();
    const repoCloudDir = dirs1.find((d) => d.dir_name === CLOUD_DIR && d.parent_key === mock.rootPdirKey);
    H.assert(repoCloudDir, '云端存在目录 ' + CLOUD_DIR);
    for (const subName of ['commits', 'snapshots', 'refs']) {
      const found = mock.getDirectories().find((d) => d.parent_key === repoCloudDir.dir_key && d.dir_name === subName);
      H.assert(found, '云端子目录存在: ' + subName);
    }
    const rootFiles = mock.listFilesInDirPath([CLOUD_DIR]);
    const fmtFile = rootFiles.find((f) => f.filename === 'format.json');
    H.assert(fmtFile, '云端 format.json 存在');
    const fmtObj = JSON.parse(mock.readFileText(fmtFile.fileId));
    H.assert(fmtObj.magic === 'bookmark-sync-repo' && fmtObj.repoId === bindA.repoId, '云端 format.json 内容正确');
    logStep('场景 a 通过');

    logStep('场景 b：A 推送书签 -> B 拉取（Chrome 书签 ID 不同）');
    const wyUrl = 'https://wy.example.com/a';
    const seeds = [];
    for (let k = 0; k < 4; k++) {
      seeds.push(await H.createBookmark(pageA, { title: 'wy-seed-' + k, url: 'https://wy-seed.invalid/' + k }));
    }
    for (const s of seeds) {
      await H.removeBookmark(pageA, s.id);
    }
    const folderA = await H.createFolder(pageA, { title: '微云直连' });
    await H.createBookmark(pageA, { parentId: folderA.id, title: '微云书签甲', url: wyUrl });
    await H.sleep(400);

    const rA2 = await H.syncFirstPush(pageA);
    H.assert(rA2 && (rA2.status === 'pushed' || rA2.status === 'ok') && rA2.ok !== false, 'A 首次微云推送成功: ' + JSON.stringify(rA2));
    const rB2 = await H.syncFreshProfileFromRemote(pageB, 'remote-wins');
    H.assert(rB2 && rB2.status !== 'conflict' && rB2.status !== 'error' && rB2.ok !== false, 'B 拉取成功: ' + JSON.stringify(rB2));

    await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageB, wyUrl)).length === 1, {
      description: 'B 本地拉到 wy.example.com/a',
    });
    const aWy = (await H.findBookmarksByUrl(pageA, wyUrl))[0];
    const bWy = (await H.findBookmarksByUrl(pageB, wyUrl))[0];
    H.assert(bWy && aWy && bWy.id !== aWy.id, 'A/B Chrome 书签 ID 不同');
    H.assert((await getBookmarkParentTitle(pageB, bWy.parentId)) === '微云直连', 'B 父文件夹为微云直连');
    summary.wyChromeIds = { A: aWy.id, B: bWy.id };
    const cloudCommitsNow = mock.listFilesInDirPath([CLOUD_DIR, 'commits']);
    H.assert(cloudCommitsNow.length > 0 && cloudCommitsNow.some((f) => f.filename.endsWith('.json')), '云端 commits 有 .json 对象');
    logStep('场景 b 通过，A chromeId=' + aWy.id + ', B chromeId=' + bWy.id);

    logStep('场景 c：B 删除并推送 -> A 自动删除无冲突；无变化重复 sync 上传增量为 0');
    await H.removeBookmark(pageB, bWy.id);
    await H.sleep(350);
    const rBdel = await H.syncNow(pageB);
    H.assert(rBdel && rBdel.status !== 'conflict' && rBdel.status !== 'error' && rBdel.ok !== false, 'B 删除推送成功');

    const rAdel = await H.syncNow(pageA);
    H.assert(rAdel && rAdel.status !== 'conflict' && rAdel.ok !== false, 'A 拉取删除不冲突');
    await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageA, wyUrl)).length === 0, {
      description: 'A 本地自动删除该书签',
    });
    H.assert((await H.findBookmarksByUrl(pageA, wyUrl)).length === 0, 'A 中该书签已删除');
    H.assert((await H.findBookmarkByTitle(pageA, '微云直连')).length >= 1, 'A 中微云直连文件夹仍在');
    H.assert((await H.getConflictsCount(pageA)) === 0, 'A 冲突数为 0');

    await H.syncNow(pageB);
    await H.syncNow(pageA);
    const uploadBeforeIdle = mock.stats.uploadCalls;
    const rIdle1 = await H.syncNow(pageA);
    const rIdle2 = await H.syncNow(pageB);
    const uploadDelta = mock.stats.uploadCalls - uploadBeforeIdle;
    H.assert(rIdle1.status !== 'conflict' && rIdle2.status !== 'conflict' && rIdle1.ok !== false && rIdle2.ok !== false, '重复同步无冲突');
    H.assert(uploadDelta === 0, '无变更重复 sync 时 mock.stats.uploadCalls 增量为 0，实际=' + uploadDelta);
    summary.idleUploadDelta = uploadDelta;
    H.assert(mock.stats.securityViolations === 0, '场景 c 后 securityViolations 为 0');
    logStep('场景 c 通过，uploadCalls 增量=0，已下载 Cookie 请求数 downloadGets=' + mock.stats.downloadGets);

    logStep('场景 d：并发标题冲突 -> B conflicts.html DOM 自定义解决');
    const cfUrl = 'https://cloud-conflict.example.com/item';
    const baseTitle = '微云共享原标题';
    const resolvedFinal = '微云统一解决R';

    await H.createBookmark(pageA, { title: baseTitle, url: cfUrl });
    await H.sleep(350);
    const rAbase = await H.syncNow(pageA);
    H.assert(rAbase && rAbase.ok !== false && rAbase.status !== 'conflict', 'A 推送基线成功');
    const rBbase = await H.syncNow(pageB);
    H.assert(rBbase && rBbase.ok !== false && rBbase.status !== 'conflict', 'B 拉取基线成功');
    await H.waitForCondition(async () => {
      const list = await H.findBookmarksByUrl(pageB, cfUrl);
      return list.length === 1 && list[0].title === baseTitle;
    }, { description: 'B 拿到基线书签' });

    const aItem = (await H.findBookmarksByUrl(pageA, cfUrl))[0];
    const bItem = (await H.findBookmarksByUrl(pageB, cfUrl))[0];
    await H.renameBookmark(pageA, aItem.id, '微云甲标题');
    await H.renameBookmark(pageB, bItem.id, '微云乙标题');
    await H.sleep(400);

    const rApush = await H.syncNow(pageA);
    H.assert(rApush && rApush.ok !== false && rApush.status !== 'conflict', 'A 先推送修改成功');
    const rBconf = await H.syncNow(pageB);
    H.assert(rBconf && rBconf.status === 'conflict', 'B 进入冲突: ' + JSON.stringify(rBconf));
    const bKeep = (await H.findBookmarksByUrl(pageB, cfUrl))[0];
    H.assert(bKeep.title === '微云乙标题', 'B 本地标题未被覆盖');

    const pageConf = await H.openExtPage(profB.context, profB.extensionId, 'conflicts.html');
    extraPages.push(pageConf);
    const uiRes = await H.resolveConflictsViaDom({
      page: pageConf,
      controlPage: pageB,
      ui: CONFLICT_UI,
      expectedText: [baseTitle],
      customTitle: resolvedFinal,
      artifactDir: artifactDir,
      timeoutMs: 60000,
    });
    H.assert(uiRes && uiRes.method === 'custom', '冲突通过自定义编辑解决');
    H.assert(uiRes.resolvedTitle === resolvedFinal && uiRes.sawSuccessText, '解决标题与成功提示正确');
    H.assert((await H.getConflictsCount(pageB)) === 0, 'B 冲突已清空');
    await H.waitForCondition(async () => {
      const list = await H.findBookmarksByUrl(pageB, cfUrl);
      return list.length === 1 && list[0].title === resolvedFinal;
    }, { description: 'B 本地变为解决标题' });

    const snapMap = new Map();
    for (const sf of mock.listFilesInDirPath([CLOUD_DIR, 'snapshots'])) {
      snapMap.set(sf.filename, JSON.parse(mock.readFileText(sf.fileId)));
    }
    let foundMerge = null;
    for (const cf of mock.listFilesInDirPath([CLOUD_DIR, 'commits'])) {
      const cObj = JSON.parse(mock.readFileText(cf.fileId));
      if (!Array.isArray(cObj.resolutions) || cObj.resolutions.length === 0) continue;
      if (!Array.isArray(cObj.parents) || cObj.parents.length === 0) continue;
      const snap = snapMap.get(cObj.treeHash + '.json');
      if (!snap || !snap.nodes) continue;
      const hasTitle = Object.values(snap.nodes).some((n) => n && n.title === resolvedFinal);
      if (hasTitle) foundMerge = cObj;
    }
    H.assert(foundMerge, '云端存在含 resolutions 且快照含解决标题的 commit');
    summary.cloudMergeCommitId = foundMerge.id;

    const rApull = await H.syncNow(pageA);
    H.assert(rApull && rApull.ok !== false && rApull.status !== 'conflict', 'A 拉取解决结果不冲突');
    await H.waitForCondition(async () => {
      const list = await H.findBookmarksByUrl(pageA, cfUrl);
      return list.length === 1 && list[0].title === resolvedFinal;
    }, { description: 'A 直接拉到统一解决标题' });
    H.assert((await H.getConflictsCount(pageA)) === 0, 'A 冲突为 0');
    summary.cloudResolvedTitle = resolvedFinal;
    logStep('场景 d 通过，云端合并 commit=' + foundMerge.id);

    logStep('场景 e：expired 与 quota Token 报错且各只请求 1 次');
    const expToken = 'expired-test-token';
    const expBefore = mock.stats.callsByToken[expToken] || 0;
    let expErr = null;
    try {
      await H.sendBg(pageB, { type: 'repo.testWeiyun', token: expToken, endpoint: mock.url });
    } catch (e) {
      expErr = e;
    }
    H.assert(expErr !== null, 'expired token 应抛错');
    const expText = String(expErr.message || expErr) + ' ' + String(expErr.kind || '');
    H.assert(/授权已失效|授权.*失效/.test(expText), '过期错误包含授权失效提示: ' + expText);

    H.assert(expErr.kind === 'credential-expired', 'expired kind 为 credential-expired: ' + expErr.kind);
    const expAfter = mock.stats.callsByToken[expToken] || 0;
    H.assert(expAfter - expBefore === 1, 'expired token 只请求 1 次，实际增量=' + (expAfter - expBefore));
    summary.expiredTokenCalls = expAfter - expBefore;

    const quotaToken = 'quota-test-token';
    const quotaBefore = mock.stats.callsByToken[quotaToken] || 0;
    let quotaErr = null;
    try {
      await H.sendBg(pageB, { type: 'repo.testWeiyun', token: quotaToken, endpoint: mock.url });
    } catch (e2) {
      quotaErr = e2;
    }
    H.assert(quotaErr !== null, 'quota token 应抛错');
    const quotaText = String(quotaErr.message || quotaErr) + ' ' + String(quotaErr.kind || '');
    H.assert(/额度已用完|额度耗尽|日额度|额度/.test(quotaText), 'quota 错误包含额度提示: ' + quotaText);
    H.assert(quotaErr.kind === 'quota-exhausted', 'quota kind 为 quota-exhausted: ' + quotaErr.kind);
    const quotaAfter = mock.stats.callsByToken[quotaToken] || 0;
    H.assert(quotaAfter - quotaBefore === 1, 'quota token 只请求 1 次，实际增量=' + (quotaAfter - quotaBefore));
    summary.quotaTokenCalls = quotaAfter - quotaBefore;
    logStep('场景 e 通过（expired 增量=' + (expAfter - expBefore) + ', quota 增量=' + (quotaAfter - quotaBefore) + '）');

    logStep('场景 f：恢复 B 正常 Token 绑定后继续同步，并断言 securityViolations=0');

    const rebindB = await H.sendBg(pageB, {
      type: 'repo.bindWeiyun',
      token: TOKEN_B,
      cloudPath: CLOUD_DIR,
      endpoint: mock.url,
      rebind: true,
    });
    H.assert(rebindB && rebindB.repoId, 'B 重新绑定正常 Token 成功');
    await H.updateSettings(pageB, { autoSync: false });

    const recUrl = 'https://wy-recover.example.com/ok';
    await H.createBookmark(pageA, { title: '恢复后验证书签', url: recUrl });
    await H.sleep(400);
    const rArec = await H.syncNow(pageA);
    H.assert(rArec && rArec.status !== 'conflict' && rArec.status !== 'error' && rArec.ok !== false, '恢复后 A 推送成功: ' + JSON.stringify(rArec));
    const rBrec = await H.syncNow(pageB);
    H.assert(rBrec && rBrec.status !== 'conflict' && rBrec.status !== 'error' && rBrec.ok !== false, '恢复后 B 同步成功: ' + JSON.stringify(rBrec));
    await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageB, recUrl)).length === 1, {
      description: 'B 恢复后拉到恢复验证书签',
    });
    H.assert(mock.stats.securityViolations === 0, '最终 securityViolations 必须为 0');
    H.assert(mock.stats.downloadGets > 0, '全流程确实发生了带 Cookie 的 CDN 下载: ' + mock.stats.downloadGets);
    summary.securityViolations = mock.stats.securityViolations;
    summary.downloadGets = mock.stats.downloadGets;
    summary.uploadCalls = mock.stats.uploadCalls;
    logStep('场景 f 通过，securityViolations=' + mock.stats.securityViolations + '，downloadGets=' + mock.stats.downloadGets);

    logStep('场景 g：微云默认拉取间隔与稳态 noop 同步 MCP 请求量回归断言');
    H.assert(bindA.view && bindA.view.settings && bindA.view.settings.pullIntervalMinutes === 5, '新绑定微云默认 pullIntervalMinutes=5');
    H.assert(bindA.view.settings.autoPushDebounceSeconds === 30, '新绑定微云默认 autoPushDebounceSeconds=30');

    const warmA = await H.syncNow(pageA);
    const warmB = await H.syncNow(pageB);
    H.assert(warmA && warmA.ok !== false && warmB && warmB.ok !== false, '场景 g 预热同步成功');

    const listBeforeNoopA = mock.stats.toolCalls['weiyun.list'] || 0;
    const mcpBeforeNoopA = mock.stats.mcpRequests;
    const reqHeaderBeforeA = mock.stats.reqHeaderCount;
    const noopA1 = await H.syncNow(pageA);
    const noopAListDelta = (mock.stats.toolCalls['weiyun.list'] || 0) - listBeforeNoopA;
    const noopAMcpDelta = mock.stats.mcpRequests - mcpBeforeNoopA;
    const noopAReqHeaderDelta = mock.stats.reqHeaderCount - reqHeaderBeforeA;

    const listBeforeNoopB = mock.stats.toolCalls['weiyun.list'] || 0;
    const mcpBeforeNoopB = mock.stats.mcpRequests;
    const reqHeaderBeforeB = mock.stats.reqHeaderCount;
    const noopB1 = await H.syncNow(pageB);
    const noopBListDelta = (mock.stats.toolCalls['weiyun.list'] || 0) - listBeforeNoopB;
    const noopBMcpDelta = mock.stats.mcpRequests - mcpBeforeNoopB;
    const noopBReqHeaderDelta = mock.stats.reqHeaderCount - reqHeaderBeforeB;

    H.assert(noopA1.status === 'noop' && noopB1.status === 'noop', '稳态同步结果为 noop: ' + noopA1.status + '/' + noopB1.status);
    H.assert(noopAListDelta <= 2 && noopBListDelta <= 2, `稳态 noop sync 的 weiyun.list 增量 <=2，实测 A=${noopAListDelta}, B=${noopBListDelta}`);
    H.assert(noopAMcpDelta <= 4 && noopBMcpDelta <= 4, `稳态 noop sync 的 MCP 总请求增量 <=4，实测 A=${noopAMcpDelta}, B=${noopBMcpDelta}`);
    H.assert(
      noopAReqHeaderDelta === noopAMcpDelta && noopBReqHeaderDelta === noopBMcpDelta,
      `所有微云 MCP 请求均携带官方 req_header（qua/version）：A ${noopAReqHeaderDelta}/${noopAMcpDelta}，B ${noopBReqHeaderDelta}/${noopBMcpDelta}`,
    );
    H.assert(mock.stats.invalidReqHeaderCount === 0, 'req_header 格式全部合规（qua 无空格且含 version）');
    summary.steadyNoop = {
      A: { weiyunList: noopAListDelta, mcpTotal: noopAMcpDelta },
      B: { weiyunList: noopBListDelta, mcpTotal: noopBMcpDelta },
    };
    logStep(`场景 g 通过：稳态 noop 实测 A(list=${noopAListDelta}, mcp=${noopAMcpDelta}) B(list=${noopBListDelta}, mcp=${noopBMcpDelta})`);

    logStep('场景 h：190054 限流立即熔断停手、lastSyncAt 不变、手动/自动冷却、横幅去重与可关闭持久清除');
    // 初始 options 页（pageA/pageB）挂载的接入预览会随 baseCommitIds 变化在后台重跑；
    // 在 200ms 全局排期下这些预览请求可能跨入限流注入窗口。先关闭它们并等待已在后台启动的预览收尾，
    // 改用只读 state.get 的 popup 控制页收发后台消息，确保限流注入计数只反映被测 sync 本身。
    await pageA.close();
    await pageB.close();
    const ctrlPageA = await H.openExtPage(profA.context, profA.extensionId, 'popup.html');
    const ctrlPageB = await H.openExtPage(profB.context, profB.extensionId, 'popup.html');
    extraPages.push(ctrlPageA, ctrlPageB);
    await H.sleep(3500);

    await H.sendBg(ctrlPageB, { type: 'sync.dismissError' });
    const stBeforeLimB = await H.sendBg(ctrlPageB, { type: 'state.get' });
    const bLastSyncBefore = stBeforeLimB.sync.lastSyncAt;
    H.assert(typeof bLastSyncBefore === 'number' && bLastSyncBefore > 0, '限流前 B 已有上次成功同步时间');

    const sumToolCalls = () => Object.values(mock.stats.toolCalls).reduce((acc, n) => acc + n, 0);
    mock.injectRateLimitFailures(5);
    const toolsBeforeLimB = sumToolCalls();
    const mcpBeforeLimB = mock.stats.mcpRequests;

    const rLimB = await H.sendBg(ctrlPageB, { type: 'sync.now' });
    const toolsDeltaLimB = sumToolCalls() - toolsBeforeLimB;
    const mcpDeltaLimB = mock.stats.mcpRequests - mcpBeforeLimB;
    const remainingInjectedB = mock.getRateLimitFailuresRemaining();

    H.assert(rLimB && rLimB.status === 'error' && rLimB.ok === false, 'B 限流返回 error: ' + JSON.stringify(rLimB));
    H.assert(rLimB.message.includes('190054') && rLimB.message.includes('请求频率超限'), 'B 限流为友好文案: ' + rLimB.message);
    H.assert(!rLimB.message.includes('type:business') && !rLimB.message.includes('代码='), 'B 限流文案不含原始错误包装: ' + rLimB.message);
    H.assert(toolsDeltaLimB >= 1 && toolsDeltaLimB <= 6, `B 限流后 MCP 工具调用总增量应在 1..6，实测=${toolsDeltaLimB}`);
    H.assert(mcpDeltaLimB === toolsDeltaLimB, `B MCP 总请求增量(${mcpDeltaLimB})与工具增量(${toolsDeltaLimB})一致`);
    H.assert(remainingInjectedB > 0, `首次撞限流即停手，注入 5 次未耗尽（剩余=${remainingInjectedB}）`);

    const stAfterLimB = await H.sendBg(ctrlPageB, { type: 'state.get' });
    H.assert(stAfterLimB.sync.lastSyncAt === bLastSyncBefore, `限流失败不刷新 lastSyncAt：前=${bLastSyncBefore} 后=${stAfterLimB.sync.lastSyncAt}`);
    H.assert(stAfterLimB.sync.lastErrorKind === 'rate-limited' && Boolean(stAfterLimB.sync.lastError), 'B lastErrorKind=rate-limited 且 lastError 非空');

    const mcpBeforeManualRetry = mock.stats.mcpRequests;
    const rManualRetryB = await H.sendBg(ctrlPageB, { type: 'sync.now' });
    H.assert(rManualRetryB.status === 'paused' && rManualRetryB.ok === false, '60 秒手动熔断内手动 sync.now 返回 paused');
    H.assert(mock.stats.mcpRequests === mcpBeforeManualRetry, '手动熔断内 0 次微云 MCP 网络请求');

    const mcpBeforeOpenOpt = mock.stats.mcpRequests;
    const optPageB = await H.openExtPage(profB.context, profB.extensionId, 'options.html');
    extraPages.push(optPageB);
    await optPageB.bringToFront();
    const optLimBanner = optPageB.locator('#overview .banner', { hasText: '190054' });
    await optLimBanner.first().waitFor({ state: 'visible', timeout: 15000 });
    await optPageB.locator('#history .commit-item').first().waitFor({ state: 'visible', timeout: 15000 });
    await H.sleep(1200);
    H.assert(
      mock.stats.mcpRequests === mcpBeforeOpenOpt,
      `冷却期打开设置页初始本地预览/历史加载 0 次微云 MCP 请求（实测增量=${mock.stats.mcpRequests - mcpBeforeOpenOpt}）`,
    );
    H.assert((await optLimBanner.count()) === 1, '#overview 含 190054 的状态横幅只有一处');
    H.assert(
      (await optPageB.locator('main.options-content > .banner', { hasText: '190054' }).count()) === 0,
      '顶部 topNotice 不重复显示 190054 横幅',
    );
    H.assert((await optLimBanner.locator('.banner-title').innerText()).includes('微云请求频率超限'), '设置页限流横幅标题正确');
    H.assert(String(await optLimBanner.getAttribute('class')).includes('banner-warning'), '设置页限流横幅为 warning 样式');

    const localMetricInit = await optPageB.locator('#onboarding .compare-col').first().locator('.metric-num').allInnerTexts();
    H.assert(localMetricInit.length === 2 && localMetricInit.every((t) => t.trim() !== '—'), '接入预览初始本机指标已加载: ' + JSON.stringify(localMetricInit));
    const remoteInit = await optPageB.locator('#onboarding .compare-col').nth(1).locator('.metric-num').allInnerTexts();
    H.assert(remoteInit.length === 4 && remoteInit.every((t) => t.trim() === '—'), '本地预览模式远端指标显示 — 而非假 0: ' + JSON.stringify(remoteInit));
    H.assert((await optPageB.locator('#history .badge', { hasText: '远端 HEAD' }).count()) === 0, '本地缓存历史不显示远端 HEAD 徽标');

    // 冷却期手动点「刷新预览」：引擎冷却闸门本地拦截（0 网络请求），诚实显示冷却错误横幅。
    const mcpBeforeManualPreview = mock.stats.mcpRequests;
    await optPageB.getByRole('button', { name: '刷新预览' }).click();
    const obRemoteErrBanner = optPageB.locator('#onboarding .banner-danger', { hasText: '读取远端仓库失败' });
    await obRemoteErrBanner.first().waitFor({ state: 'visible', timeout: 15000 });
    H.assert(mock.stats.mcpRequests === mcpBeforeManualPreview, '冷却期手动刷新预览 0 次微云 MCP 网络请求');
    H.assert((await obRemoteErrBanner.count()) === 1, '冷却期手动刷新预览显示「读取远端仓库失败」横幅');
    const remoteMetricNums = await optPageB.locator('#onboarding .compare-col').nth(1).locator('.metric-num').allInnerTexts();
    H.assert(remoteMetricNums.length === 4 && remoteMetricNums.every((t) => t.trim() === '—'), '远端读取失败时 4 个远端指标显示 — 而非 0: ' + JSON.stringify(remoteMetricNums));
    const obDisabledStates = await optPageB.locator('#onboarding .mode-grid button.btn-block').evaluateAll((btns) => btns.map((b) => b.disabled));
    H.assert(obDisabledStates.length === 3 && obDisabledStates.every(Boolean), '远端读取失败时 3 个接入按钮全部禁用');
    H.assert((await optPageB.locator('#onboarding .mode-grid .badge', { hasText: '推荐' }).count()) === 0, '远端读取失败时不显示推荐接入徽标');

    const mcpBeforeManualHist = mock.stats.mcpRequests;
    await optPageB.getByRole('button', { name: '刷新历史' }).click();
    const histWarnBanner = optPageB.locator('#history .banner-warning');
    await histWarnBanner.first().waitFor({ state: 'visible', timeout: 15000 });
    H.assert(mock.stats.mcpRequests === mcpBeforeManualHist, '冷却期手动刷新历史 0 次微云 MCP 网络请求');
    await histWarnBanner.first().locator('button.banner-close').click();

    const optCloseBtn = optLimBanner.locator('button.banner-close[aria-label="关闭提示"]');
    H.assert((await optCloseBtn.count()) === 1, '设置页限流横幅有 aria-label=关闭提示 的关闭按钮');
    await optCloseBtn.click();

    await H.waitForCondition(async () => (await optPageB.locator('#overview .banner', { hasText: '190054' }).count()) === 0, {
      description: '设置页点击关闭后 overview 限流横幅消失',
      timeoutMs: 10000,
    });
    await H.waitForCondition(async () => (await H.sendBg(ctrlPageB, { type: 'state.get' })).sync.lastError === null, {
      description: '设置页关闭后后台 lastError 持久清空',
      timeoutMs: 10000,
    });
    const stAfterDismissB = await H.sendBg(ctrlPageB, { type: 'state.get' });
    H.assert(stAfterDismissB.sync.lastErrorKind === null, '设置页关闭后 lastErrorKind 也清空');
    H.assert(stAfterDismissB.sync.lastSyncAt === bLastSyncBefore, '关闭横幅不改变 lastSyncAt');

    // 关闭横幅后冷却标记仍在：再手动同步仍返回 paused 且 0 网络请求，横幅不复活。
    const mcpAfterDismiss = mock.stats.mcpRequests;
    const rRetryAfterDismiss = await H.sendBg(ctrlPageB, { type: 'sync.now' });
    H.assert(
      rRetryAfterDismiss.status === 'paused' && rRetryAfterDismiss.ok === false,
      '关闭横幅后冷却未结束时手动 sync.now 仍返回 paused: ' + JSON.stringify(rRetryAfterDismiss),
    );
    H.assert(mock.stats.mcpRequests === mcpAfterDismiss, '关闭横幅后冷却期内手动重试 0 次微云 MCP 请求');

    const stBeforeLimA = await H.sendBg(ctrlPageA, { type: 'state.get' });
    const aLastSyncBefore = stBeforeLimA.sync.lastSyncAt;
    H.assert(typeof aLastSyncBefore === 'number' && aLastSyncBefore > 0, '限流前 A 已有上次成功同步时间');

    mock.injectRateLimitFailures(3);
    const toolsBeforeLimA = sumToolCalls();
    const rLimA = await H.sendBg(ctrlPageA, { type: 'sync.now' });
    const toolsDeltaLimA = sumToolCalls() - toolsBeforeLimA;
    const remainingInjectedA = mock.getRateLimitFailuresRemaining();
    H.assert(rLimA && rLimA.status === 'error' && rLimA.message.includes('190054') && !rLimA.message.includes('type:business'), 'A 限流为干净友好 error');
    H.assert(toolsDeltaLimA >= 1 && toolsDeltaLimA <= 6, `A 限流工具请求总增量在 1..6，实测=${toolsDeltaLimA}`);
    H.assert(remainingInjectedA > 0, `A 注入 3 次同样首次即停（剩余=${remainingInjectedA}）`);
    mock.injectRateLimitFailures(0);
    const stAfterLimA = await H.sendBg(ctrlPageA, { type: 'state.get' });
    H.assert(stAfterLimA.sync.lastSyncAt === aLastSyncBefore && stAfterLimA.sync.lastErrorKind === 'rate-limited', 'A 限流不刷新 lastSyncAt 且 kind=rate-limited');

    const popupA = await H.openExtPage(profA.context, profA.extensionId, 'popup.html');
    extraPages.push(popupA);
    await popupA.bringToFront();
    await popupA.locator('.popup-stat-label', { hasText: '上次成功同步' }).first().waitFor({ state: 'visible', timeout: 15000 });
    H.assert((await popupA.locator('.popup-stat-label', { hasText: '上次成功同步' }).count()) === 1, '弹窗统计卡标签为「上次成功同步」');
    const popLimBanner = popupA.locator('.banner', { hasText: '190054' });
    await popLimBanner.first().waitFor({ state: 'visible', timeout: 15000 });
    H.assert((await popupA.locator('.banner', { hasText: '190054' }).count()) === 1, '弹窗含 190054 的横幅只有一处（底部不重复 notice）');
    H.assert((await popupA.locator('.banner-title', { hasText: '最近同步异常' }).count()) === 1, '弹窗「最近同步异常」横幅只有一处');
    H.assert(String(await popLimBanner.textContent()).includes('不影响上次成功同步时间'), '弹窗限流横幅含失败时间说明小字');
    const popCloseBtn = popLimBanner.locator('button.banner-close[aria-label="关闭提示"]');
    H.assert((await popCloseBtn.count()) === 1 && (await popCloseBtn.textContent()).trim() === '×', '弹窗关闭按钮存在且文本为 ×');
    await popCloseBtn.click();
    await H.waitForCondition(async () => (await popupA.locator('.banner', { hasText: '190054' }).count()) === 0, {
      description: '弹窗点击关闭后限流横幅立即消失',
      timeoutMs: 10000,
    });
    await H.waitForCondition(async () => (await H.sendBg(ctrlPageA, { type: 'state.get' })).sync.lastError === null, {
      description: '弹窗关闭后后台 lastError 持久清空',
      timeoutMs: 10000,
    });

    await optPageB.bringToFront();
    await H.sleep(5600);
    H.assert((await optPageB.locator('#overview .banner', { hasText: '190054' }).count()) === 0, '覆盖 5 秒轮询后设置页 overview 限流横幅未重新出现');
    H.assert((await popupA.locator('.banner', { hasText: '190054' }).count()) === 0, '弹窗限流横幅未重新出现');

    await popupA.bringToFront();
    await H.sleep(4600);
    H.assert((await popupA.locator('.banner', { hasText: '190054' }).count()) === 0, '覆盖 4 秒轮询后弹窗限流横幅未重新出现');
    H.assert((await optPageB.locator('#overview .banner', { hasText: '190054' }).count()) === 0, '设置页 overview 限流横幅仍未重新出现');

    const finalStA = await H.sendBg(ctrlPageA, { type: 'state.get' });
    const finalStB = await H.sendBg(ctrlPageB, { type: 'state.get' });
    H.assert(finalStA.sync.lastError === null && finalStB.sync.lastError === null, '最终 A/B 持久 lastError 均为 null');
    H.assert(finalStA.sync.lastSyncAt === aLastSyncBefore && finalStB.sync.lastSyncAt === bLastSyncBefore, '全流程 lastSyncAt 保持上次成功同步时间不变');

    summary.rateLimit = {
      B: { toolDelta: toolsDeltaLimB, mcpDelta: mcpDeltaLimB, remainingInjected: remainingInjectedB },
      A: { toolDelta: toolsDeltaLimA, remainingInjected: remainingInjectedA },
      lastSyncPreserved: true,
      bannersClosedAndPersisted: true,
    };
    logStep('场景 h 通过：限流停手、冷却 0 请求、lastSyncAt 不变、横幅关闭持久清除且不复活');
  } catch (err) {
    exitCode = 1;
    console.error('\n================ WEIYUN MOCK E2E FAILED ================');
    console.error(err && err.stack ? err.stack : err);
    console.error('mock.stats 摘要:', JSON.stringify({
      securityViolations: mock.stats.securityViolations,
      callsByToken: mock.stats.callsByToken,
      uploadCalls: mock.stats.uploadCalls,
      downloadGets: mock.stats.downloadGets,
    }));
    const allPages = extraPages.slice();
    for (const p of profiles) {
      for (const pg of p.context.pages()) allPages.push(pg);
    }

    const arts = await H.dumpFailureArtifacts({ pages: allPages, label: 'weiyun-fail', artifactDir: path.join(runRoot, 'artifacts') }).catch(() => []);
    if (arts.length) console.error('失败现场文件（稍后随临时目录清理）: ' + arts.join(', '));
    for (const pg of allPages.slice(0, 6)) {
      if (pg.isClosed()) continue;
      try {
        const txt = await pg.locator('body').innerText({ timeout: 3000 });
        console.error('--- page ' + pg.url() + ' 文本 ---\n' + txt.slice(0, 1500));
      } catch {
        // ignore
      }
    }
    console.error('======================================================\n');
  } finally {
    for (const p of profiles) {
      try {
        await p.close();
      } catch (e) {
        console.warn('[weiyun-e2e] 关闭 Chrome 警告:', String(e));
      }
    }
    try {
      await mock.close();
    } catch (e) {
      console.warn('[weiyun-e2e] 关闭 mock 警告:', String(e));
    }
    await H.removeDirWithRetry(runRoot, { retries: 8, delayMs: 600 });
  }

  summary.repoDirCleaned = !fs.existsSync(runRoot);
  summary.durationMs = Date.now() - startedAt;
  if (exitCode === 0 && !summary.repoDirCleaned) {
    exitCode = 1;
    console.error('临时目录未完全清理: ' + runRoot);
  }
  if (exitCode === 0) {
    console.log('\nWEIYUN MOCK E2E PASSED');
    console.log('SUMMARY ' + JSON.stringify(summary));
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('WEIYUN MOCK E2E 顶层未捕获异常:', err);
    process.exit(1);
  });
}

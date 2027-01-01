import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as H from './helpers.mjs';

const CONFLICT_UI = {
  cardSelector: ['article.conflict-card[data-conflict-id]'],
  customButtonName: /自定义编辑/,
  customTitleLabelRegex: /自定义标题/,
  submitButtonRegex: /提交解决方案并同步/,
  successTextRegex: /冲突已解决/,
};

function logStep(msg) {
  console.log('\n[local-e2e ' + new Date().toISOString().slice(11, 19) + '] ' + msg);
}

async function getBookmarkNodeById(page, id) {
  return page.evaluate(
    (nid) =>
      new Promise((resolve) => {
        chrome.bookmarks.get(nid, (arr) => {
          void chrome.runtime.lastError;
          if (arr && arr[0]) {
            resolve({ id: arr[0].id, title: arr[0].title, parentId: arr[0].parentId });
          } else {
            resolve(null);
          }
        });
      }),
    id,
  );
}

function findRepoMergeWithTitle(repoDir, expectedTitle) {
  const allCommits = H.readLocalCommits(repoDir);
  const candidates = allCommits.filter(
    (c) =>
      Array.isArray(c.parents) &&
      c.parents.length > 0 &&
      Array.isArray(c.resolutions) &&
      c.resolutions.length > 0,
  );
  for (const c of candidates) {
    const snapPath = path.join(repoDir, 'snapshots', c.treeHash + '.json');
    if (!fs.existsSync(snapPath)) continue;
    try {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const nodes = Object.values(snap.nodes || {});
      if (nodes.some((n) => n && n.title === expectedTitle)) return c;
    } catch {
      // try next commit
    }
  }
  return null;
}

async function main() {
  const startedAt = Date.now();
  if (!fs.existsSync(path.join(H.EXT_DIR, 'manifest.json'))) {
    throw new Error('未找到已构建扩展 ' + H.EXT_DIR + '，请先运行 npm run build');
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(H.EXT_DIR, 'manifest.json'), 'utf8'));
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  H.assert(!permissions.includes('nativeMessaging'), 'extension/dist/manifest.json 不得包含 nativeMessaging 权限');
  H.assert(!JSON.stringify(manifest).includes('nativeMessaging'), 'manifest 中不得出现 nativeMessaging');
  logStep('manifest 校验通过：无 nativeMessaging 权限（权限列表: ' + permissions.join(', ') + '）');

  const runRoot = H.makeRunRoot('local');
  const repoDir = path.join(runRoot, 'repo-local');
  const artifactDir = path.join(runRoot, 'artifacts');
  fs.mkdirSync(repoDir, { recursive: true });
  const docsUrl = 'https://example.com/docs';

  const profiles = [];
  const extraPages = [];
  let exitCode = 0;
  let c1 = 0;
  const summary = {};

  try {
    logStep('步骤 0：启动 Profile A / B（位于 .tmp-e2e 下），关闭自动同步并清空初始书签');
    const profA = await H.launchChromeProfile({
      name: 'A',
      userDataDir: path.join(runRoot, 'profiles', 'A'),
    });
    profiles.push(profA);
    const pageA = await H.prepareCleanProfile(profA, '账号A');

    const profB = await H.launchChromeProfile({
      name: 'B',
      userDataDir: path.join(runRoot, 'profiles', 'B'),
    });
    profiles.push(profB);
    const pageB = await H.prepareCleanProfile(profB, '账号B');

    logStep('步骤 1：A、B 分别通过 options 真实 UI 按钮选择同一个本地文件夹');
    const stA0 = await H.selectLocalRepoFolderViaUi(profA, pageA, repoDir);
    H.assert(stA0.settings.localRepoDir && stA0.settings.localRepoId, 'A 绑定设置已写入');
    H.assert(stA0.env.folderPermission === 'granted', 'A 本地文件夹权限 granted');
    logStep('A 已绑定本地目录：localRepoDir=' + stA0.settings.localRepoDir + ' repoId=' + stA0.settings.localRepoId);

    const stB0 = await H.selectLocalRepoFolderViaUi(profB, pageB, repoDir);
    H.assert(stB0.settings.localRepoId === stA0.settings.localRepoId, 'B 与 A 绑定到同一 repoId');
    H.assert(stB0.env.folderPermission === 'granted', 'B 本地文件夹权限 granted');
    await H.updateSettings(pageA, { autoSync: false });
    await H.updateSettings(pageB, { autoSync: false });

    for (const sub of ['commits', 'snapshots', 'refs']) {
      const p = path.join(repoDir, sub);
      H.assert(fs.existsSync(p) && fs.statSync(p).isDirectory(), '本地仓库子目录存在: ' + sub);
    }
    const formatPath = path.join(repoDir, 'format.json');
    H.assert(fs.existsSync(formatPath), '仓库 format.json 已生成');
    const fmt = JSON.parse(fs.readFileSync(formatPath, 'utf8'));
    H.assert(fmt.magic === 'bookmark-sync-repo' && fmt.version === 1 && Boolean(fmt.repoId), 'format.json 内容正确');
    H.assert(stA0.settings.localRepoId === fmt.repoId, '绑定 repoId 与 format.json repoId 一致');

    const aTempSeeds = [];
    for (let k = 0; k < 4; k++) {
      const s = await H.createBookmark(pageA, { title: 'A-tmp-seed-' + k, url: 'https://tmp-seed.invalid/' + k });
      aTempSeeds.push(s);
    }
    for (const s of aTempSeeds) {
      await H.removeBookmark(pageA, s.id);
    }

    const folderA = await H.createFolder(pageA, { title: '技术资料' });
    const bmA = await H.createBookmark(pageA, {
      parentId: folderA.id,
      title: '示例站点',
      url: docsUrl,
    });
    await H.sleep(400);

    const rA1 = await H.syncFirstPush(pageA);
    logStep('A 首次同步报告: status=' + rA1.status + ' ok=' + rA1.ok + ' msg=' + rA1.message);
    H.assert(rA1 && rA1.ok === true && (rA1.status === 'pushed' || rA1.status === 'ok'), 'A 首次推送成功: ' + JSON.stringify(rA1));
    H.assert(H.countFilesInDir(path.join(repoDir, 'commits'), '.json') >= 1, 'commits 至少 1 个文件');
    H.assert(H.countFilesInDir(path.join(repoDir, 'refs'), '') >= 1, 'refs 至少 1 个文件');
    c1 = H.countFilesInDir(path.join(repoDir, 'commits'), '.json');

    const rB1 = await H.syncFreshProfileFromRemote(pageB, 'remote-wins');
    H.assert(rB1 && rB1.status !== 'conflict' && rB1.status !== 'error' && rB1.ok !== false, 'B 首次拉取无冲突: ' + JSON.stringify(rB1));

    await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageB, docsUrl)).length === 1, {
      description: 'B 本地出现同步来的示例书签',
    });
    const bDocs = (await H.findBookmarksByUrl(pageB, docsUrl))[0];
    const aDocs = (await H.findBookmarksByUrl(pageA, docsUrl))[0];
    H.assert(bDocs && aDocs, 'A、B 均找到示例书签');
    const bParent = await getBookmarkNodeById(pageB, bDocs.parentId);
    H.assert(bParent && bParent.title === '技术资料', 'B 书签父目录为技术资料: ' + JSON.stringify(bParent));
    H.assert(bDocs.id !== aDocs.id && bDocs.id !== bmA.id, `A/B Chrome 书签 ID 不同 (A=${aDocs.id}, B=${bDocs.id})`);
    summary.docsChromeIds = { A: aDocs.id, B: bDocs.id };
    summary.initialCommitsC1 = c1;
    logStep(`步骤 1 通过（A chromeId=${aDocs.id}, B chromeId=${bDocs.id}, commits=${c1}）`);

    logStep('步骤 2：B 删除书签并推送，A 未改动 -> A 自动删除且保留目录、无冲突、无回显');
    await H.removeBookmark(pageB, bDocs.id);
    await H.sleep(350);
    const rB2 = await H.syncNow(pageB);
    H.assert(rB2 && rB2.status !== 'conflict' && rB2.status !== 'error' && rB2.ok !== false, 'B 删除后推送成功: ' + JSON.stringify(rB2));
    const aStillHas = await H.findBookmarksByUrl(pageA, docsUrl);
    H.assert(aStillHas.length === 1, 'A 在同步前仍保留该书签');

    const rA2 = await H.syncNow(pageA);
    H.assert(rA2 && rA2.status !== 'conflict' && rA2.ok !== false, 'A 拉取删除不应冲突: ' + JSON.stringify(rA2));
    await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageA, docsUrl)).length === 0, {
      description: 'A 本地示例书签被自动删除',
    });
    H.assert((await H.findBookmarksByUrl(pageA, docsUrl)).length === 0, 'A 中示例书签数量为 0');
    H.assert((await H.findBookmarkByTitle(pageA, '技术资料')).length >= 1, 'A 中技术资料文件夹仍存在');
    H.assert((await H.findBookmarkByTitle(pageB, '技术资料')).length >= 1, 'B 中技术资料文件夹仍存在');
    H.assert((await H.getConflictsCount(pageA)) === 0, 'A 冲突列表为 0');

    await H.syncNow(pageB);
    const commitsDir = path.join(repoDir, 'commits');
    await H.syncNow(pageA);
    const countBeforeIdle = H.countFilesInDir(commitsDir, '.json');
    await H.sleep(3000);
    const rAIdle = await H.syncNow(pageA);
    const rBIdle = await H.syncNow(pageB);
    H.assert(rAIdle.status !== 'conflict' && rBIdle.status !== 'conflict', '静置后重复同步无冲突');
    const countAfterIdle = H.countFilesInDir(commitsDir, '.json');
    H.assert(countAfterIdle === countBeforeIdle, `静置重复同步 commits 不增长 (${countBeforeIdle} -> ${countAfterIdle})`);
    logStep('步骤 2 通过（无回显，commits=' + countAfterIdle + '）');

    logStep('步骤 3：并发改标题冲突 -> B 冲突页 DOM 自定义解决 -> A/C 直接拿到统一结果');
    const sharedUrl = 'https://shared.example.com/page';
    await H.createBookmark(pageA, { title: '原始共享标题', url: sharedUrl });
    await H.sleep(350);
    const rA3base = await H.syncNow(pageA);
    H.assert(rA3base.status !== 'conflict' && rA3base.ok !== false, '共享书签基线 A 推送成功');
    const rB3base = await H.syncNow(pageB);
    H.assert(rB3base.status !== 'conflict' && rB3base.ok !== false, '共享书签基线 B 拉取成功');
    await H.waitForCondition(async () => {
      const found = await H.findBookmarksByUrl(pageB, sharedUrl);
      return found.length === 1 && found[0].title === '原始共享标题';
    }, { description: 'B 拉取到共享书签共同基线' });

    const aShared = (await H.findBookmarksByUrl(pageA, sharedUrl))[0];
    const bShared = (await H.findBookmarksByUrl(pageB, sharedUrl))[0];
    await H.renameBookmark(pageA, aShared.id, 'A的修改标题');
    await H.renameBookmark(pageB, bShared.id, 'B的修改标题');
    await H.sleep(400);

    const rApush = await H.syncNow(pageA);
    H.assert(rApush && rApush.status !== 'conflict' && rApush.ok !== false, 'A 并发修改先推上远端: ' + JSON.stringify(rApush));
    const rBconf = await H.syncNow(pageB);
    H.assert(rBconf && rBconf.status === 'conflict', 'B 拉取进入 conflict: ' + JSON.stringify(rBconf));
    const bLocalInConflict = (await H.findBookmarksByUrl(pageB, sharedUrl))[0];
    H.assert(bLocalInConflict && bLocalInConflict.title === 'B的修改标题', '未决冲突不覆盖 B 本地标题');
    H.assert((await H.getConflictsCount(pageB)) > 0, 'B conflicts.get 有未决冲突');

    const pageBConf = await H.openExtPage(profB.context, profB.extensionId, 'conflicts.html');
    extraPages.push(pageBConf);
    const domRes = await H.resolveConflictsViaDom({
      page: pageBConf,
      controlPage: pageB,
      ui: CONFLICT_UI,
      expectedText: ['原始共享标题', 'A的修改标题', 'B的修改标题'],
      customTitle: '统一解决标题R',
      artifactDir,
      timeoutMs: 60000,
    });
    H.assert(domRes && domRes.method === 'custom', '冲突通过自定义编辑 DOM 解决: ' + JSON.stringify(domRes));
    H.assert(domRes.resolvedTitle === '统一解决标题R', '自定义解决标题为 统一解决标题R');
    H.assert(domRes.sawSuccessText, '冲突页显示包含「冲突已解决」的成功标题');
    logStep('冲突页 DOM 提交完成（method=' + domRes.method + '，R=' + domRes.resolvedTitle + '）');

    H.assert((await H.getConflictsCount(pageB)) === 0, '解决后 B conflicts 为 0');
    await H.waitForCondition(async () => {
      const list = await H.findBookmarksByUrl(pageB, sharedUrl);
      return list.length === 1 && list[0].title === '统一解决标题R';
    }, { description: 'B 本地标题变为 统一解决标题R' });

    const mergeCommit = findRepoMergeWithTitle(repoDir, '统一解决标题R');
    H.assert(mergeCommit, '磁盘 commits 中存在含 resolutions 且快照标题为统一解决标题R 的合并 commit');
    summary.mergeCommitId = mergeCommit.id;
    summary.mergeResolutionsCount = mergeCommit.resolutions.length;
    logStep('已验证磁盘合并 commit: ' + mergeCommit.id + ', resolutions=' + mergeCommit.resolutions.length);

    const rA3pull = await H.syncNow(pageA);
    H.assert(rA3pull && rA3pull.status !== 'conflict' && rA3pull.ok !== false, 'A 拉取解决结果不冲突');
    await H.waitForCondition(async () => {
      const list = await H.findBookmarksByUrl(pageA, sharedUrl);
      return list.length === 1 && list[0].title === '统一解决标题R';
    }, { description: 'A 本地标题变为 统一解决标题R' });
    H.assert((await H.getConflictsCount(pageA)) === 0, 'A 冲突数为 0');

    logStep('启动全新 Profile C 通过真实 UI 选择同一目录，应直接拿到统一结果且不冲突');
    const profC = await H.launchChromeProfile({
      name: 'C',
      userDataDir: path.join(runRoot, 'profiles', 'C'),
    });
    profiles.push(profC);
    const pageC = await H.prepareCleanProfile(profC, '账号C');
    await H.selectLocalRepoFolderViaUi(profC, pageC, repoDir);
    const rC0 = await H.syncFreshProfileFromRemote(pageC, 'remote-wins');
    H.assert(rC0 && rC0.status !== 'conflict' && rC0.status !== 'error' && rC0.ok !== false, 'C 首次同步不冲突: ' + JSON.stringify(rC0));
    await H.waitForCondition(async () => {
      const list = await H.findBookmarksByUrl(pageC, sharedUrl);
      return list.length === 1 && list[0].title === '统一解决标题R';
    }, { description: 'C 直接拿到解决后标题 统一解决标题R' });
    H.assert((await H.getConflictsCount(pageC)) === 0, 'C 冲突数为 0');
    const cShared = (await H.findBookmarksByUrl(pageC, sharedUrl))[0];
    const aSharedNow = (await H.findBookmarksByUrl(pageA, sharedUrl))[0];
    H.assert(cShared.id !== aSharedNow.id, 'C 与 A 的 sharedUrl Chrome 书签 ID 不同 (' + cShared.id + ' vs ' + aSharedNow.id + ')');
    summary.sharedChromeIds = { A: aSharedNow.id, B: bShared.id, C: cShared.id };

    await H.syncNow(pageA);
    await H.syncNow(pageB);
    await H.syncNow(pageC);
    const cBeforeConverge = H.countFilesInDir(commitsDir, '.json');
    const rAconv = await H.syncNow(pageA);
    const rBconv = await H.syncNow(pageB);
    const rCconv = await H.syncNow(pageC);
    H.assert(rAconv.status !== 'conflict' && rBconv.status !== 'conflict' && rCconv.status !== 'conflict', '三方重复同步均无冲突');
    const cAfterConverge = H.countFilesInDir(commitsDir, '.json');
    H.assert(cAfterConverge === cBeforeConverge, `三方收敛后 commit 数不增长 (${cBeforeConverge} -> ${cAfterConverge})`);
    logStep('步骤 3 通过');

    logStep('步骤 4：修改 vs 删除冲突 -> conflicts.resolve API (ours) 闭环');
    const mdUrl = 'https://mod-del.example.com/x';
    const aMdCreated = await H.createBookmark(pageA, { title: '将被改的条目', url: mdUrl });
    await H.sleep(350);
    const rA4base = await H.syncNow(pageA);
    H.assert(rA4base.status !== 'conflict' && rA4base.ok !== false, '步骤4基线 A 推送无冲突');
    const rB4base = await H.syncNow(pageB);
    H.assert(rB4base.status !== 'conflict' && rB4base.ok !== false, '步骤4基线 B 拉取无冲突');
    await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageB, mdUrl)).length === 1, {
      description: 'B 拿到将被改的条目基线',
    });

    const bMd = (await H.findBookmarksByUrl(pageB, mdUrl))[0];
    await H.removeBookmark(pageB, bMd.id);
    await H.sleep(350);
    const rBdel = await H.syncNow(pageB);
    H.assert(rBdel.status !== 'conflict' && rBdel.ok !== false, 'B 删除推送不冲突: ' + JSON.stringify(rBdel));

    await H.renameBookmark(pageA, aMdCreated.id, 'A保留了修改');
    await H.sleep(400);
    const rAmoddel = await H.syncNow(pageA);
    H.assert(rAmoddel.status === 'conflict', 'A 修改对删除产生冲突: ' + JSON.stringify(rAmoddel));

    const cgA = await H.sendBg(pageA, { type: 'conflicts.get' });
    const listA = extractConflictsSafe(cgA);
    const mdConflict =
      listA.find(
        (c) =>
          (c.ours && c.ours.node && c.ours.node.url === mdUrl) ||
          (c.theirs && c.theirs.node && c.theirs.node.url === mdUrl) ||
          (c.base && c.base.node && c.base.node.url === mdUrl),
      ) || listA[0];
    H.assert(mdConflict && mdConflict.id, '在 A conflicts.get 中找到修改/删除冲突');

    const rResolveMd = await H.sendBg(pageA, {
      type: 'conflicts.resolve',
      decisions: { [mdConflict.id]: { type: 'ours' } },
    });
    H.assert(
      rResolveMd && rResolveMd.status !== 'conflict' && rResolveMd.status !== 'error' && rResolveMd.ok !== false,
      'conflicts.resolve 返回正常: ' + JSON.stringify(rResolveMd),
    );
    await H.waitForCondition(async () => (await H.getConflictsCount(pageA)) === 0, { description: 'A 冲突清空' });

    const rBafterMd = await H.syncNow(pageB);
    H.assert(rBafterMd.status !== 'conflict' && rBafterMd.ok !== false, 'B 同步修改方胜利结果不冲突: ' + JSON.stringify(rBafterMd));
    await H.waitForCondition(
      async () => {
        const found = await H.findBookmarksByUrl(pageB, mdUrl);
        return found.length === 1 && found[0].title === 'A保留了修改';
      },
      { description: 'B 本地重新出现该书签且标题为 A保留了修改' },
    );
    logStep('步骤 4 通过');

    logStep('步骤 5：profile.detectAccount 与 profileLabel 消息冒烟');
    const det = await H.sendBg(pageB, { type: 'profile.detectAccount' });
    H.assert(det && typeof det === 'object', 'profile.detectAccount 返回对象');
    H.assert(Object.prototype.hasOwnProperty.call(det, 'profileLabel') && typeof det.profileLabel === 'string' && det.profileLabel.length > 0, '返回非空 profileLabel');
    H.assert(Object.prototype.hasOwnProperty.call(det, 'applied') && typeof det.applied === 'boolean', '返回布尔 applied');
    H.assert(Object.prototype.hasOwnProperty.call(det, 'email'), '返回 email 字段');
    H.assert(det.applied === false && det.email === null, '测试 Profile 未登录 Google 时 applied=false 且 email=null: ' + JSON.stringify(det));
    const stBafterDet = await H.sendBg(pageB, { type: 'state.get' });
    H.assert(stBafterDet.settings && typeof stBafterDet.settings.profileLabel === 'string', 'state.get settings.profileLabel 正常');
    summary.detectAccount = det;
    logStep('步骤 5 通过: ' + JSON.stringify(det));

    logStep('步骤 6：Profile D 未选任何文件夹句柄时的同步保护（不丢本地书签、不报“桥接器”）');
    const profD = await H.launchChromeProfile({
      name: 'D',
      userDataDir: path.join(runRoot, 'profiles', 'D'),
    });
    profiles.push(profD);
    const pageD = await H.prepareCleanProfile(profD, '账号D');
    const dUrl = 'https://profile-d.example.com/keep';
    await H.createBookmark(pageD, { title: 'D本地保护书签', url: dUrl });
    await H.sleep(400);

    const remoteIdsBeforeD = H.readLocalCommits(repoDir).map((c) => c.id).sort();

    const rD1 = await H.syncNow(pageD);
    H.assert(rD1 && typeof rD1 === 'object', 'D 未配置目录 syncNow 返回报告对象而非崩溃');
    H.assert(rD1.status === 'not-configured' || rD1.status === 'error', 'D 空 localRepoDir 返回 not-configured/error: ' + JSON.stringify(rD1));
    H.assert(typeof rD1.message === 'string' && rD1.message.length > 0 && !rD1.message.includes('桥接器'), 'D1 中文提示且不含桥接器字样: ' + rD1.message);
    logStep('D1 (localRepoDir 为空) 返回: status=' + rD1.status + ' message=' + rD1.message);

    await H.updateSettings(pageD, {
      backendType: 'local-file',
      localRepoDir: '未选择句柄的保护路径',
      localRepoId: null,
      autoSync: false,
    });
    const rD2 = await H.syncNow(pageD);
    H.assert(rD2 && typeof rD2 === 'object', 'D 有路径名但无句柄 syncNow 返回报告对象');
    H.assert(rD2.status === 'not-configured' || rD2.status === 'error', 'D 无句柄返回 not-configured/error: ' + JSON.stringify(rD2));
    H.assert(typeof rD2.message === 'string' && rD2.message.length > 0 && !rD2.message.includes('桥接器'), 'D2 中文提示且不含桥接器字样: ' + rD2.message);
    logStep('D2 (localRepoDir 非空但无句柄) 返回: status=' + rD2.status + ' message=' + rD2.message);

    H.assert((await H.findBookmarksByUrl(pageD, dUrl)).length === 1, 'Profile D 本地保护书签未丢失');
    const stD = await H.sendBg(pageD, { type: 'state.get' });
    H.assert(stD && stD.settings, 'Profile D 后台仍正常工作');
    const remoteIdsAfterD = H.readLocalCommits(repoDir).map((c) => c.id).sort();
    H.assert(JSON.stringify(remoteIdsBeforeD) === JSON.stringify(remoteIdsAfterD), 'D 的无句柄同步未改动远端本地仓库 commits');
    logStep('步骤 6 通过');

    H.assert(H.extractConflicts(await H.sendBg(pageA, { type: 'conflicts.get' })).length === 0, '结束时 A 无残留冲突');
    H.assert((await H.getConflictsCount(pageB)) === 0, '结束时 B 无残留冲突');
  } catch (err) {
    exitCode = 1;
    console.error('\n================ LOCAL E2E FAILED ================');
    console.error(err && err.stack ? err.stack : err);
    const allPages = extraPages.slice();
    for (const p of profiles) {
      for (const pg of p.context.pages()) allPages.push(pg);
    }
    const saved = await H.dumpFailureArtifacts({ pages: allPages, label: 'local-e2e-failure', artifactDir }).catch(() => []);
    if (saved.length) console.error('失败现场截图/HTML（随临时目录一并清理，关键文本见日志）:\n' + saved.join('\n'));
    for (const pg of allPages.slice(0, 6)) {
      if (pg.isClosed()) continue;
      try {
        const txt = await pg.locator('body').innerText({ timeout: 3000 });
        console.error('--- page ' + pg.url() + ' 文本摘要 ---\n' + txt.slice(0, 1500));
      } catch {
        // ignore
      }
    }
    console.error('===============================================\n');
  } finally {
    for (const p of profiles) {
      try {
        await p.close();
      } catch (e) {
        console.warn('[local-e2e] 关闭 Chrome 警告:', String(e && e.message ? e.message : e));
      }
    }
    await H.removeDirWithRetry(runRoot, { retries: 8, delayMs: 600 });
  }

  summary.repoDirCleaned = !fs.existsSync(runRoot);
  summary.durationMs = Date.now() - startedAt;
  if (exitCode === 0 && !summary.repoDirCleaned) {
    exitCode = 1;
    console.error('临时目录未能完全清理: ' + runRoot);
  }
  if (exitCode === 0) {
    console.log('\nLOCAL E2E PASSED');
    console.log('SUMMARY ' + JSON.stringify(summary));
  }
  process.exit(exitCode);
}

function extractConflictsSafe(data) {
  return H.extractConflicts(data);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('LOCAL E2E 顶层未捕获异常:', err);
    process.exit(1);
  });
}

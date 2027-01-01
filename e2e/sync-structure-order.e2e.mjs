import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as H from './helpers.mjs';

const summary = {};

function logStep(msg) {
  console.log('\n[structure-e2e ' + new Date().toISOString().slice(11, 19) + '] ' + msg);
}

function logInfo(msg) {
  console.log('[structure-e2e] ' + msg);
}

function sameIdSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

async function snapshotStructure(page) {
  return page.evaluate(async () => {
    const tree = await chrome.bookmarks.getTree();
    const top = (tree[0] && tree[0].children) || [];
    const isSkipped = (n) =>
      !n ||
      n.folderType === 'managed' ||
      (n.unmodifiable !== undefined && n.unmodifiable !== null && n.unmodifiable !== '');
    const convert = (n) => {
      if (n.url !== undefined) return { title: n.title, url: n.url };
      return {
        title: n.title,
        children: (n.children || []).filter((c) => !isSkipped(c)).map(convert),
      };
    };
    const barRoot =
      top.find((r) => r && r.folderType === 'bookmarks-bar') || top.find((r) => r && !isSkipped(r)) || null;
    const otherRoot =
      top.find((r) => r && r.folderType === 'other') || top.find((r) => r && r !== barRoot && !isSkipped(r)) || null;
    return {
      bar: barRoot ? (barRoot.children || []).filter((n) => !isSkipped(n)).map(convert) : [],
      other: otherRoot ? (otherRoot.children || []).filter((n) => !isSkipped(n)).map(convert) : [],
    };
  });
}

function assertStructEq(actual, expected, label) {
  const a = JSON.parse(JSON.stringify(actual));
  const b = JSON.parse(JSON.stringify(expected));
  try {
    assert.deepStrictEqual(a, b);
  } catch (err) {
    console.error('\n========== 快照结构不一致: ' + label + ' ==========');
    console.error('--- 实际 A ---\n' + JSON.stringify(a, null, 2));
    console.error('--- 期望/对方 B ---\n' + JSON.stringify(b, null, 2));
    console.error('==================================================\n');
    throw new Error(`${label}: 快照层级/标题/顺序不一致 (${String(err && err.message ? err.message : err).split('\n')[0]})`);
  }
}

function snapFolder(parentArr, title, label = '') {
  const matches = (parentArr || []).filter((x) => x && x.url === undefined && x.title === title);
  H.assert(
    matches.length === 1,
    `${label} 快照中文件夹「${title}」期望恰好 1 个，实际 ${matches.length} 个；同级项=` +
      JSON.stringify((parentArr || []).map((x) => ({ t: x.title, u: x.url }))),
  );
  return matches[0];
}

async function inspectChrome(page) {
  const raw = await page.evaluate(async () => {
    const tree = await chrome.bookmarks.getTree();
    const top = (tree[0] && tree[0].children) || [];
    const roots = [];
    const flat = [];
    for (const r of top) {
      if (!r || r.folderType === 'managed' || r.unmodifiable) continue;
      const rRec = { id: r.id, title: r.title || '', isRoot: true, folderType: r.folderType || null, parentId: null };
      roots.push(rRec);
      const walk = (n, parentId, orderInParent) => {
        const rec = {
          id: n.id,
          parentId,
          title: n.title || '',
          ...(n.url !== undefined ? { url: n.url } : {}),
          isFolder: n.url === undefined,
          orderInParent,
        };
        flat.push(rec);
        const kids = n.children || [];
        for (let i = 0; i < kids.length; i++) walk(kids[i], n.id, i);
      };
      const kids = r.children || [];
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (c && c.folderType === 'managed') continue;
        if (c && c.unmodifiable !== undefined && c.unmodifiable !== null && c.unmodifiable !== '') continue;
        walk(c, r.id, i);
      }
    }
    return { roots, flat };
  });
  const byId = {};
  for (const r of raw.roots) byId[r.id] = r;
  for (const n of raw.flat) byId[n.id] = n;
  const barRoot = raw.roots.find((r) => r.folderType === 'bookmarks-bar') || raw.roots[0] || null;
  const otherRoot =
    raw.roots.find((r) => r.folderType === 'other') || raw.roots.find((r) => barRoot && r.id !== barRoot.id) || null;
  const kids = (pid) =>
    raw.flat.filter((n) => n.parentId === pid).sort((a, b) => a.orderInParent - b.orderInParent);
  const byUrl = (u) => raw.flat.filter((n) => n.url === u);
  const chainTitles = (id) => {
    const out = [];
    let cur = byId[id];
    let guard = 0;
    while (cur && !cur.isRoot && guard++ < 100) {
      out.unshift(cur.title);
      cur = cur.parentId && byId[cur.parentId] ? byId[cur.parentId] : null;
    }
    return out;
  };
  return {
    roots: raw.roots,
    flat: raw.flat,
    byId,
    barRootId: barRoot ? barRoot.id : null,
    otherRootId: otherRoot ? otherRoot.id : null,
    kids,
    byUrl,
    chainTitles,
  };
}

async function resolveFolderByTitles(page, rootId, titlePath) {
  let cur = rootId;
  for (const title of titlePath) {
    const kids = await page.evaluate((pid) => chrome.bookmarks.getChildren(pid), cur);
    const folders = kids.filter((k) => k && k.url === undefined && k.title === title);
    H.assert(
      folders.length === 1,
      `目录路径解析失败：父 ${cur} 下文件夹「${title}」期望 1 个实际 ${folders.length} 个`,
    );
    cur = folders[0].id;
  }
  return cur;
}

async function getChildList(page, parentId) {
  return page.evaluate(async (pid) => {
    const kids = await chrome.bookmarks.getChildren(pid);
    return kids.map((k) => ({ id: k.id, title: k.title, url: k.url }));
  }, parentId);
}

async function moveNodeToDesiredIndex(page, id, targetParentId, desiredPostIndex) {
  return page.evaluate(
    async ({ nodeId, parentId, desired }) => {
      const cur = await chrome.bookmarks.getChildren(parentId);
      const preLen = cur.length;
      const curIdx = cur.findIndex((n) => n.id === nodeId);
      let post = Math.trunc(desired);
      post = Math.max(0, Math.min(post, curIdx >= 0 ? preLen - 1 : preLen));
      const apiIndex = curIdx >= 0 ? (post > curIdx ? post + 1 : post) : post;
      await chrome.bookmarks.move(nodeId, { parentId, index: apiIndex });
      const after = await chrome.bookmarks.getChildren(parentId);
      const afterIds = after.map((n) => n.id);
      if (afterIds[post] !== nodeId) {
        throw new Error(
          `move 后本地位置校验失败: 期望 index ${post} 为 ${nodeId}，实际顺序 ${afterIds.join(',')} (curIdx=${curIdx}, apiIndex=${apiIndex})`,
        );
      }
      return { curIdx, apiIndex, post, afterIds };
    },
    { nodeId: id, parentId: targetParentId, desired: desiredPostIndex },
  );
}

async function moveNodeBefore(page, nodeId, targetParentId, beforeNodeId) {
  const kids = await getChildList(page, targetParentId);
  const without = kids.map((k) => k.id).filter((x) => x !== nodeId);
  const pos = without.indexOf(beforeNodeId);
  H.assert(pos >= 0, `moveNodeBefore 找不到参照节点 ${beforeNodeId}`);
  return moveNodeToDesiredIndex(page, nodeId, targetParentId, pos);
}

async function waitIdle(page, timeoutMs = 60000) {
  await H.waitForCondition(
    async () => {
      const st = await H.sendBg(page, { type: 'state.get' });
      return st && st.sync && st.sync.inProgress === false ? true : false;
    },
    { timeoutMs, intervalMs: 400, description: '后台同步空闲' },
  );
}

async function ensureAutoSyncOff(page) {
  await H.updateSettings(page, { autoSync: false });
  const st = await H.sendBg(page, { type: 'state.get' });
  H.assert(st.settings && st.settings.autoSync === false, 'settings.autoSync 确认为 false');
  return st;
}

async function bindLocalChecked(prof, page, repoDir, expectedRepoId = null) {
  const st = await H.selectLocalRepoFolderViaUi(prof, page, repoDir);
  H.assert(st && st.settings && st.settings.localRepoDir, '绑定后 localRepoDir 非空');
  H.assert(st.settings.localRepoId && typeof st.settings.localRepoId === 'string', '绑定后 localRepoId 非空');
  if (expectedRepoId) {
    H.assert(
      st.settings.localRepoId === expectedRepoId,
      `两边 localRepoId 相同 (期望 ${expectedRepoId}，实际 ${st.settings.localRepoId})`,
    );
  }
  H.assert(
    st.env && st.env.folderPermission === 'granted',
    '绑定 env.folderPermission === granted: ' + JSON.stringify(st.env),
  );
  await H.updateSettings(page, { autoSync: false });
  await waitIdle(page);
  const st2 = await H.sendBg(page, { type: 'state.get' });
  H.assert(st2.settings.autoSync === false, '绑定后 autoSync 保持 false');
  H.assert(st2.settings.localRepoId === st.settings.localRepoId, 'localRepoId 保持稳定');
  H.assert(st2.env.folderPermission === 'granted', 'waitIdle 后 folderPermission 仍 granted');
  return st2;
}

async function assertCleanReport(report, label, allowedStatuses = null) {
  H.assert(report && typeof report === 'object', `${label}: 返回报告对象`);
  H.assert(
    report.ok !== false && report.status !== 'error' && report.status !== 'not-configured',
    `${label}: 报告非失败: ${JSON.stringify(report)}`,
  );
  if (allowedStatuses) {
    H.assert(
      allowedStatuses.includes(report.status),
      `${label}: status 应为 ${allowedStatuses.join('/')}，实际 ${report.status} (${report.message})`,
    );
  }
}

function countRepoCommits(repoDir) {
  return H.countFilesInDir(path.join(repoDir, 'commits'), '.json');
}

async function resolveAllConflictsViaApi(page, type, label) {
  for (let round = 0; round < 8; round++) {
    const cg = await H.sendBg(page, { type: 'conflicts.get' });
    const list = H.extractConflicts(cg);
    if (list.length === 0) return;
    const decisions = {};
    for (const c of list) decisions[c.id] = { type };
    const rr = await H.sendBg(page, { type: 'conflicts.resolve', decisions });
    await assertCleanReport(rr, `${label} conflicts.resolve(round ${round + 1})`);
    await H.sleep(300);
  }
  H.assert((await H.getConflictsCount(page)) === 0, `${label}: 冲突多轮后仍清空失败`);
}

async function convergePair(pageA, pageB, repoDir, label, opts = {}) {
  const allowConflict = Boolean(opts.allowConflict);
  const resolveType = opts.resolveType || 'theirs';
  let converged = false;
  for (let round = 1; round <= 10; round++) {
    const rA = await H.syncNow(pageA);
    H.assert(rA && rA.ok !== false && rA.status !== 'error', `${label} round ${round} A syncNow 失败: ${JSON.stringify(rA)}`);
    if (rA.status === 'conflict') {
      H.assert(allowConflict, `${label} round ${round} A 意外进入 conflict: ${JSON.stringify(rA)}`);
      await resolveAllConflictsViaApi(pageA, resolveType, `${label} A`);
      await H.syncNow(pageA);
    }
    const rB = await H.syncNow(pageB);
    H.assert(rB && rB.ok !== false && rB.status !== 'error', `${label} round ${round} B syncNow 失败: ${JSON.stringify(rB)}`);
    if (rB.status === 'conflict') {
      H.assert(allowConflict, `${label} round ${round} B 意外进入 conflict: ${JSON.stringify(rB)}`);
      await resolveAllConflictsViaApi(pageB, resolveType, `${label} B`);
      await H.syncNow(pageB);
    }
    await H.sleep(300);
    const [sA, sB, stA, stB] = await Promise.all([
      snapshotStructure(pageA),
      snapshotStructure(pageB),
      H.sendBg(pageA, { type: 'state.get' }),
      H.sendBg(pageB, { type: 'state.get' }),
    ]);
    const snapSame = JSON.stringify(sA) === JSON.stringify(sB);
    const baseSame = sameIdSet(stA.branch.baseCommitIds, stB.branch.baseCommitIds);
    if (snapSame && baseSame) {
      converged = true;
      logInfo(`${label} 第 ${round} 轮收敛（snapshot 相等且 baseCommitIds 相同: ${stA.branch.baseCommitIds.join(',').slice(0, 16)}…）`);
      break;
    }
    logInfo(
      `${label} 第 ${round} 轮尚未收敛: snapSame=${snapSame} baseSame=${baseSame} AStatus=${rA.status} BStatus=${rB.status}`,
    );
  }
  H.assert(converged, `${label}: 10 轮内未收敛`);
  assertStructEq(await snapshotStructure(pageA), await snapshotStructure(pageB), `${label} 收敛后快照相等`);

  const c0 = countRepoCommits(repoDir);
  for (let k = 0; k < 2; k++) {
    const ra = await H.syncNow(pageA);
    const rb = await H.syncNow(pageB);
    H.assert(ra.status !== 'conflict' && rb.status !== 'conflict', `${label} 静置重同步不冲突`);
    H.assert(ra.ok !== false && rb.ok !== false && ra.status !== 'error' && rb.status !== 'error', `${label} 静置重同步无错`);
  }
  const c1 = countRepoCommits(repoDir);
  H.assert(c1 === c0, `${label}: 收敛后连续各 syncNow 两次 commits 数不增长 (${c0} -> ${c1})`);
  assertStructEq(await snapshotStructure(pageA), await snapshotStructure(pageB), `${label} 幂等重同步后快照仍相等`);
  return c1;
}

async function assertRepoUiButtons(pageA) {
  await pageA.bringToFront().catch(() => {});
  await pageA.evaluate(() => {
    location.hash = '#repo';
  });
  await H.sleep(500);

  const tab = pageA.getByRole('tab', { name: '本地文件夹仓库' }).first();
  if (await tab.count()) {
    const sel = await tab.getAttribute('aria-selected');
    if (sel !== 'true') {
      await tab.click({ timeout: 10000 }).catch(() => {});
      await H.sleep(300);
    }
  }

  await H.waitForCondition(
    async () =>
      pageA.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const pick = btns.find((b) => {
          const t = (b.textContent || '').trim();
          return t.includes('重新选择文件夹') || t.includes('选择本地仓库文件夹');
        });
        const inspect = btns.find((b) => {
          const t = (b.textContent || '').trim();
          return t.includes('检查') && t.includes('仓库状态');
        });
        const clear = btns.find((b) => (b.textContent || '').includes('清除本地文件夹绑定'));
        if (!pick || !inspect || !clear) return false;
        return [pick, inspect, clear].every(
          (b) => !b.disabled && b.getBoundingClientRect().width > 0 && !b.querySelector('.spinner'),
        );
      }),
    { timeoutMs: 30000, description: '仓库配置页三个目标按钮已渲染且空闲' },
  );

  await pageA.evaluate(() => {
    const el = document.getElementById('repo');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await pageA.mouse.move(3, 3).catch(() => {});
  await H.sleep(400);

  const m = await pageA.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const findBtn = (pred) => btns.find((b) => pred((b.textContent || '').trim()));
    const pick = findBtn((t) => t.includes('重新选择文件夹') || t.includes('选择本地仓库文件夹'));
    const inspect = findBtn((t) => t.includes('检查') && t.includes('仓库状态'));
    const clear = findBtn((t) => t.includes('清除本地文件夹绑定'));
    const measure = (b) => {
      const cs = getComputedStyle(b);
      const r = b.getBoundingClientRect();
      return {
        text: (b.textContent || '').trim(),
        className: b.className,
        height: r.height,
        width: r.width,
        fontSize: cs.fontSize,
        paddingTop: cs.paddingTop,
        paddingBottom: cs.paddingBottom,
        backgroundColor: cs.backgroundColor,
        color: cs.color,
      };
    };
    const dangerRules = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      if (!rules) continue;
      for (const rule of Array.from(rules)) {
        if (rule && rule.selectorText && rule.selectorText.split(',').some((s) => s.trim() === '.btn-danger')) {
          dangerRules.push(rule.cssText);
        }
      }
    }
    return {
      pick: measure(pick),
      inspect: measure(inspect),
      clear: measure(clear),
      dangerRules,
    };
  });

  logInfo('三个按钮实测样式: ' + JSON.stringify(m, null, 2));
  const heights = [m.pick.height, m.inspect.height, m.clear.height];
  H.assert(
    Math.max(...heights) - Math.min(...heights) <= 1,
    `三个按钮 height 相等(误差<=1px): ${heights.join(', ')}`,
  );
  for (const [name, item] of [['pick', m.pick], ['inspect', m.inspect], ['clear', m.clear]]) {
    H.assert(item.fontSize === '14px', `${name} fontSize 应为 14px，实际 ${item.fontSize}`);
    H.assert(
      item.paddingTop === '8px' && item.paddingBottom === '8px',
      `${name} 上下 padding 应为 8px: ${item.paddingTop}/${item.paddingBottom}`,
    );
    H.assert(
      item.paddingTop === m.inspect.paddingTop && item.paddingBottom === m.inspect.paddingBottom && item.fontSize === m.inspect.fontSize,
      `${name} 与普通按钮(检查状态)字号/padding 一致`,
    );
  }
  H.assert(!m.clear.className.split(/\s+/).includes('btn-sm'), '清除本地文件夹绑定 不含 btn-sm 类: ' + m.clear.className);
  H.assert(
    m.clear.backgroundColor === 'rgb(220, 38, 38)',
    `清除本地文件夹绑定 背景色应为实心红 rgb(220, 38, 38)，实际 ${m.clear.backgroundColor}`,
  );
  H.assert(
    m.clear.color === 'rgb(255, 255, 255)',
    `清除本地文件夹绑定 文字颜色应为白色 rgb(255, 255, 255)，实际 ${m.clear.color}`,
  );
  H.assert(m.dangerRules.length > 0, '样式表中存在 .btn-danger 规则');
  logStep('阶段 1 步骤 2 通过：按钮高度/字号/padding 一致，清除按钮实心红底白字且无 btn-sm');
}

async function phase1() {
  logStep('================ 阶段 1：深层嵌套/交错顺序/双向重排/冲突解决/UI 样式/自动备份 ================');
  const base = path.join(runRoot, 'phase1');
  const repo1 = path.join(base, 'repo');
  fs.mkdirSync(repo1, { recursive: true });

  const profA = await H.launchChromeProfile({ name: 'p1-A', userDataDir: path.join(base, 'A') });
  activeProfiles.push(profA);
  const pageA = await H.prepareCleanProfile(profA, '账号A');

  const profB = await H.launchChromeProfile({ name: 'p1-B', userDataDir: path.join(base, 'B') });
  activeProfiles.push(profB);
  const pageB = await H.prepareCleanProfile(profB, '账号B');

  try {
    logStep('阶段 1 步骤 1：A、B 通过真实 UI 绑定同一 repo1 并保持 autoSync:false');
    const stA = await bindLocalChecked(profA, pageA, repo1);
    const stB = await bindLocalChecked(profB, pageB, repo1, stA.settings.localRepoId);
    H.assert(stA.settings.localRepoId === stB.settings.localRepoId, 'A/B localRepoId 相同');
    await ensureAutoSyncOff(pageA);
    await ensureAutoSyncOff(pageB);

    logStep('阶段 1 步骤 2：UI 按钮尺寸与红色样式断言');
    await assertRepoUiButtons(pageA);

    logStep('阶段 1 步骤 3：在 A 构造非字母序深层交错结构');
    const rootsA = await H.getChromeRootIds(pageA);
    H.assert(rootsA.bar && rootsA.other, '拿到 bar 与 other 的真实 Chrome 根 id');

    const uZ1 = 'https://ex.test/p1/top-z1';
    const uA2 = 'https://ex.test/p1/top-a2';
    const uM3 = 'https://ex.test/p1/top-m3';
    const uK = 'https://ex.test/p1/bing-k';
    const uQ = 'https://ex.test/p1/bing-q';
    const uZ = 'https://ex.test/p1/bing-z';
    const uHou2 = 'https://ex.test/p1/hou2';
    const uHou1 = 'https://ex.test/p1/hou1';
    const uHou3 = 'https://ex.test/p1/hou3';
    const uFwZ = 'https://ex.test/p1/fw-z';
    const uFwA = 'https://ex.test/p1/fw-a';
    const uFwM = 'https://ex.test/p1/fw-m';
    const uFeLast = 'https://ex.test/p1/fe-last';
    const uGongB = 'https://ex.test/p1/gong-b';
    const uGongA = 'https://ex.test/p1/gong-a';
    const uWen2 = 'https://ex.test/p1/wen2';
    const uWen1 = 'https://ex.test/p1/wen1';
    const uO2 = 'https://ex.test/p1/other-o2';
    const uO1 = 'https://ex.test/p1/other-o1';
    const uOtherTop = 'https://ex.test/p1/other-top';

    await H.createBookmark(pageA, { parentId: rootsA.bar, title: 'Z-顶层1', url: uZ1 });
    const bingF = await H.createFolder(pageA, { parentId: rootsA.bar, title: '丙技术' });
    await H.createBookmark(pageA, { parentId: rootsA.bar, title: 'A-顶层2', url: uA2 });
    const jiaF = await H.createFolder(pageA, { parentId: rootsA.bar, title: '甲工作' });
    await H.createBookmark(pageA, { parentId: rootsA.bar, title: 'M-顶层3', url: uM3 });

    await H.createBookmark(pageA, { parentId: bingF.id, title: 'K-首位书签', url: uK });
    const houF = await H.createFolder(pageA, { parentId: bingF.id, title: '子B后端' });
    await H.createBookmark(pageA, { parentId: bingF.id, title: 'Q-中间书签', url: uQ });
    const ziAF = await H.createFolder(pageA, { parentId: bingF.id, title: '子A前端' });
    await H.createBookmark(pageA, { parentId: bingF.id, title: 'Z-末尾书签', url: uZ });

    await H.createBookmark(pageA, { parentId: houF.id, title: '后2', url: uHou2 });
    await H.createBookmark(pageA, { parentId: houF.id, title: '后1', url: uHou1 });
    await H.createBookmark(pageA, { parentId: houF.id, title: '后3', url: uHou3 });

    const fwF = await H.createFolder(pageA, { parentId: ziAF.id, title: '框架层' });
    await H.createBookmark(pageA, { parentId: fwF.id, title: '框架Z', url: uFwZ });
    await H.createBookmark(pageA, { parentId: fwF.id, title: '框架A', url: uFwA });
    await H.createBookmark(pageA, { parentId: fwF.id, title: '框架M', url: uFwM });
    await H.createBookmark(pageA, { parentId: ziAF.id, title: '前端末位', url: uFeLast });

    await H.createBookmark(pageA, { parentId: jiaF.id, title: '工B', url: uGongB });
    await H.createBookmark(pageA, { parentId: jiaF.id, title: '工A', url: uGongA });
    const docF = await H.createFolder(pageA, { parentId: jiaF.id, title: '文档子目录' });
    await H.createBookmark(pageA, { parentId: docF.id, title: '文2', url: uWen2 });
    await H.createBookmark(pageA, { parentId: docF.id, title: '文1', url: uWen1 });

    const otherDir = await H.createFolder(pageA, { parentId: rootsA.other, title: '其它栏目录' });
    await H.createBookmark(pageA, { parentId: otherDir.id, title: 'O-2', url: uO2 });
    await H.createBookmark(pageA, { parentId: otherDir.id, title: 'O-1', url: uO1 });
    await H.createBookmark(pageA, { parentId: rootsA.other, title: '其它栏顶层', url: uOtherTop });

    await H.sleep(500);
    const localSnapA = await snapshotStructure(pageA);
    assert.deepStrictEqual(
      localSnapA.bar.map((x) => x.title),
      ['Z-顶层1', '丙技术', 'A-顶层2', '甲工作', 'M-顶层3'],
      '本地构造 bar 顶层顺序正确',
    );
    const bingLocal = snapFolder(localSnapA.bar, '丙技术', '本地');
    assert.deepStrictEqual(
      bingLocal.children.map((x) => x.title),
      ['K-首位书签', '子B后端', 'Q-中间书签', '子A前端', 'Z-末尾书签'],
      '本地 丙技术 下书签与文件夹交错顺序正确',
    );
    assert.deepStrictEqual(
      snapFolder(bingLocal.children, '子B后端').children.map((x) => x.title),
      ['后2', '后1', '后3'],
    );
    const ziALocal = snapFolder(bingLocal.children, '子A前端');
    assert.deepStrictEqual(ziALocal.children.map((x) => x.title), ['框架层', '前端末位']);
    assert.deepStrictEqual(
      snapFolder(ziALocal.children, '框架层').children.map((x) => x.title),
      ['框架Z', '框架A', '框架M'],
    );
    const jiaLocal = snapFolder(localSnapA.bar, '甲工作');
    assert.deepStrictEqual(jiaLocal.children.map((x) => x.title), ['工B', '工A', '文档子目录']);
    assert.deepStrictEqual(snapFolder(jiaLocal.children, '文档子目录').children.map((x) => x.title), ['文2', '文1']);
    assert.deepStrictEqual(localSnapA.other.map((x) => x.title), ['其它栏目录', '其它栏顶层']);
    assert.deepStrictEqual(snapFolder(localSnapA.other, '其它栏目录').children.map((x) => x.title), ['O-2', 'O-1']);

    logStep('阶段 1 步骤 4：A 首推、B 接入远端，校验快照 100% 一致');
    const rA1 = await H.syncFirstPush(pageA);
    await assertCleanReport(rA1, 'A 首次推送', ['pushed', 'ok', 'noop']);
    H.assert(countRepoCommits(repo1) >= 1, 'repo1 commits 已生成');

    const rB1 = await H.syncFreshProfileFromRemote(pageB, 'remote-wins');
    await assertCleanReport(rB1, 'B 首次接入拉取', ['pulled', 'noop', 'ok', 'pushed']);
    await H.sleep(300);
    const sB4 = await snapshotStructure(pageB);
    const sA4 = await snapshotStructure(pageA);
    assertStructEq(sB4, sA4, '阶段1步骤4 B 拉取后 snapshotStructure(B) == snapshotStructure(A)');
    assert.deepStrictEqual(
      snapFolder(sB4.bar, '丙技术', 'B').children.map((x) => x.title),
      ['K-首位书签', '子B后端', 'Q-中间书签', '子A前端', 'Z-末尾书签'],
      'B 丙技术 直接子项 title 序列精确匹配',
    );

    logStep('阶段 1 步骤 5：B 重排/中间插入/跨目录移动/新建三层目录后推送，A 拉取一致');
    const rootsB = await H.getChromeRootIds(pageB);
    const barKidsB0 = await getChildList(pageB, rootsB.bar);
    const lastBarB = barKidsB0[barKidsB0.length - 1];
    await moveNodeToDesiredIndex(pageB, lastBarB.id, rootsB.bar, 0);

    const bingIdB = await resolveFolderByTitles(pageB, rootsB.bar, ['丙技术']);
    const ziAIdB = (await getChildList(pageB, bingIdB)).find((k) => k.title === '子A前端' && k.url === undefined).id;
    await moveNodeToDesiredIndex(pageB, ziAIdB, bingIdB, 0);

    const fwIdB = await resolveFolderByTitles(pageB, rootsB.bar, ['丙技术', '子A前端', '框架层']);
    const uFwQ2 = 'https://ex.test/p1/fw-q2';
    await pageB.evaluate(
      async ({ pid, title, url }) => {
        await chrome.bookmarks.create({ parentId: pid, title, url, index: 1 });
      },
      { pid: fwIdB, title: '插入中间的Q2', url: uFwQ2 },
    );

    const houIdB = await resolveFolderByTitles(pageB, rootsB.bar, ['丙技术', '子B后端']);
    const docIdB = await resolveFolderByTitles(pageB, rootsB.bar, ['甲工作', '文档子目录']);
    const hou3NodeB = (await getChildList(pageB, houIdB)).find((k) => k.url === uHou3);
    H.assert(hou3NodeB, 'B 的 子B后端 中找到 后3');
    await pageB.evaluate(
      async ({ id, parentId }) => {
        await chrome.bookmarks.move(id, { parentId, index: 1 });
      },
      { id: hou3NodeB.id, parentId: docIdB },
    );

    const jiaIdB = await resolveFolderByTitles(pageB, rootsB.bar, ['甲工作']);
    const newDirN = await H.createFolder(pageB, { parentId: jiaIdB, title: '新增目录N' });
    const newSubLayer = await H.createFolder(pageB, { parentId: newDirN.id, title: '新增子层' });
    await H.createBookmark(pageB, { parentId: newSubLayer.id, title: 'N层-乙', url: 'https://ex.test/p1/n-yi' });
    await H.createBookmark(pageB, { parentId: newSubLayer.id, title: 'N层-甲', url: 'https://ex.test/p1/n-jia' });
    await H.sleep(500);

    const bingTitlesAfter5B = (await getChildList(pageB, bingIdB)).map((x) => x.title);
    const barTitlesAfter5B = (await getChildList(pageB, rootsB.bar)).map((x) => x.title);
    assert.deepStrictEqual(
      (await getChildList(pageB, fwIdB)).map((x) => x.title),
      ['框架Z', '插入中间的Q2', '框架A', '框架M'],
      'B 本地 框架层 中间插入顺序已生效',
    );
    assert.deepStrictEqual(
      (await getChildList(pageB, docIdB)).map((x) => x.url),
      [uWen2, uHou3, uWen1],
      'B 本地 文档子目录 跨目录插入 index=1 顺序正确',
    );

    const rB5 = await H.syncNow(pageB);
    await assertCleanReport(rB5, 'B 步骤5 推送', ['pushed', 'ok', 'noop', 'pulled']);
    H.assert(rB5.status !== 'needs-confirm' && rB5.status !== 'conflict', 'B 步骤5 推送未返回 needs-confirm/conflict');
    const rA5 = await H.syncNow(pageA);
    await assertCleanReport(rA5, 'A 步骤5 拉取');

    const sA5 = await snapshotStructure(pageA);
    const sB5 = await snapshotStructure(pageB);
    assertStructEq(sA5, sB5, '阶段1步骤5 A 拉取后与 B 完全一致');
    assert.deepStrictEqual(sA5.bar.map((x) => x.title), barTitlesAfter5B, 'A bar 顶层顺序等于 B 重排后顺序');
    assert.deepStrictEqual(
      snapFolder(sA5.bar, '丙技术').children.map((x) => x.title),
      bingTitlesAfter5B,
      'A 丙技术 子项顺序等于 B 重排后顺序',
    );
    for (const [label, pg] of [['A', pageA], ['B', pageB]]) {
      const info = await inspectChrome(pg);
      assert.deepStrictEqual(info.byUrl(uFwQ2).map((n) => n.id).length, 1, `${label} 插入中间的Q2 恰好 1 个`);
      const q2 = info.byUrl(uFwQ2)[0];
      assert.deepStrictEqual(info.chainTitles(q2.id), ['丙技术', '子A前端', '框架层', '插入中间的Q2']);
      const fwKidsTitles = info.kids(q2.parentId).map((x) => x.title);
      assert.deepStrictEqual(fwKidsTitles, ['框架Z', '插入中间的Q2', '框架A', '框架M']);

      H.assert(info.byUrl(uHou3).length === 1, `${label} uHou3 全局计数为 1（无重复副本）`);
      const h3 = info.byUrl(uHou3)[0];
      assert.deepStrictEqual(info.chainTitles(h3.id), ['甲工作', '文档子目录', '后3'], `${label} 后3 父目录已是 文档子目录`);
      const docKidsUrls = info.kids(h3.parentId).map((x) => x.url);
      assert.deepStrictEqual(docKidsUrls, [uWen2, uHou3, uWen1]);

      const houDir = info.flat.find((n) => n.isFolder && n.title === '子B后端');
      H.assert(houDir, `${label} 子B后端 存在`);
      assert.deepStrictEqual(info.kids(houDir.id).map((x) => x.url), [uHou2, uHou1]);

      const nDir = info.flat.find((n) => n.isFolder && n.title === '新增目录N');
      H.assert(nDir && info.chainTitles(nDir.id).join('/') === '甲工作/新增目录N', `${label} 新增目录N 在 甲工作 下`);
      const subN = info.flat.find((n) => n.isFolder && n.title === '新增子层');
      H.assert(subN && info.chainTitles(subN.id).join('/') === '甲工作/新增目录N/新增子层', `${label} 新增子层 层级正确`);
      assert.deepStrictEqual(info.kids(subN.id).map((x) => x.title), ['N层-乙', 'N层-甲']);
    }

    logStep('阶段 1 步骤 6：双向并发各自改不同区域 + 单边重排传播 + 无回显');
    const rootsA6 = await H.getChromeRootIds(pageA);
    const houIdA = await resolveFolderByTitles(pageA, rootsA6.bar, ['丙技术', '子B后端']);
    const houBeforeA = (await getChildList(pageA, houIdA)).map((x) => x.title);
    const houKidsA0 = await getChildList(pageA, houIdA);
    const firstHouA = houKidsA0[0];
    await moveNodeToDesiredIndex(pageA, firstHouA.id, houIdA, houKidsA0.length - 1);
    const expectedHouTitlesA = (await getChildList(pageA, houIdA)).map((x) => x.title);
    H.assert(JSON.stringify(expectedHouTitlesA) !== JSON.stringify(houBeforeA), 'A 在 子B后端 的本地重排确实改变了顺序');
    const docIdA = await resolveFolderByTitles(pageA, rootsA6.bar, ['甲工作', '文档子目录']);
    const uConcA = 'https://ex.test/p1/doc-concurrent-a';
    await H.createBookmark(pageA, { parentId: docIdA, title: '并发A新增', url: uConcA });

    const rootsB6 = await H.getChromeRootIds(pageB);
    const barKidsB6 = await getChildList(pageB, rootsB6.bar);
    const aTop2 = barKidsB6.find((k) => k.title === 'A-顶层2');
    const zTop1 = barKidsB6.find((k) => k.title === 'Z-顶层1');
    H.assert(aTop2 && zTop1, 'B bar 顶层找到 A-顶层2 与 Z-顶层1');
    await moveNodeBefore(pageB, aTop2.id, rootsB6.bar, zTop1.id);
    const expectedBarTitlesB = (await getChildList(pageB, rootsB6.bar)).map((x) => x.title);
    const kBmB = (await getChildList(pageB, bingIdB)).find((k) => k.url === uK);
    H.assert(kBmB, 'B 丙技术 下找到 K-首位书签');
    await H.renameBookmark(pageB, kBmB.id, 'K-首位书签-B改');
    await H.sleep(500);

    await convergePair(pageA, pageB, repo1, '阶段1步骤6 双向并发收敛', { allowConflict: true, resolveType: 'ours' });

    const infoA6 = await inspectChrome(pageA);
    const infoB6 = await inspectChrome(pageB);
    for (const [label, info] of [['A', infoA6], ['B', infoB6]]) {
      const houKids = kidsTitlesUnderBar(info, ['丙技术', '子B后端']);
      assert.deepStrictEqual(houKids, expectedHouTitlesA, `${label} 子B后端 顺序 == A 改后的新顺序（未被基线覆盖）`);
      const barTopTitles = info.kids(info.barRootId).map((x) => x.title);
      assert.deepStrictEqual(barTopTitles, expectedBarTitlesB, `${label} bar 顶层顺序 == B 改后的新顺序（未被基线覆盖）`);
      const concA = info.byUrl(uConcA);
      H.assert(concA.length === 1 && info.chainTitles(concA[0].id).join('/') === '甲工作/文档子目录/并发A新增', `${label} 并发A新增 在 文档子目录 且唯一`);
      const kRenamed = info.byUrl(uK);
      H.assert(kRenamed.length === 1 && kRenamed[0].title === 'K-首位书签-B改', `${label} B 改标题书签标题生效且唯一`);
      assert.deepStrictEqual(info.chainTitles(kRenamed[0].id), ['丙技术', 'K-首位书签-B改'], `${label} B 改标题书签仍在 丙技术 下`);
    }
    summary.phase1Concurrent = { expectedHouTitlesA, expectedBarTitlesB };

    logStep('阶段 1 步骤 7：深层目录字段冲突（框架A）解决后目录与顺序不跑偏');
    await convergePair(pageA, pageB, repo1, '阶段1步骤7 冲突前基线对齐', { allowConflict: false });
    const aFw = (await H.findBookmarksByUrl(pageA, uFwA))[0];
    const bFw = (await H.findBookmarksByUrl(pageB, uFwA))[0];
    H.assert(aFw && bFw, 'A、B 均存在 框架A 书签');
    await H.renameBookmark(pageA, aFw.id, '标题甲改');
    await H.renameBookmark(pageB, bFw.id, '标题乙改');
    await H.sleep(500);

    const rApush7 = await H.syncNow(pageA);
    await assertCleanReport(rApush7, '步骤7 A 推改名', ['pushed', 'ok', 'noop', 'pulled']);
    const rBconf7 = await H.syncNow(pageB);
    H.assert(rBconf7 && rBconf7.status === 'conflict', 'B 拉取 框架A 并发改名进入 conflict: ' + JSON.stringify(rBconf7));
    const cgB7 = await H.sendBg(pageB, { type: 'conflicts.get' });
    const listB7 = H.extractConflicts(cgB7);
    H.assert(listB7.length > 0, 'B conflicts.get 返回未决冲突');
    const targetC = listB7.find(
      (c) =>
        (c.ours && c.ours.node && c.ours.node.url === uFwA) ||
        (c.theirs && c.theirs.node && c.theirs.node.url === uFwA) ||
        (c.base && c.base.node && c.base.node.url === uFwA),
    );
    H.assert(targetC && targetC.id, '找到 框架A 对应的冲突项');
    const decisions7 = {};
    for (const c of listB7) decisions7[c.id] = { type: 'theirs' };
    const rRes7 = await H.sendBg(pageB, { type: 'conflicts.resolve', decisions: decisions7 });
    await assertCleanReport(rRes7, '步骤7 B conflicts.resolve(theirs)');
    await H.waitForCondition(async () => (await H.getConflictsCount(pageB)) === 0, {
      description: 'B 冲突列表清空',
    });

    const infoBAfterRes = await inspectChrome(pageB);
    const fwBAfterRes = infoBAfterRes.byUrl(uFwA);
    H.assert(fwBAfterRes.length === 1, '解决后 B 上 框架A URL 书签恰好 1 个');
    H.assert(fwBAfterRes[0].title === '标题甲改', 'B 按 theirs 解决后标题为 标题甲改，实际 ' + fwBAfterRes[0].title);
    assert.deepStrictEqual(
      infoBAfterRes.chainTitles(fwBAfterRes[0].id).slice(0, 3),
      ['丙技术', '子A前端', '框架层'],
      '解决后 框架A 父目录仍是深层 框架层（不在根目录）',
    );
    const fwKidsTitlesBAfter = infoBAfterRes.kids(fwBAfterRes[0].parentId).map((x) => x.title);
    assert.deepStrictEqual(
      [...fwKidsTitlesBAfter].sort(),
      ['框架M', '框架Z', '插入中间的Q2', '标题甲改'].sort(),
      '框架层 内其它兄弟书签未丢失、数量正确',
    );

    await convergePair(pageA, pageB, repo1, '阶段1步骤7 解决后收敛', { allowConflict: false });
    const infoA7 = await inspectChrome(pageA);
    const fwAAfter = infoA7.byUrl(uFwA);
    H.assert(fwAAfter.length === 1 && fwAAfter[0].title === '标题甲改', 'A 也收敛到 标题甲改 且唯一');
    assert.deepStrictEqual(infoA7.chainTitles(fwAAfter[0].id).slice(0, 3), ['丙技术', '子A前端', '框架层']);

    logStep('阶段 1 步骤 8：自动备份点非空可导出 HTML + 提交历史非空');
    for (const [label, pg] of [['A', pageA], ['B', pageB]]) {
      const backups = await H.sendBg(pg, { type: 'backup.list' });
      H.assert(Array.isArray(backups) && backups.length > 0, `${label} backup.list 为非空数组，实际 ${JSON.stringify(backups && backups.length)}`);
      const first = backups[0];
      H.assert(first && typeof first.id === 'string' && first.id.length > 0, `${label} 首个备份含 id`);
      const exp = await H.sendBg(pg, { type: 'backup.exportHtml', backupId: first.id });
      H.assert(exp && typeof exp.html === 'string' && exp.html.length > 0, `${label} backup.exportHtml 返回非空 html`);
      H.assert(/<a\s/i.test(exp.html), `${label} 导出 HTML 含书签 <a 标签（Netscape 格式大小写不敏感）`);
      H.assert(/HREF=/i.test(exp.html), `${label} 导出 HTML 含 HREF 属性`);
      logInfo(`${label} 备份数=${backups.length}，首个备份 reason="${first.reason}"，HTML 长度=${exp.html.length}`);
    }
    const histA = await H.sendBg(pageA, { type: 'history.list', limit: 20 });
    H.assert(Array.isArray(histA) && histA.length > 0, 'history.list 返回非空提交历史数组');
    H.assert(typeof histA[0].id === 'string' && histA[0].id.length > 0 && typeof histA[0].message === 'string', 'history.list 条目字段完整');
    H.assert(H.readLocalCommits(repo1).length > 0, '磁盘仓库 commits 第一条提交存在');
    summary.phase1Commits = countRepoCommits(repo1);
    logStep('阶段 1 全部通过（commits=' + summary.phase1Commits + '）');
  } finally {
    await closeProfilesSafe([profA, profB]);
  }
}

function kidsTitlesUnderBar(info, pathFromBar) {
  let curPid = info.barRootId;
  for (let i = 0; i < pathFromBar.length - 1; i++) {
    const title = pathFromBar[i];
    const found = info.kids(curPid).filter((n) => n.isFolder && n.title === title);
    H.assert(found.length === 1, `查找目录路径中断：${pathFromBar.slice(0, i + 1).join('/')} 匹配数=${found.length}`);
    curPid = found[0].id;
  }
  const lastTitle = pathFromBar[pathFromBar.length - 1];
  const dirs = info.kids(curPid).filter((n) => n.isFolder && n.title === lastTitle);
  H.assert(dirs.length === 1, `末端目录「${lastTitle}」数量=${dirs.length}`);
  return info.kids(dirs[0].id).map((x) => x.title);
}

async function closeProfilesSafe(list) {
  for (const p of list) {
    if (!p) continue;
    try {
      await p.close();
    } catch (e) {
      console.warn('[structure-e2e] 关闭 Chrome 警告:', String(e && e.message ? e.message : e));
    }
  }
}

async function resolveConflictsViaRadioDom(opts) {
  const { prof, controlPage, choice = 'theirs', timeoutMs = 90000 } = opts;
  const confPage = await H.openExtPage(prof.context, prof.extensionId, 'conflicts.html');
  try {
    await confPage.bringToFront().catch(() => {});
    await confPage.waitForSelector('article.conflict-card', { state: 'visible', timeout: 30000 });
    const cg = await H.sendBg(controlPage, { type: 'conflicts.get' });
    const conflicts = H.extractConflicts(cg);
    H.assert(conflicts.length > 0, '打开冲突页时后台 conflicts.get 应有未决冲突');
    const cards = confPage.locator('article.conflict-card');
    await H.waitForCondition(async () => (await cards.count()) === conflicts.length, {
      timeoutMs: 15000,
      description: '冲突页卡片数与后台冲突数一致',
    });

    const n = await cards.count();
    for (let i = 0; i < n; i++) {
      const card = cards.nth(i);
      const labelText = choice === 'ours' ? '采用本机版本' : '采用远端版本';
      const row = card.locator('label.choice-row').filter({ hasText: labelText }).first();
      await row.scrollIntoViewIfNeeded();
      await row.click({ timeout: 15000 });
      await H.sleep(80);
      const unresolved = await card.getAttribute('data-conflict-unresolved');
      H.assert(unresolved === 'false', `第 ${i} 张卡片 radio(${labelText}) 选择后 unresolved 应为 false，实际 ${unresolved}`);
    }

    const submitBtn = confPage.getByRole('button', { name: /提交解决方案并同步/ }).first();
    await submitBtn.scrollIntoViewIfNeeded();
    await submitBtn.click({ timeout: 20000 });

    const deadline = Date.now() + timeoutMs;
    let sawSuccess = false;
    let lastText = '';
    while (Date.now() < deadline) {
      if (!confPage.isClosed()) {
        const t = await confPage.locator('body').innerText().catch(() => '');
        lastText = t;
        if (/冲突已解决/.test(t)) sawSuccess = true;
        const confirmBtn = confPage.getByRole('button', { name: /确认删除并完成同步/ }).first();
        if ((await confirmBtn.count()) > 0 && (await confirmBtn.isVisible().catch(() => false))) {
          await confirmBtn.click({ timeout: 10000 }).catch(() => {});
          await H.sleep(600);
          continue;
        }
      }
      const cnt = await H.getConflictsCount(controlPage).catch(() => -1);
      if (cnt === 0 && sawSuccess) {
        logInfo(`conflicts.html 真实 DOM radio(${choice}) 解决完成（共 ${conflicts.length} 张卡片），成功提示与后台清空均确认`);
        return { resolved: true, sawSuccessText: true, resolvedCount: conflicts.length, choice };
      }
      await H.sleep(500);
    }
    throw new Error(
      '冲突页 DOM radio 提交超时，最后冲突数=' +
        (await H.getConflictsCount(controlPage).catch(() => -1)) +
        '，页面文本摘要=' +
        lastText.slice(0, 1000),
    );
  } finally {
    await confPage.close().catch(() => {});
  }
}

async function runOnboardingHandled(page, mode, label) {
  let ob = await H.sendBg(page, { type: 'onboarding.run', mode });
  if (ob && ob.status === 'needs-confirm') {
    logInfo(`${label}: onboarding.run 返回 needs-confirm，按协议确认后完成: ${ob.needsConfirmReason || ob.message}`);
    ob = await H.syncNow(page, { confirmLargeDelete: true });
  }
  return ob;
}

async function phase2() {
  logStep('================ 阶段 2：非空 B 首次接入 smart-merge 目录/去重/跨账号收敛 ================');
  const base = path.join(runRoot, 'phase2');
  const repo2 = path.join(base, 'repo2');
  fs.mkdirSync(repo2, { recursive: true });

  const profA2 = await H.launchChromeProfile({ name: 'p2-A2', userDataDir: path.join(base, 'A2') });
  activeProfiles.push(profA2);
  const pageA2 = await H.prepareCleanProfile(profA2, '账号A2');
  const profB2 = await H.launchChromeProfile({ name: 'p2-B2', userDataDir: path.join(base, 'B2') });
  activeProfiles.push(profB2);
  const pageB2 = await H.prepareCleanProfile(profB2, '账号B2');

  try {
    const uShared1 = 'https://ex.test/p2/shared1';
    const uShared2 = 'https://ex.test/p2/shared2';
    const uShared3 = 'https://ex.test/p2/shared3';
    const uS2 = 'https://ex.test/p2/s2';
    const uS1 = 'https://ex.test/p2/s1';
    const uJia1 = 'https://ex.test/p2/jia1';
    const uCross = 'https://ex.test/p2/cross';
    const uRootShared = 'https://ex.test/p2/root-shared';
    const uBPreBind = 'https://ex.test/p2/b-prebind';
    const uBExtraInShared = 'https://ex.test/p2/b-extra-in-shared';
    const uBEyiZ = 'https://ex.test/p2/b-yizi';
    const uBEyiDirect = 'https://ex.test/p2/b-yizhifang';
    const uBRootExtra = 'https://ex.test/p2/b-root-extra';

    logStep('阶段 2 步骤 1-3：B2 先备预绑定书签；A2 绑定 repo2 构造远端并首推；B2 在本地已有书签下绑定（验证绑定不清本机书签且进入待接入）');
    const rootsB2Init = await H.getChromeRootIds(pageB2);
    await H.createBookmark(pageB2, { parentId: rootsB2Init.bar, title: 'B2绑定前已有书签', url: uBPreBind });
    await H.sleep(450);

    const stA2 = await bindLocalChecked(profA2, pageA2, repo2);
    const repo2Id = stA2.settings.localRepoId;

    const rootsA2 = await H.getChromeRootIds(pageA2);
    const sharedRemote = await H.createFolder(pageA2, { parentId: rootsA2.bar, title: '共享资料' });
    await H.createBookmark(pageA2, { parentId: sharedRemote.id, title: '共用一', url: uShared1 });
    await H.createBookmark(pageA2, { parentId: sharedRemote.id, title: '共用二', url: uShared2 });
    const sDirRemote = await H.createFolder(pageA2, { parentId: sharedRemote.id, title: '子目录S' });
    await H.createBookmark(pageA2, { parentId: sDirRemote.id, title: 'S-2', url: uS2 });
    await H.createBookmark(pageA2, { parentId: sDirRemote.id, title: 'S-1', url: uS1 });
    await H.createBookmark(pageA2, { parentId: sharedRemote.id, title: '共用三', url: uShared3 });

    const jiaRemote = await H.createFolder(pageA2, { parentId: rootsA2.bar, title: '甲目录' });
    await H.createBookmark(pageA2, { parentId: jiaRemote.id, title: '甲内1', url: uJia1 });
    await H.createBookmark(pageA2, { parentId: jiaRemote.id, title: '跨夹同URL', url: uCross });
    await H.createBookmark(pageA2, { parentId: rootsA2.bar, title: '根共享', url: uRootShared });
    await H.sleep(500);

    const rA2push = await H.syncFirstPush(pageA2);
    await assertCleanReport(rA2push, 'A2 首次推送 repo2', ['pushed', 'ok']);
    await waitIdle(pageA2);
    const stA2AfterPush = await H.sendBg(pageA2, { type: 'state.get' });
    const a2BaseCommits = stA2AfterPush.branch.baseCommitIds.slice();
    H.assert(a2BaseCommits.length > 0, 'A2 首推后已有 baseCommitIds');

    const stB2 = await bindLocalChecked(profB2, pageB2, repo2, repo2Id);
    void stB2;
    {
      const infoBPre = await inspectChrome(pageB2);
      const preNodes = infoBPre.byUrl(uBPreBind);
      H.assert(preNodes.length === 1 && preNodes[0].parentId === infoBPre.barRootId, 'B2 绑定目录后本机绑定前书签仍在 bar 根（未被清空）');
      H.assert(infoBPre.byUrl(uShared1).length === 0, 'needs-onboarding 阶段 B2 尚未自动拉入远端共享书签');
    }

    logStep('在 B2 本机构造不同 UUID 的同名/独有目录与书签（B2 不先同步）');
    const sharedLocalB = await H.createFolder(pageB2, { parentId: rootsB2Init.bar, title: '共享资料' });
    await H.createBookmark(pageB2, { parentId: sharedLocalB.id, title: '共用一B版标题', url: uShared1 });
    await H.createBookmark(pageB2, { parentId: sharedLocalB.id, title: 'B在共享里的独有书签', url: uBExtraInShared });
    await H.createBookmark(pageB2, { parentId: sharedLocalB.id, title: '共用二', url: uShared2 });

    const yiLocalB = await H.createFolder(pageB2, { parentId: rootsB2Init.bar, title: '乙目录' });
    const yiSubB = await H.createFolder(pageB2, { parentId: yiLocalB.id, title: '乙子层' });
    await H.createBookmark(pageB2, { parentId: yiSubB.id, title: '乙子书签', url: uBEyiZ });
    await H.createBookmark(pageB2, { parentId: yiLocalB.id, title: '乙直放', url: uBEyiDirect });

    const favLocalB = await H.createFolder(pageB2, { parentId: rootsB2Init.bar, title: 'B的收藏夹' });
    await H.createBookmark(pageB2, { parentId: favLocalB.id, title: '跨夹同URL', url: uCross });
    await H.createBookmark(pageB2, { parentId: rootsB2Init.bar, title: 'B根独有', url: uBRootExtra });
    await H.sleep(550);

    logStep('阶段 2 步骤 4：B2 syncNow 返回 needs-onboarding，再执行 smart-merge 接入');
    const rB2Gate = await H.syncNow(pageB2);
    H.assert(rB2Gate && rB2Gate.status === 'needs-onboarding', 'B2 非空首次接入 syncNow 返回 needs-onboarding: ' + JSON.stringify(rB2Gate));
    const stB2Gate = await H.sendBg(pageB2, { type: 'state.get' });
    H.assert(stB2Gate.sync.needsOnboarding === true, 'state.get sync.needsOnboarding 为 true');

    const obB2Raw = await H.sendBg(pageB2, { type: 'onboarding.run', mode: 'smart-merge' });
    let obB2 = obB2Raw;
    let smartCleanBranch = obB2Raw && obB2Raw.status !== 'conflict';
    if (obB2Raw && obB2Raw.status === 'conflict') {
      smartCleanBranch = false;
      logInfo('B2 smart-merge 返回 conflict，使用真实 conflicts.html 选择「采用远端版本」radio 后提交');
      const domRes = await resolveConflictsViaRadioDom({ prof: profB2, controlPage: pageB2, choice: 'theirs' });
      summary.phase2SmartMergeConflictDom = domRes;
      await waitIdle(pageB2);
      const stB2AfterDom = await H.sendBg(pageB2, { type: 'state.get' });
      obB2 = stB2AfterDom.sync.lastReport || { ok: true, status: 'pushed' };
    } else if (obB2Raw && obB2Raw.status === 'needs-confirm') {
      obB2 = await H.syncNow(pageB2, { confirmLargeDelete: true });
    }
    await assertCleanReport(obB2, 'B2 smart-merge 接入结果');
    if (smartCleanBranch) {
      H.assert(obB2Raw.ok !== false && obB2Raw.status !== 'conflict' && obB2Raw.status !== 'error', '干净路径 smart-merge 直接成功: ' + JSON.stringify(obB2Raw));
    }

    {
      const allCommits = H.readLocalCommits(repo2);
      const byId = allCommits.find((c) => obB2 && obB2.commitId && c.id === obB2.commitId);
      const latest = byId || allCommits.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
      H.assert(latest, '磁盘 repo2 找到本次 smart-merge 提交');
      logInfo('smart-merge 提交 message=' + latest.message + ' stats=' + JSON.stringify(latest.stats) + ' parents=' + JSON.stringify(latest.parents));
      summary.phase2SmartMergeCommit = { message: latest.message, stats: latest.stats, parents: latest.parents };
      if (smartCleanBranch) {
        H.assert(typeof latest.message === 'string' && latest.message.startsWith('smart-merge:'), 'smart-merge commit message 前缀正确: ' + latest.message);
        H.assert(latest.stats && latest.stats.added === 8, 'smart-merge 相对远端 added 精确为 8（B2 独有新增节点数），实际 ' + JSON.stringify(latest.stats));
        H.assert(latest.stats.deleted === 0, 'smart-merge 相对远端 deleted 为 0（未丢远端节点）: ' + JSON.stringify(latest.stats));
        H.assert(latest.stats.modified === 1, 'smart-merge 相对远端 modified 精确为 1（共用一标题取 B 版），实际 ' + latest.stats.modified);
        H.assert(
          latest.message.includes(`+${latest.stats.added}`) && latest.message.includes(`-${latest.stats.deleted}`),
          'commit message 中的统计数字与 stats 字段一致（非虚假统计）: ' + latest.message,
        );
        H.assert(
          Array.isArray(latest.parents) && latest.parents.some((p) => a2BaseCommits.includes(p)),
          'smart-merge commit 以 A2 远端 tip 为父提交（历史连续）',
        );
      }
    }

    logStep('阶段 2 步骤 5：B2 本地合并结果目录唯一/层级保留/跨夹 URL 不抽根断言');
    {
      const info = await inspectChrome(pageB2);
      const barKids = info.kids(info.barRootId);
      const foldersNamed = (t) => barKids.filter((n) => n.isFolder && n.title === t);
      H.assert(foldersNamed('共享资料').length === 1, 'B2 bar 下 共享资料 恰好 1 个，实际 ' + foldersNamed('共享资料').length);
      H.assert(foldersNamed('甲目录').length === 1, 'B2 bar 下 甲目录 恰好 1 个，实际 ' + foldersNamed('甲目录').length);
      H.assert(foldersNamed('乙目录').length === 1, 'B2 bar 下 乙目录 恰好 1 个，实际 ' + foldersNamed('乙目录').length);

      const sharedId = foldersNamed('共享资料')[0].id;
      const directSharedKids = info.kids(sharedId);
      for (const u of [uShared1, uShared2, uShared3, uBExtraInShared]) {
        H.assert(info.byUrl(u).length === 1, `B2 URL ${u} 全树恰好 1 个`);
        const node = info.byUrl(u)[0];
        H.assert(node.parentId === sharedId, `B2 URL ${u} 直接在合并后的 共享资料 内（未被搬根/重复）: chain=${info.chainTitles(node.id).join('/')}`);
      }
      void directSharedKids;
      const sDirInShared = info.kids(sharedId).filter((n) => n.isFolder && n.title === '子目录S');
      H.assert(sDirInShared.length === 1, 'B2 共享资料 下出现远端子目录S 且唯一');
      assert.deepStrictEqual(info.kids(sDirInShared[0].id).map((n) => n.url), [uS2, uS1], 'B2 子目录S 内按 [S-2, S-1] URL 顺序正确');
      assert.deepStrictEqual(info.kids(sDirInShared[0].id).map((n) => n.title), ['S-2', 'S-1']);

      const yiId = foldersNamed('乙目录')[0].id;
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uBEyiDirect)[0].id), ['乙目录', '乙直放'], 'B2 乙直放 在 乙目录 下');
      const yiSubInB = info.kids(yiId).filter((n) => n.isFolder && n.title === '乙子层');
      H.assert(yiSubInB.length === 1, 'B2 乙目录 下 乙子层 子文件夹存在且唯一');
      H.assert(info.byUrl(uBEyiZ).length === 1, 'B2 乙子书签 URL 唯一');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uBEyiZ)[0].id), ['乙目录', '乙子层', '乙子书签'], 'B2 三层 乙目录/乙子层/乙子书签 层级保留');

      const crossArr = info.byUrl(uCross);
      H.assert(crossArr.length === 1, 'B2 uCross 全局只有 1 个，实际 ' + crossArr.length);
      const crossNode = crossArr[0];
      H.assert(crossNode.parentId !== info.barRootId && crossNode.parentId !== info.otherRootId, 'B2 uCross 不在 bar/other 根目录');
      const crossParent = info.byId[crossNode.parentId];
      H.assert(crossParent && crossParent.isFolder && !crossParent.isRoot, 'B2 uCross 父节点是真实文件夹');
      assert.deepStrictEqual(info.chainTitles(crossNode.id), ['甲目录', '跨夹同URL'], 'B2 uCross 位于远端 甲目录 下');

      for (const [u, t] of [[uBRootExtra, 'B根独有'], [uRootShared, '根共享'], [uBPreBind, 'B2绑定前已有书签']]) {
        H.assert(info.byUrl(u).length === 1, `B2 ${t} URL 唯一`);
        H.assert(info.byUrl(u)[0].parentId === info.barRootId, `B2 ${t} 在 bar 根目录`);
      }
    }

    logStep('阶段 2 步骤 6：A2 拉取合并结果，映射稳定、共享 URL 不重复、新目录同步到 A2');
    const rA2pull = await H.syncNow(pageA2);
    await assertCleanReport(rA2pull, 'A2 拉取 smart-merge 结果');
    {
      const info = await inspectChrome(pageA2);
      const barKids = info.kids(info.barRootId);
      const sharedDirs = barKids.filter((n) => n.isFolder && n.title === '共享资料');
      H.assert(sharedDirs.length === 1, 'A2 上 共享资料 只有 1 个，实际 ' + sharedDirs.length);
      const sharedId = sharedDirs[0].id;
      for (const u of [uShared1, uShared2, uShared3]) {
        H.assert(info.byUrl(u).length === 1, `A2 共享 URL ${u} 全树计数恰好 1（未被删旧建新产生副本），实际 ${info.byUrl(u).length}`);
        const n = info.byUrl(u)[0];
        H.assert(n.parentId === sharedId, `A2 共享 URL ${u} 仍在 共享资料 原目录`);
      }
      H.assert(info.byUrl(uCross).length === 1, 'A2 uCross 全树计数恰好 1');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uCross)[0].id), ['甲目录', '跨夹同URL'], 'A2 uCross 在 甲目录 下');
      H.assert(info.byUrl(uJia1).length === 1, 'A2 uJia1 唯一');
      H.assert(info.byUrl(uRootShared).length === 1 && info.byUrl(uRootShared)[0].parentId === info.barRootId, 'A2 根共享 唯一且在 bar 根');

      const sDirA = info.kids(sharedId).filter((n) => n.isFolder && n.title === '子目录S');
      H.assert(sDirA.length === 1, 'A2 共享资料 下 子目录S 存在且唯一');
      assert.deepStrictEqual(info.kids(sDirA[0].id).map((n) => n.url), [uS2, uS1], 'A2 子目录S 内顺序仍为 [S-2, S-1]');

      const yiA = barKids.filter((n) => n.isFolder && n.title === '乙目录');
      H.assert(yiA.length === 1, 'A2 上 乙目录 只有 1 个');
      H.assert(info.byUrl(uBEyiZ).length === 1, 'A2 乙子书签 同步到达且唯一');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uBEyiZ)[0].id), ['乙目录', '乙子层', '乙子书签'], 'A2 上 乙目录/乙子层/乙子书签 层级完整');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uBExtraInShared)[0].id), ['共享资料', 'B在共享里的独有书签'], 'A2 上 B 独有书签在 共享资料 内');
    }

    logStep('阶段 2 步骤 7：A2/B2 最终收敛一致 + commits 幂等不增长');
    await H.syncNow(pageB2);
    await H.syncNow(pageA2);
    await convergePair(pageA2, pageB2, repo2, '阶段2步骤7 A2/B2 收敛', { allowConflict: false });
  } finally {
    await closeProfilesSafe([profA2, profB2]);
  }

  // 子阶段 2b：严格模式 smart-merge 与真实冲突页 radio 解决（关闭 A2/B2 后再开，保证同时最多 2 个 Chrome）
  await phase2StrictAndDomConflict(base);
}

async function phase2StrictAndDomConflict(base) {
  logStep('阶段 2 步骤 8：strictNodeConflict:true 的 smart-merge 接入 + conflicts.html 远端 radio DOM 解决');
  const repo2c = path.join(base, 'repo2c');
  fs.mkdirSync(repo2c, { recursive: true });

  const profC2 = await H.launchChromeProfile({ name: 'p2-C2', userDataDir: path.join(base, 'C2') });
  activeProfiles.push(profC2);
  const pageC2 = await H.prepareCleanProfile(profC2, '账号C2', { strictNodeConflict: true, autoSync: false });
  const profD2 = await H.launchChromeProfile({ name: 'p2-D2', userDataDir: path.join(base, 'D2') });
  activeProfiles.push(profD2);
  const pageD2 = await H.prepareCleanProfile(profD2, '账号D2', { strictNodeConflict: true, autoSync: false });

  const uC2Shared = 'https://ex.test/p2c/shared1';
  const uC2Deep = 'https://ex.test/p2c/deep-keep';
  const uC2D2Extra = 'https://ex.test/p2c/d2-extra-shared';
  const uC2D2Sub = 'https://ex.test/p2c/d2-sub';

  try {
    const stC2 = await bindLocalChecked(profC2, pageC2, repo2c);
    await H.updateSettings(pageC2, { autoSync: false, strictNodeConflict: true });
    const rootsC2 = await H.getChromeRootIds(pageC2);
    const shC2 = await H.createFolder(pageC2, { parentId: rootsC2.bar, title: '共享资料' });
    await H.createBookmark(pageC2, { parentId: shC2.id, title: '共用一', url: uC2Shared });
    const deepDirC2 = await H.createFolder(pageC2, { parentId: shC2.id, title: '深层目录' });
    await H.createBookmark(pageC2, { parentId: deepDirC2.id, title: '深层保留', url: uC2Deep });
    await H.sleep(500);
    const rC2push = await H.syncFirstPush(pageC2);
    await assertCleanReport(rC2push, 'C2 首次推送 repo2c', ['pushed', 'ok']);

    const rootsD2Init = await H.getChromeRootIds(pageD2);
    const shD2 = await H.createFolder(pageD2, { parentId: rootsD2Init.bar, title: '共享资料' });
    await H.createBookmark(pageD2, { parentId: shD2.id, title: 'D2本机共用一标题', url: uC2Shared });
    await H.createBookmark(pageD2, { parentId: shD2.id, title: 'D2在共享里的独有', url: uC2D2Extra });
    const d2Dir = await H.createFolder(pageD2, { parentId: rootsD2Init.bar, title: 'D2独有目录' });
    const d2Sub = await H.createFolder(pageD2, { parentId: d2Dir.id, title: 'D2子层' });
    await H.createBookmark(pageD2, { parentId: d2Sub.id, title: 'D2子书签', url: uC2D2Sub });
    await H.sleep(500);

    await bindLocalChecked(profD2, pageD2, repo2c, stC2.settings.localRepoId);
    await H.updateSettings(pageD2, { autoSync: false, strictNodeConflict: true });
    {
      const infoDPre = await inspectChrome(pageD2);
      H.assert(infoDPre.byUrl(uC2D2Extra).length === 1 && infoDPre.byUrl(uC2D2Sub).length === 1, 'D2 绑定后本机独有书签仍在（未被清空）');
      const stD = await H.sendBg(pageD2, { type: 'state.get' });
      H.assert(stD.settings.strictNodeConflict === true, 'D2 strictNodeConflict 确认为 true');
    }

    const rD2Gate = await H.syncNow(pageD2);
    H.assert(rD2Gate && rD2Gate.status === 'needs-onboarding', 'D2 strictNodeConflict 下 syncNow 返回 needs-onboarding: ' + JSON.stringify(rD2Gate));
    const obD2 = await runOnboardingHandled(pageD2, 'smart-merge', 'D2 strict smart-merge');
    const producedSmartConflict = obD2 && obD2.status === 'conflict';
    logInfo(
      `strictNodeConflict:true smart-merge onboarding 返回: status=${obD2.status} ok=${obD2.ok} message=${obD2.message}（是否产生接入冲突=${producedSmartConflict}）`,
    );

    if (producedSmartConflict) {
      await resolveConflictsViaRadioDom({ prof: profD2, controlPage: pageD2, choice: 'theirs' });
      await waitIdle(pageD2);
    } else {
      await assertCleanReport(obD2, 'D2 strict smart-merge 结果');
    }

    summary.phase2SmartStrict = {
      strictNodeConflict: true,
      onboardingStatus: obD2.status,
      producedSmartMergeConflict: Boolean(producedSmartConflict),
      note: producedSmartConflict
        ? '严格模式下产生了接入冲突并已通过真实 conflicts.html DOM 解决'
        : 'buildSmartAlignment 的 syntheticBase 字段投影自单侧(minStamp)且 Chrome 存储 URL 已规范化一致，merge 无双端同字段分歧，按设计干净自动合并（resolveSmartSession 决策落盘由 packages/shared/src/align.test.ts 单测覆盖）；下方另用真实并发冲突验证 conflicts.html 远端 radio DOM 路径',
    };
    if (!producedSmartConflict) {
      logInfo('说明：' + summary.phase2SmartStrict.note);
    }

    await convergePair(pageC2, pageD2, repo2c, '阶段2步骤8 smart-merge 后 C2/D2 收敛', { allowConflict: false });
    for (const [label, pg] of [['C2', pageC2], ['D2', pageD2]]) {
      const info = await inspectChrome(pg);
      const barKids = info.kids(info.barRootId);
      const shDirs = barKids.filter((n) => n.isFolder && n.title === '共享资料');
      H.assert(shDirs.length === 1, `${label} 共享资料 恰好 1 个`);
      const shId = shDirs[0].id;
      H.assert(info.byUrl(uC2Shared).length === 1 && info.byUrl(uC2Shared)[0].parentId === shId, `${label} 共用一合并为 1 个且在 共享资料 内`);
      H.assert(info.byUrl(uC2D2Extra).length === 1, `${label} D2在共享里的独有 URL 唯一`);
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uC2D2Extra)[0].id), ['共享资料', 'D2在共享里的独有'], `${label} D2独有书签 留在 共享资料 内未抽根`);
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uC2Deep)[0].id), ['共享资料', '深层目录', '深层保留'], `${label} 远端深层目录结构完整保留`);
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uC2D2Sub)[0].id), ['D2独有目录', 'D2子层', 'D2子书签'], `${label} 本机三层目录结构完整保留`);
    }

    logStep('阶段 2 步骤 8 补充：真实并发深层标题冲突 -> conflicts.html 每张卡片选「采用远端版本」radio + 提交按钮');
    const c2Deep = (await H.findBookmarksByUrl(pageC2, uC2Deep))[0];
    const d2Deep = (await H.findBookmarksByUrl(pageD2, uC2Deep))[0];
    H.assert(c2Deep && d2Deep, 'C2、D2 均有 深层保留 书签');
    await H.renameBookmark(pageC2, c2Deep.id, '深层标题C2改');
    await H.renameBookmark(pageD2, d2Deep.id, '深层标题D2改');
    await H.sleep(500);

    const rC2c = await H.syncNow(pageC2);
    await assertCleanReport(rC2c, 'C2 推送深层冲突标题');
    const rD2c = await H.syncNow(pageD2);
    H.assert(rD2c && rD2c.status === 'conflict', 'D2 拉取进入真实 conflict: ' + JSON.stringify(rD2c));

    const domRes = await resolveConflictsViaRadioDom({ prof: profD2, controlPage: pageD2, choice: 'theirs' });
    H.assert(domRes && domRes.sawSuccessText, '冲突页显示「冲突已解决」成功提示');
    summary.phase2NormalConflictRadioDom = domRes;

    const infoD2After = await inspectChrome(pageD2);
    const deepAfterD2 = infoD2After.byUrl(uC2Deep);
    H.assert(deepAfterD2.length === 1, 'D2 解决后深层书签唯一');
    H.assert(deepAfterD2[0].title === '深层标题C2改', 'D2 选「采用远端版本」后标题为远端 C2 的标题，实际 ' + deepAfterD2[0].title);
    assert.deepStrictEqual(infoD2After.chainTitles(deepAfterD2[0].id), ['共享资料', '深层目录', '深层标题C2改'], 'D2 解决后书签仍在深层目录而非根目录');

    await convergePair(pageC2, pageD2, repo2c, '阶段2步骤8 冲突DOM解决后 C2/D2 收敛', { allowConflict: false });
    logStep('阶段 2 全部通过');
  } finally {
    await closeProfilesSafe([profC2, profD2]);
  }
}

async function phase3() {
  logStep('================ 阶段 3：非空 B 首次接入 remote-wins 保留本机独有目录与书签并上传 ================');
  const base = path.join(runRoot, 'phase3');
  const repo3 = path.join(base, 'repo3');
  fs.mkdirSync(repo3, { recursive: true });

  const profA3 = await H.launchChromeProfile({ name: 'p3-A3', userDataDir: path.join(base, 'A3') });
  activeProfiles.push(profA3);
  const pageA3 = await H.prepareCleanProfile(profA3, '账号A3');
  const profB3 = await H.launchChromeProfile({ name: 'p3-B3', userDataDir: path.join(base, 'B3') });
  activeProfiles.push(profB3);
  const pageB3 = await H.prepareCleanProfile(profB3, '账号B3');

  const uR1 = 'https://ex.test/p3/r1';
  const uR2 = 'https://ex.test/p3/r2';
  const uRRoot = 'https://ex.test/p3/r-root';
  const uLocalSub = 'https://ex.test/p3/local-sub';
  const uLocal1 = 'https://ex.test/p3/local1';
  const uLocalInRDir = 'https://ex.test/p3/local-in-rdir';
  const uLocalRoot = 'https://ex.test/p3/local-root';

  try {
    logStep('阶段 3 步骤 1：A3 绑定 repo3 建远端结构并首推；B3 本机构造独有/同名目录与书签');
    const stA3 = await bindLocalChecked(profA3, pageA3, repo3);
    const repo3Id = stA3.settings.localRepoId;
    const rootsA3 = await H.getChromeRootIds(pageA3);
    const rDirA = await H.createFolder(pageA3, { parentId: rootsA3.bar, title: '远端目录' });
    await H.createBookmark(pageA3, { parentId: rDirA.id, title: '远1', url: uR1 });
    await H.createBookmark(pageA3, { parentId: rDirA.id, title: '远2', url: uR2 });
    await H.createBookmark(pageA3, { parentId: rootsA3.bar, title: '远端根书签', url: uRRoot });
    await H.sleep(500);
    const rA3push = await H.syncFirstPush(pageA3);
    await assertCleanReport(rA3push, 'A3 首推 repo3', ['pushed', 'ok']);

    const rootsB3Init = await H.getChromeRootIds(pageB3);
    const localOnlyDirB = await H.createFolder(pageB3, { parentId: rootsB3Init.bar, title: '本机独有目录' });
    const localSubDirB = await H.createFolder(pageB3, { parentId: localOnlyDirB.id, title: '本机子目录' });
    await H.createBookmark(pageB3, { parentId: localSubDirB.id, title: '本机子书签', url: uLocalSub });
    await H.createBookmark(pageB3, { parentId: localOnlyDirB.id, title: '本机独有1', url: uLocal1 });

    const sameRDirB = await H.createFolder(pageB3, { parentId: rootsB3Init.bar, title: '远端目录' });
    await H.createBookmark(pageB3, { parentId: sameRDirB.id, title: '远1', url: uR1 });
    await H.createBookmark(pageB3, { parentId: sameRDirB.id, title: '本机在远端目录里的独有书签', url: uLocalInRDir });
    await H.createBookmark(pageB3, { parentId: rootsB3Init.bar, title: '本机根独有', url: uLocalRoot });
    await H.sleep(500);

    logStep('阶段 3 步骤 2：B3 绑定 repo3 -> needs-onboarding -> remote-wins 接入');
    await bindLocalChecked(profB3, pageB3, repo3, repo3Id);
    {
      const infoBPre = await inspectChrome(pageB3);
      for (const u of [uLocalSub, uLocal1, uLocalInRDir, uLocalRoot]) {
        H.assert(infoBPre.byUrl(u).length === 1, `B3 绑定后本机书签 ${u} 保留且唯一`);
      }
      H.assert(infoBPre.byUrl(uR2).length === 0, '接入前 B3 尚未拉入远端 远2');
    }

    const rB3Gate = await H.syncNow(pageB3);
    H.assert(rB3Gate && rB3Gate.status === 'needs-onboarding', 'B3 remote-wins 前 syncNow 返回 needs-onboarding: ' + JSON.stringify(rB3Gate));
    const obB3 = await runOnboardingHandled(pageB3, 'remote-wins', 'B3 remote-wins');
    await assertCleanReport(obB3, 'B3 remote-wins 接入结果');
    logInfo('B3 remote-wins onboarding 报告: status=' + obB3.status + ' message=' + obB3.message);

    {
      const allCommits = H.readLocalCommits(repo3);
      const target =
        allCommits.find((c) => obB3.commitId && c.id === obB3.commitId) ||
        allCommits.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
      H.assert(target, 'repo3 磁盘找到 remote-wins 接入提交');
      logInfo(`remote-wins commit message=${target.message} stats=${JSON.stringify(target.stats)}`);
      H.assert(target.message.includes('remote-wins'), 'commit message 标识 remote-wins: ' + target.message);
      H.assert(target.stats && target.stats.deleted === 0, 'remote-wins 合并未删除远端已有节点: ' + JSON.stringify(target.stats));
    }

    await H.syncNow(pageB3);

    logStep('阶段 3 步骤 3：B3 Chrome 结构断言（远端目录合并、本机独有目录树完整、根书签保留）');
    {
      const info = await inspectChrome(pageB3);
      const barKids = info.kids(info.barRootId);
      const rDirs = barKids.filter((n) => n.isFolder && n.title === '远端目录');
      H.assert(rDirs.length === 1, 'B3 bar 下 远端目录 恰好 1 个（同名目录已合并），实际 ' + rDirs.length);
      const rDirId = rDirs[0].id;
      for (const u of [uR1, uR2, uLocalInRDir]) {
        H.assert(info.byUrl(u).length === 1, `B3 ${u} 全树恰好 1 个`);
        H.assert(info.byUrl(u)[0].parentId === rDirId, `B3 ${u} 在 远端目录 内，实际 chain=${info.chainTitles(info.byUrl(u)[0].id).join('/')}`);
      }
      assert.deepStrictEqual(
        info.kids(rDirId).map((n) => n.title),
        ['远1', '远2', '本机在远端目录里的独有书签'],
        'B3 远端目录 内顺序：远端顺序在前、本机额外项保留在后',
      );

      const lDirs = barKids.filter((n) => n.isFolder && n.title === '本机独有目录');
      H.assert(lDirs.length === 1, 'B3 本机独有目录 存在且唯一');
      H.assert(info.byUrl(uLocal1).length === 1 && info.byUrl(uLocal1)[0].parentId === lDirs[0].id, 'B3 本机独有1 在 本机独有目录 下');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uLocal1)[0].id), ['本机独有目录', '本机独有1']);
      assert.deepStrictEqual(info.byUrl(uLocalSub).length, 1);
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uLocalSub)[0].id), ['本机独有目录', '本机子目录', '本机子书签'], 'B3 本机独有目录/本机子目录/本机子书签 三层完整未拍平');
      H.assert(info.byUrl(uLocalRoot).length === 1 && info.byUrl(uLocalRoot)[0].parentId === info.barRootId, 'B3 本机根独有 在 bar 根');
      H.assert(info.byUrl(uRRoot).length === 1 && info.byUrl(uRRoot)[0].parentId === info.barRootId, 'B3 远端根书签 在 bar 根');
    }

    logStep('阶段 3 步骤 4：A3 拉取到 B3 上传的本机额外项，双端最终完全一致');
    const rA3pull = await H.syncNow(pageA3);
    await assertCleanReport(rA3pull, 'A3 拉取 remote-wins 合并结果');
    {
      const info = await inspectChrome(pageA3);
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uLocalSub)[0].id), ['本机独有目录', '本机子目录', '本机子书签'], 'A3 已同步到 本机独有目录/本机子目录/本机子书签');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uLocal1)[0].id), ['本机独有目录', '本机独有1'], 'A3 本机独有1 在 本机独有目录 下');
      assert.deepStrictEqual(info.chainTitles(info.byUrl(uLocalInRDir)[0].id), ['远端目录', '本机在远端目录里的独有书签'], 'A3 本机在远端目录里的独有书签 在 远端目录 下');
      H.assert(info.byUrl(uLocalRoot).length === 1 && info.byUrl(uLocalRoot)[0].parentId === info.barRootId, 'A3 本机根独有 同步到 bar 根');
      H.assert(info.byUrl(uR1).length === 1 && info.byUrl(uR2).length === 1, 'A3 远1/远2 仍各恰好 1 个');
    }

    await convergePair(pageA3, pageB3, repo3, '阶段3 A3/B3 最终收敛', { allowConflict: false });
    summary.phase3Commits = countRepoCommits(repo3);
    logStep('阶段 3 全部通过');
  } finally {
    await closeProfilesSafe([profA3, profB3]);
  }
}

let runRoot = null;
const activeProfiles = [];

async function main() {
  const startedAt = Date.now();
  if (!fs.existsSync(path.join(H.EXT_DIR, 'manifest.json'))) {
    throw new Error('未找到已构建扩展 ' + H.EXT_DIR + '，请先运行 npm run build');
  }

  runRoot = H.makeRunRoot('structure');
  let exitCode = 0;
  logStep('runRoot=' + runRoot);

  try {
    await phase1();
    await phase2();
    await phase3();
  } catch (err) {
    exitCode = 1;
    console.error('\n================ STRUCTURE ORDER E2E FAILED ================');
    console.error(err && err.stack ? err.stack : err);
    const allPages = [];
    for (const p of activeProfiles) {
      try {
        for (const pg of p.context.pages()) allPages.push(pg);
      } catch {
        // ignore
      }
    }
    const saved = await H.dumpFailureArtifacts({ pages: allPages, label: 'structure-failure' }).catch(() => []);
    if (saved.length) console.error('失败现场截图/HTML（保存在 .tmp-e2e/failure-artifacts）:\n' + saved.join('\n'));
    for (const pg of allPages.slice(0, 8)) {
      if (pg.isClosed()) continue;
      try {
        const txt = await pg.locator('body').innerText({ timeout: 3000 });
        console.error('--- page ' + pg.url() + ' 文本摘要 ---\n' + txt.slice(0, 1200));
      } catch {
        // ignore
      }
    }
    console.error('失败 runRoot 保留供排查: ' + runRoot);
    console.error('===========================================================\n');
  } finally {
    await closeProfilesSafe(activeProfiles);
    if (exitCode === 0) {
      await H.removeDirWithRetry(runRoot, { retries: 8, delayMs: 600 });
    }
  }

  summary.durationMs = Date.now() - startedAt;
  summary.runRootCleaned = runRoot ? !fs.existsSync(runRoot) : true;
  if (exitCode === 0 && !summary.runRootCleaned) {
    exitCode = 1;
    console.error('临时目录未能完全清理: ' + runRoot);
  }
  if (exitCode === 0) {
    console.log('\nSTRUCTURE ORDER E2E PASSED');
    console.log('SUMMARY ' + JSON.stringify(summary));
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('STRUCTURE ORDER E2E 顶层未捕获异常:', err);
    process.exit(1);
  });
}

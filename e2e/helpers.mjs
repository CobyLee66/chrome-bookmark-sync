import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const EXT_DIR = path.join(ROOT, 'extension', 'dist');
export const TMP_E2E_ROOT = path.join(ROOT, '.tmp-e2e');

export function makeRunRoot(prefix) {
  const dirName = prefix + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const runRoot = path.join(TMP_E2E_ROOT, dirName);
  fs.mkdirSync(runRoot, { recursive: true });
  return runRoot;
}

export function getExtensionId() {
  const manifestPath = path.join(ROOT, 'extension', 'public', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.key || typeof manifest.key !== 'string') {
    throw new Error('manifest.json 缺少 key 字段: ' + manifestPath);
  }
  const der = Buffer.from(manifest.key, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

export async function getBrowserPid(context) {
  const browser = context.browser();
  if (!browser) throw new Error('未获取到 browser 实例');
  const session = await browser.newBrowserCDPSession();
  try {
    const info = await session.send('SystemInfo.getProcessInfo');
    const procs = (info && info.processInfo) || [];
    const main = procs.find((p) => p && p.type === 'browser');
    if (!main || typeof main.id !== 'number') {
      throw new Error('SystemInfo.getProcessInfo 未找到 browser 进程: ' + JSON.stringify(procs));
    }
    return main.id;
  } finally {
    await session.detach().catch(() => {});
  }
}

export async function launchChromeProfile({ name, userDir, userDataDir }) {
  const dir = userDataDir || userDir;
  if (!dir) throw new Error('launchChromeProfile 需要 userDataDir');
  const absUserDir = path.resolve(dir);
  if (!absUserDir.startsWith(TMP_E2E_ROOT + path.sep)) {
    throw new Error('userDataDir 必须放在项目 .tmp-e2e 下: ' + absUserDir);
  }
  fs.mkdirSync(absUserDir, { recursive: true });
  const extensionId = getExtensionId();
  const context = await chromium.launchPersistentContext(absUserDir, {
    channel: 'chrome',
    headless: false,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--no-first-run', '--no-default-browser-check'],
    timeout: 90000,
  });

  let browserPid = 0;
  try {
    const browser = context.browser();
    const session = await browser.newBrowserCDPSession();
    const loaded = await session.send('Extensions.loadUnpacked', { path: EXT_DIR });
    await session.detach().catch(() => {});
    if (!loaded || loaded.id !== extensionId) {
      throw new Error('加载扩展 ID 不一致: ' + JSON.stringify(loaded) + ' 预期 ' + extensionId);
    }
    browserPid = await getBrowserPid(context);
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }

  let closed = false;
  return {
    name: name || path.basename(absUserDir),
    context,
    extensionId,
    userDataDir: absUserDir,
    browserPid,
    close: async () => {
      if (closed) return;
      closed = true;
      await context.close().catch(() => {});
      if (browserPid && browserPid !== 38756) {
        await sleep(1200);
        if (isProcessAlive(browserPid)) {
          try {
            spawnSync('taskkill', ['/PID', String(browserPid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
          } catch {
            // best-effort
          }
        }
      }
    },
  };
}

export function extUrl(extensionId, file = 'options.html') {
  return 'chrome-extension://' + extensionId + '/' + String(file).replace(/^\//, '');
}

export async function openExtPage(context, extensionId, pageFile = 'options.html') {
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  await page.goto(extUrl(extensionId, pageFile));
  await page.waitForLoadState('domcontentloaded');
  await page
    .waitForFunction(() => typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.id), null, {
      timeout: 15000,
    })
    .catch(() => {});
  return page;
}

export async function sendBg(page, request) {
  page.setDefaultTimeout(90000);
  const resp = await page.evaluate(
    (req) =>
      new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage(req, (r) => {
            const lastErr = chrome.runtime.lastError;
            if (lastErr) {
              resolve({
                ok: false,
                error: { kind: 'runtime-last-error', message: String(lastErr.message || lastErr) },
              });
              return;
            }
            resolve(r === undefined ? null : r);
          });
        } catch (e) {
          resolve({
            ok: false,
            error: { kind: 'exception', message: String(e && e.message ? e.message : e) },
          });
        }
      }),
    request,
  );

  if (resp && resp.ok === true) return resp.data;

  const info = resp && typeof resp === 'object' ? resp.error : undefined;
  const detail = JSON.stringify(info || resp);
  const msg =
    info && info.message
      ? `${info.message} ${detail}`
      : `后台请求失败 (${request && request.type}): ${detail}`;
  const err = new Error(msg);
  if (info && info.kind) err.kind = info.kind;
  if (info && typeof info === 'object') err.errorInfo = info;
  throw err;
}

export async function updateSettings(page, patch) {
  return sendBg(page, { type: 'settings.update', patch });
}

export async function getBookmarkTree(page) {
  return page.evaluate(() => chrome.bookmarks.getTree());
}

export async function getChromeRootIds(page) {
  return page.evaluate(async () => {
    const tree = await chrome.bookmarks.getTree();
    const roots = (tree[0] && tree[0].children) || [];
    const byType = (ft) => roots.find((r) => r.folderType === ft);
    const barNode = byType('bookmarks-bar') || roots[0] || null;
    const otherNode = (byType('other') || roots.find((r) => r !== barNode)) || null;
    const mobileNode = (byType('mobile') || roots.find((r) => r.folderType === 'mobile')) || null;
    return {
      bar: barNode ? barNode.id : null,
      other: otherNode ? otherNode.id : null,
      mobile: mobileNode ? mobileNode.id : null,
    };
  });
}

export async function createBookmark(page, { parentId, title, url, underBar = true }) {
  let pid = parentId;
  if (!pid) {
    const roots = await getChromeRootIds(page);
    pid = underBar ? roots.bar || roots.other : roots.other || roots.bar;
  }
  const node = await page.evaluate(
    (p) => chrome.bookmarks.create({ parentId: p.parentId, title: p.title, url: p.url }),
    { parentId: pid, title, url },
  );
  return { id: node.id, parentId: node.parentId, title: node.title, url: node.url };
}

export async function createFolder(page, { parentId, title, underBar = true }) {
  let pid = parentId;
  if (!pid) {
    const roots = await getChromeRootIds(page);
    pid = underBar ? roots.bar || roots.other : roots.other || roots.bar;
  }
  const node = await page.evaluate(
    (p) => chrome.bookmarks.create({ parentId: p.parentId, title: p.title }),
    { parentId: pid, title },
  );
  return { id: node.id, parentId: node.parentId, title: node.title };
}

export async function renameBookmark(page, id, newTitle) {
  return page.evaluate(
    (p) => chrome.bookmarks.update(p.id, { title: p.newTitle }),
    { id, newTitle },
  );
}

export async function updateBookmarkUrl(page, id, url) {
  return page.evaluate((p) => chrome.bookmarks.update(p.id, { url: p.url }), { id, url });
}

export async function removeBookmark(page, id, recursive = false) {
  const useTree =
    typeof recursive === 'object' && recursive !== null
      ? Boolean(recursive.recursive || recursive.removeTree)
      : Boolean(recursive);
  if (useTree) {
    return page.evaluate((nid) => chrome.bookmarks.removeTree(nid), id);
  }
  return page.evaluate((nid) => chrome.bookmarks.remove(nid), id);
}

export async function removeBookmarkTree(page, id) {
  return page.evaluate((nid) => chrome.bookmarks.removeTree(nid), id);
}

function flattenBookmarkNodes(tree) {
  const out = [];
  const walk = (nodes, parentIdFallback) => {
    for (const n of nodes || []) {
      out.push({
        id: n.id,
        title: n.title,
        url: n.url,
        parentId: n.parentId !== undefined ? n.parentId : parentIdFallback,
        index: n.index,
        folderType: n.folderType,
      });
      if (n.children) walk(n.children, n.id);
    }
  };
  walk(tree, undefined);
  return out;
}

export async function findBookmarksByUrl(page, url) {
  const tree = await getBookmarkTree(page);
  return flattenBookmarkNodes(tree)
    .filter((b) => b.url === url)
    .map((b) => ({ id: b.id, title: b.title, url: b.url, parentId: b.parentId, index: b.index }));
}

export async function findBookmarkByTitle(page, title) {
  const tree = await getBookmarkTree(page);
  return flattenBookmarkNodes(tree)
    .filter((b) => b.title === title)
    .map((b) => ({
      id: b.id,
      title: b.title,
      ...(b.url !== undefined ? { url: b.url } : {}),
      parentId: b.parentId,
      index: b.index,
    }));
}

export async function clearAllBookmarksInEnabledRoots(page) {
  return page.evaluate(async () => {
    const tree = await chrome.bookmarks.getTree();
    const roots = (tree[0] && tree[0].children) || [];
    const byType = (ft) => roots.find((r) => r.folderType === ft);
    const bar = byType('bookmarks-bar') || roots[0];
    const other = byType('other') || roots.find((r) => r !== bar) || roots[1];
    const mobile = byType('mobile');
    const targets = [bar, other, mobile].filter(Boolean);
    const seen = new Set();
    let removed = 0;
    for (const r of targets) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const children = (r.children || []).map((c) => c.id);
      for (const cid of children) {
        await chrome.bookmarks.removeTree(cid);
        removed += 1;
      }
    }
    return removed;
  });
}

export async function prepareCleanProfile(prof, label, extraPatch = {}) {
  const page = await openExtPage(prof.context, prof.extensionId, 'options.html');
  await updateSettings(page, { autoSync: false, backendType: 'local-file', profileLabel: label, ...extraPatch });
  await clearAllBookmarksInEnabledRoots(page);
  await sleep(600);
  await clearAllBookmarksInEnabledRoots(page);
  await updateSettings(page, { autoSync: false });
  return page;
}

export async function syncNow(page, { confirmLargeDelete = true } = {}) {
  return sendBg(page, { type: 'sync.now', confirmLargeDelete });
}

export function extractConflicts(conflictData) {
  if (Array.isArray(conflictData)) return conflictData;
  if (conflictData && Array.isArray(conflictData.conflicts)) return conflictData.conflicts;
  return [];
}

export async function getConflictsCount(page) {
  const data = await sendBg(page, { type: 'conflicts.get' });
  return extractConflicts(data).length;
}

export function assert(cond, msg) {
  if (!cond) {
    const text = typeof msg === 'function' ? msg() : msg;
    throw new Error(text || '断言失败');
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForCondition(fn, opts = {}) {
  const timeoutMs = opts.timeoutMs || 15000;
  const intervalMs = opts.intervalMs || 300;
  const description = opts.description || '条件成立';
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  let lastError;
  while (Date.now() < deadline) {
    try {
      lastValue = await fn();
      lastError = undefined;
      if (lastValue) return lastValue;
    } catch (e) {
      lastError = e;
    }
    await sleep(intervalMs);
  }
  let extra = '';
  if (lastError) {
    extra = '，最后错误: ' + (lastError.message || String(lastError));
  } else {
    extra = '，最后值: ' + JSON.stringify(lastValue);
  }
  throw new Error('等待超时 (' + timeoutMs + 'ms): ' + description + extra);
}

export function countFilesInDir(dirPath, suffix = '.json') {
  if (!fs.existsSync(dirPath)) return 0;
  let names;
  try {
    names = fs.readdirSync(dirPath);
  } catch {
    return 0;
  }
  return names.filter((n) => {
    if (!n.endsWith(suffix)) return false;
    try {
      return fs.statSync(path.join(dirPath, n)).isFile();
    } catch {
      return false;
    }
  }).length;
}

export function readLocalCommits(repoDir) {
  const dir = path.join(repoDir, 'commits');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

export async function syncFreshProfileFromRemote(page, mode = 'remote-wins', syncOpts = {}) {
  let report = await syncNow(page, syncOpts);
  if (report && report.status === 'needs-onboarding') {
    const ob = await sendBg(page, { type: 'onboarding.run', mode });
    assert(ob && ob.ok !== false && ob.status !== 'error', '首次接入失败: ' + JSON.stringify(ob));
    report = await syncNow(page, syncOpts);
  }
  return report;
}

export async function syncFirstPush(page, syncOpts = {}) {
  let report = await syncNow(page, syncOpts);
  if (report && report.status === 'needs-onboarding') {
    const ob = await sendBg(page, { type: 'onboarding.run', mode: 'local-wins' });
    assert(ob && ob.ok !== false && ob.status !== 'error', '本机首次接入失败: ' + JSON.stringify(ob));
    report = await syncNow(page, syncOpts);
  }
  return report;
}

export async function removeDirWithRetry(dirPath, opts = {}) {
  const retries = opts.retries || 6;
  const delayMs = opts.delayMs || 600;
  for (let i = 0; i < retries; i++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      if (!fs.existsSync(dirPath)) return true;
    } catch {
      // retry below
    }
    await sleep(delayMs);
  }
  if (fs.existsSync(dirPath)) {
    console.warn('[e2e] 警告: 临时目录清理未完全成功: ' + dirPath);
    return false;
  }
  return true;
}

function runPickFolderScript(psScriptPath, targetRepoPath, browserPid, timeoutSeconds, killAfterMs) {
  return new Promise((resolve, reject) => {
    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-STA',
      '-File',
      psScriptPath,
      '-TargetPath',
      targetRepoPath,
      '-BrowserPid',
      String(browserPid),
      '-TimeoutSeconds',
      String(timeoutSeconds),
    ];
    const child = spawn('powershell.exe', args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        // ignore
      }
      reject(new Error('pick-folder.ps1 超时未退出\nSTDOUT:\n' + stdout + '\nSTDERR:\n' + stderr));
    }, killAfterMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function pollLocalFolderBound(page, targetRepoPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    try {
      const st = await sendBg(page, { type: 'state.get' });
      lastState = st;
      const s = st && st.settings;
      const perm = st && st.env ? st.env.folderPermission : undefined;
      if (s && s.backendType === 'local-file' && s.localRepoDir && s.localRepoId && perm === 'granted') {
        return st;
      }
    } catch {
      // retry while background is busy
    }
    await sleep(800);
  }
  const brief = lastState
    ? JSON.stringify({ settings: lastState.settings, env: lastState.env })
    : '(no state)';
  throw new Error('本地文件夹绑定或权限轮询超时（目录 ' + targetRepoPath + '），最后状态: ' + brief);
}

export async function selectLocalRepoFolderViaUi(profileOrContext, page, targetRepoPath) {
  const context = profileOrContext.context || profileOrContext;
  const absTarget = path.resolve(targetRepoPath);
  if (!absTarget.startsWith(TMP_E2E_ROOT + path.sep)) {
    throw new Error('本地仓库目录必须在项目 .tmp-e2e 下: ' + absTarget);
  }
  fs.mkdirSync(absTarget, { recursive: true });
  const psScriptPath = path.join(ROOT, 'e2e', 'pick-folder.ps1');
  assert(fs.existsSync(psScriptPath), '缺少脚本 ' + psScriptPath);

  await updateSettings(page, { autoSync: false, backendType: 'local-file' });
  await page.bringToFront().catch(() => {});
  await page.evaluate(() => {
    location.hash = '#repo';
  });
  await sleep(500);

  const btnRegex = /选择本地仓库文件夹|重新选择文件夹/;
  let btn = page.getByRole('button', { name: btnRegex }).first();
  const visibleAtStart = await btn.isVisible().catch(() => false);
  if (!visibleAtStart) {
    const tab = page.getByRole('tab', { name: '本地文件夹仓库' }).first();
    if (await tab.count()) {
      await tab.click({ timeout: 10000 }).catch(() => {});
      await sleep(300);
    }
  }

  const browserPid = profileOrContext.browserPid || (await getBrowserPid(context));
  assert(browserPid > 0 && browserPid !== 38756, '测试浏览器 PID 非法: ' + browserPid);

  let lastErr = null;
  let lastLog = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.bringToFront();
    await page.evaluate(() => {
      location.hash = '#repo';
    });
    btn = page.getByRole('button', { name: btnRegex }).first();
    await btn.waitFor({ state: 'visible', timeout: 30000 });
    await btn.scrollIntoViewIfNeeded();
    await sleep(500);
    await page.bringToFront();

    const box = await btn.boundingBox();
    assert(box && box.width > 0 && box.height > 0, '按钮 boundingBox 异常: ' + JSON.stringify(box));
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    const cdp = await context.newCDPSession(page);
    try {
      const pressed = cdp
        .send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
        .catch(() => {});
      const released = pressed.then(() =>
        cdp
          .send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
          .catch(() => {}),
      );
      await Promise.race([released, sleep(4000)]);
    } finally {
      await Promise.race([cdp.detach(), sleep(2000)]).catch(() => {});
    }

    const psRes = await runPickFolderScript(psScriptPath, absTarget, browserPid, 30, 100000);
    lastLog = 'exit=' + psRes.code + '\nSTDOUT:\n' + psRes.stdout + '\nSTDERR:\n' + psRes.stderr;
    if (psRes.code !== 0) {
      lastErr = new Error('pick-folder.ps1 退出码非 0: ' + psRes.code);
      console.warn('[selectLocalRepoFolder] 第 ' + attempt + ' 次 PowerShell 非 0，重试');
      continue;
    }

    try {
      const st = await pollLocalFolderBound(page, absTarget, 30000);
      await updateSettings(page, { autoSync: false });
      return st;
    } catch (err) {
      lastErr = err;
      console.warn('[selectLocalRepoFolder] 第 ' + attempt + ' 次状态轮询失败: ' + err.message + '\n' + lastLog);
      await sleep(1000);
    }
  }

  throw new Error(
    '通过 UI 选择本地仓库文件夹失败: ' +
      (lastErr ? lastErr.message : '') +
      '\n最后 PowerShell 输出:\n' +
      lastLog,
  );
}

export async function dumpFailureArtifacts(opts = {}) {
  const pages = opts.pages || [];
  const contexts = opts.contexts || [];
  const label = opts.label || 'failure';
  const artifactDir = opts.artifactDir || path.join(TMP_E2E_ROOT, 'failure-artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  const stamp = (label + '-' + Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
  const allPages = new Set(pages.filter(Boolean));
  for (const ctx of contexts.filter(Boolean)) {
    for (const p of ctx.pages()) allPages.add(p);
  }
  const saved = [];
  let idx = 0;
  for (const p of allPages) {
    idx += 1;
    if (p.isClosed()) continue;
    try {
      const pngPath = path.join(artifactDir, stamp + '-page' + idx + '.png');
      await p.screenshot({ path: pngPath, fullPage: true, timeout: 8000 });
      saved.push(pngPath);
    } catch {
      // ignore screenshot error
    }
    if (pages.includes(p)) {
      try {
        const html = await p.content();
        const htmlPath = path.join(artifactDir, stamp + '-page' + idx + '.html');
        fs.writeFileSync(htmlPath, html, 'utf8');
        saved.push(htmlPath);
      } catch {
        // ignore
      }
    }
  }
  return saved;
}

export async function resolveConflictsViaDom(opts) {
  const page = opts.page;
  const controlPage = opts.controlPage || page;
  const customTitle = opts.customTitle || '统一解决标题R';
  const expectedTextFragments = opts.expectedText || [];
  const timeoutMs = opts.timeoutMs || 60000;
  const artifactDir = opts.artifactDir || path.join(TMP_E2E_ROOT, 'conflict-artifacts');
  const ui = opts.ui || {};
  const customBtnName = ui.customButtonName || /自定义编辑/;
  const customLabelRe = ui.customTitleLabelRegex || /自定义标题/;
  const submitName = ui.submitButtonRegex || /提交解决方案并同步/;
  const successRe = ui.successTextRegex || /冲突已解决/;

  const failWithDiagnostics = async (reason) => {
    let snippet = '';
    try {
      if (!page.isClosed()) {
        const html = await page.content();
        snippet = html.slice(0, 10000);
      }
    } catch {
      snippet = '(无法读取页面 HTML)';
    }
    const saved = await dumpFailureArtifacts({
      pages: [page, controlPage],
      label: 'conflict-ui-fail',
      artifactDir,
    }).catch(() => []);
    console.error('========== 冲突页 DOM 诊断 ==========');
    console.error('原因:', reason);
    if (saved.length) console.error('截图文件:', saved.join(', '));
    console.error('HTML 片段:\n' + snippet);
    console.error('====================================');
    throw new Error('冲突页 DOM 操作失败: ' + reason);
  };

  try {
    await page.bringToFront().catch(() => {});
    await page.waitForSelector('article.conflict-card', { state: 'visible', timeout: 30000 });

    await waitForCondition(
      async () => {
        const bodyText = await page.locator('body').innerText().catch(() => '');
        if (expectedTextFragments.length === 0) return bodyText.length > 0;
        for (const frag of expectedTextFragments) {
          if (bodyText.includes(frag)) return true;
        }
        return false;
      },
      { timeoutMs: 20000, description: '冲突页出现预期文本' },
    ).catch((e) => failWithDiagnostics(e.message));

    const cg = await sendBg(controlPage, { type: 'conflicts.get' });
    const conflicts = extractConflicts(cg);
    assert(conflicts.length > 0, '冲突页对应后台 conflicts 非空');

    const cards = page.locator('article.conflict-card');
    const cardCount = await cards.count();
    assert(cardCount === conflicts.length, `页面冲突卡片数 (${cardCount}) 与后台冲突数 (${conflicts.length}) 一致`);

    for (let i = 0; i < cardCount; i++) {
      const card = cards.nth(i);
      const cardTitle = i === 0 ? customTitle : customTitle + '-' + (i + 1);
      const titleInputFirst = card.getByLabel(customLabelRe).first();
      const alreadyOpen = await titleInputFirst.isVisible().catch(() => false);
      if (!alreadyOpen) {
        const btn = card.getByRole('button', { name: customBtnName }).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click({ timeout: 15000 });
      }

      let field = card.getByLabel(customLabelRe).first();
      try {
        await field.waitFor({ state: 'visible', timeout: 8000 });
      } catch {
        field = card.locator('.custom-panel input[type="text"]').first();
        await field.waitFor({ state: 'visible', timeout: 8000 });
      }
      await field.fill(cardTitle);
      await sleep(150);

      const textInputs = card.locator('.custom-panel input[type="text"]');
      const inputCount = await textInputs.count();
      if (inputCount >= 2) {
        const urlInput = textInputs.nth(1);
        const urlVal = await urlInput.inputValue();
        if (!urlVal) {
          const oursUrl =
            (conflicts[i].ours && conflicts[i].ours.node && conflicts[i].ours.node.url) ||
            (conflicts[i].base && conflicts[i].base.node && conflicts[i].base.node.url) ||
            'https://example.com/';
          await urlInput.fill(oursUrl);
        }
      }

      const unresolvedAttr = await card.getAttribute('data-conflict-unresolved');
      assert(unresolvedAttr === 'false', `第 ${i} 张卡片自定义方案未生效 (unresolved=${unresolvedAttr})`);
      const finalVal = await field.inputValue();
      assert(finalVal === cardTitle, `第 ${i} 张卡片标题输入值不一致: ${finalVal} != ${cardTitle}`);
    }

    let submitBtn = page.getByRole('button', { name: submitName }).first();
    if (!(await submitBtn.count())) {
      submitBtn = page.locator('.conflicts-sticky-footer button').last();
    }
    await submitBtn.scrollIntoViewIfNeeded();
    await submitBtn.click({ timeout: 20000 });

    let sawSuccessText = false;
    let lastPageMsg = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!page.isClosed()) {
        const t = await page.locator('body').innerText().catch(() => '');
        if (successRe.test(t)) sawSuccessText = true;
        lastPageMsg = t.slice(0, 500);
      }
      const data = await sendBg(controlPage, { type: 'conflicts.get' }).catch(() => null);
      if (data && extractConflicts(data).length === 0) {
        const sDeadline = Date.now() + 8000;
        while (!sawSuccessText && Date.now() < sDeadline) {
          await sleep(300);
          const t = await page.locator('body').innerText().catch(() => '');
          if (successRe.test(t)) sawSuccessText = true;
        }
        console.log('[e2e] 冲突页真实 DOM 自定义方案已提交并同步完成，sawSuccessText=' + sawSuccessText);
        return { resolvedTitle: customTitle, method: 'custom', sawSuccessText };
      }
      await sleep(500);
    }
    await failWithDiagnostics('提交后冲突未清空，最后页面文本: ' + lastPageMsg);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (msg.startsWith('冲突页 DOM 操作失败:')) throw err;
    await failWithDiagnostics(msg);
  }
  return null;
}

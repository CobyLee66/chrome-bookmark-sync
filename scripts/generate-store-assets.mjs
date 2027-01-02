import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as H from '../e2e/helpers.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT_DIR = path.join(ROOT, 'store', 'assets');
const KEEP = process.argv.includes('--keep');

const EMAIL_A = 'account-a@example.com';
const EMAIL_B = 'account-b@example.com';
const VIEW_W = 1280;
const VIEW_H = 800;

const CONFLICT_TARGETS = [
  {
    url: 'https://github.com/',
    base: 'GitHub 主页',
    a: 'GitHub 开源社区',
    b: 'GitHub 代码托管',
  },
  {
    url: 'https://developer.mozilla.org/',
    base: 'MDN 文档',
    a: 'MDN Web 开发文档',
    b: 'MDN 前端技术文档',
  },
  {
    url: 'https://developer.chrome.com/docs',
    base: '开发者文档',
    a: 'Chrome 扩展开发文档',
    b: 'Chrome 开发者指南',
  },
];

function assertPngSize(filePath, expectedW, expectedH) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  H.assert(buf.length > 24 && buf.subarray(0, 8).equals(sig), '不是有效 PNG 文件: ' + filePath);
  H.assert(buf.toString('ascii', 12, 16) === 'IHDR', 'PNG 缺少 IHDR: ' + filePath);
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  H.assert(w === expectedW && h === expectedH, `PNG 尺寸不正确 (${filePath}): ${w}x${h}，预期 ${expectedW}x${expectedH}`);
  return { width: w, height: h, bytes: buf.length };
}

async function assertPrivacy(page, label, opts = {}) {
  const { topbarEmail, viewportRequiredEmails = [] } = opts;
  const text = await page.locator('body').innerText();
  const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  for (const email of emails) {
    H.assert(email === EMAIL_A || email === EMAIL_B, `${label} 出现非演示邮箱（隐私红线）: ${email}`);
  }
  if (topbarEmail) {
    const badgeText = (await page.locator('.options-brand .badge').first().innerText()).trim();
    H.assert(badgeText === topbarEmail, `${label} 顶栏账号徽标不是预期演示邮箱: ${badgeText} != ${topbarEmail}`);
  }
  if (viewportRequiredEmails.length > 0) {
    const visibleText = await page.evaluate(() => {
      const h = window.innerHeight;
      const parts = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const value = (node.textContent || '').trim();
        if (value) {
          const parent = node.parentElement;
          if (parent) {
            const r = parent.getBoundingClientRect();
            if (r.bottom > 0 && r.top < h && r.width > 0 && r.height > 0) parts.push(value);
          }
        }
        node = walker.nextNode();
      }
      return parts.join(' ');
    });
    for (const req of viewportRequiredEmails) {
      H.assert(visibleText.includes(req), `${label} 视口可见文本缺少预期邮箱: ${req}`);
    }
  }
  const forbidden = [
    'gmail',
    'chen',
    'coby',
    'lichen',
    'akayamada',
    'lucy',
    '腾讯内部',
    'coby项目',
    '.tmp-e2e',
    'C:\\Users',
    'D:\\',
  ];
  const lower = text.toLowerCase();
  for (const word of forbidden) {
    H.assert(!lower.includes(word.toLowerCase()), `${label} 出现疑似真实信息或路径片段（隐私红线）: ${word}`);
  }
}

async function applyShotBase(page, extraCss = '') {
  await page.evaluate((css) => {
    document.documentElement.style.scrollBehavior = 'auto';
    let style = document.getElementById('store-shot-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'store-shot-style';
      document.head.appendChild(style);
    }
    style.textContent = `
      html, body { scroll-behavior: auto !important; scrollbar-width: none !important; }
      ::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
      *, *::before, *::after { animation: none !important; transition: none !important; }
      .section-highlight { border-color: var(--border) !important; box-shadow: var(--shadow-card) !important; }
      ${css}
    `;
    document.querySelectorAll('.section-highlight').forEach((n) => n.classList.remove('section-highlight'));
  }, extraCss);
}

async function captureShot(page, fileName, w = VIEW_W, h = VIEW_H, privacyOpts = {}) {
  await assertPrivacy(page, fileName, privacyOpts);
  const metrics = await page.evaluate(() => ({
    innerW: window.innerWidth,
    innerH: window.innerHeight,
    scrollW: document.documentElement.scrollWidth,
  }));
  H.assert(metrics.innerW === w && metrics.innerH === h, `${fileName} 视口尺寸异常: ${JSON.stringify(metrics)}`);
  const filePath = path.join(OUT_DIR, fileName);
  await page.screenshot({ path: filePath, type: 'png', fullPage: false, animations: 'disabled' });
  const info = assertPngSize(filePath, w, h);
  console.log(`[assets:store] 已生成 ${fileName}（${w}x${h}，${info.bytes} 字节，scrollW=${metrics.scrollW}）`);
  return info;
}

async function selectRepoLogged(prof, page, repoDir, label) {
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '));
    origWarn(...args);
  };
  const t0 = Date.now();
  try {
    const st = await H.selectLocalRepoFolderViaUi(prof, page, repoDir);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `[assets:store] ${label} 本地文件夹 UI 绑定成功（耗时 ${secs}s，一次成功=${warnings.length === 0}，警告数=${warnings.length}，目录显示名=${st.settings.localRepoDir}）`,
    );
    return st;
  } finally {
    console.warn = origWarn;
  }
}

async function seedInitialBookmarksA(page) {
  const devTools = await H.createFolder(page, { title: '开发工具', underBar: true });
  for (const t of CONFLICT_TARGETS) {
    await H.createBookmark(page, { parentId: devTools.id, title: t.base, url: t.url });
  }
  await H.createBookmark(page, { parentId: devTools.id, title: 'GitHub 趋势榜', url: 'https://github.com/trending' });

  const techDocs = await H.createFolder(page, { title: '技术文档', underBar: true });
  await H.createBookmark(page, {
    parentId: techDocs.id,
    title: 'Chrome 扩展开发',
    url: 'https://developer.chrome.com/docs/extensions',
  });
  await H.createBookmark(page, {
    parentId: techDocs.id,
    title: 'Web 性能优化',
    url: 'https://developer.mozilla.org/docs/Web/Performance',
  });
  const specSub = await H.createFolder(page, { parentId: techDocs.id, title: '规范参考' });
  await H.createBookmark(page, {
    parentId: specSub.id,
    title: 'HTML 元素参考',
    url: 'https://developer.mozilla.org/docs/Web/HTML/Element',
  });

  const design = await H.createFolder(page, { title: '设计参考', underBar: true });
  await H.createBookmark(page, { parentId: design.id, title: '示例设计规范', url: 'https://example.com/design' });
  await H.createBookmark(page, { parentId: design.id, title: '配色与排版指南', url: 'https://example.com/typography' });

  const reading = await H.createFolder(page, { title: '稍后阅读', underBar: true });
  await H.createBookmark(page, { parentId: reading.id, title: '效率工作流实践', url: 'https://example.com/workflows' });
  await H.createBookmark(page, { parentId: reading.id, title: '产品灵感周刊', url: 'https://example.com/ideas' });
}

function buildPromoHtml(width, height, bodySvg) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #1d4ed8; }
  svg { display: block; width: ${width}px; height: ${height}px; }
</style>
</head>
<body>
<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1d4ed8" />
      <stop offset="52%" stop-color="#4f46e5" />
      <stop offset="100%" stop-color="#38bdf8" />
    </linearGradient>
    <linearGradient id="ribbonGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2563eb" />
      <stop offset="100%" stop-color="#1d4ed8" />
    </linearGradient>
    <linearGradient id="glassFill" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.26" />
      <stop offset="100%" stop-color="#bae6fd" stop-opacity="0.12" />
    </linearGradient>
    <radialGradient id="glowCyan" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0%" stop-color="#7dd3fc" stop-opacity="0.42" />
      <stop offset="100%" stop-color="#7dd3fc" stop-opacity="0" />
    </radialGradient>
    <filter id="softShadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#172554" flood-opacity="0.28" />
    </filter>
    <marker id="arrowWhite" viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="4.2" markerHeight="4.2" orient="auto">
      <path d="M 0.5 0.8 L 9.5 5 L 0.5 9.2 L 2.8 5 Z" fill="#ffffff" />
    </marker>
    <marker id="arrowSoft" viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="4.6" markerHeight="4.6" orient="auto">
      <path d="M 0.5 0.8 L 9.5 5 L 0.5 9.2 L 2.8 5 Z" fill="#e0f2fe" />
    </marker>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bgGrad)" />
  ${bodySvg}
</svg>
</body>
</html>`;
}

function polar(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function syncArc(cx, cy, r, startDeg, endDeg, strokeWidth, markerId, color = '#ffffff', opacity = 0.95) {
  const s = polar(cx, cy, r, startDeg);
  const e = polar(cx, cy, r, endDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  return `<path d="M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${strokeWidth}" stroke-linecap="round" marker-end="url(#${markerId})" />`;
}

function ribbonPath(x, y, w, h, fill) {
  const notch = h * 0.27;
  return `<path d="M ${x} ${y} H ${x + w} V ${y + h} L ${x + w / 2} ${y + h - notch} L ${x} ${y + h} Z" fill="${fill}" />`;
}

function glassBookmarkCard({ x, y, w, h, rotate = 0, badgeSize, lineOpacity = 0.9, fillOpacityScale = 1 }) {
  const bs = badgeSize || Math.round(h * 0.36);
  const cx = x + w / 2;
  const cy = y + h / 2;
  const bx = x + Math.round(w * 0.08);
  const by = y + Math.round(h * 0.17);
  const textX = bx + bs + Math.round(bs * 0.48);
  const lineW = w - (textX - x) - Math.round(w * 0.07);
  const fw = bs * 0.92;
  const fh = bs * 0.64;
  const fy = by + bs + bs * 0.34;
  const folderBottomY = fy + fh;
  const folderBarY = fy + fh * 0.42;
  return `<g transform="rotate(${rotate} ${cx} ${cy})">
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(h * 0.16)}" fill="url(#glassFill)" stroke="#ffffff" stroke-opacity="${0.5 * fillOpacityScale}" stroke-width="1.6" />
    <rect x="${bx}" y="${by}" width="${bs}" height="${bs}" rx="${Math.max(6, Math.round(bs * 0.25))}" fill="#ffffff" fill-opacity="0.96" />
    ${ribbonPath(bx + bs * 0.29, by + bs * 0.2, bs * 0.42, bs * 0.6, 'url(#ribbonGrad)')}
    <rect x="${textX}" y="${by + bs * 0.12}" width="${Math.max(20, lineW * 0.8)}" height="${Math.max(5, bs * 0.2)}" rx="${Math.max(3, bs * 0.1)}" fill="#ffffff" fill-opacity="${lineOpacity}" />
    <rect x="${textX}" y="${by + bs * 0.58}" width="${Math.max(16, lineW * 0.56)}" height="${Math.max(4, bs * 0.14)}" rx="${Math.max(2, bs * 0.07)}" fill="#bae6fd" fill-opacity="0.85" />
    <path d="M ${bx} ${fy + fh * 0.2} H ${bx + fw * 0.36} L ${bx + fw * 0.46} ${fy + fh * 0.4} H ${bx + fw} V ${folderBottomY} H ${bx} Z" fill="#e0f2fe" fill-opacity="${0.85 * fillOpacityScale}" />
    <rect x="${textX}" y="${folderBarY}" width="${Math.max(24, lineW * 0.62)}" height="${Math.max(4, bs * 0.14)}" rx="3" fill="#ffffff" fill-opacity="0.62" />
  </g>`;
}

function smallPromoBody() {
  const cx = 114;
  const cy = 140;
  return `
  <circle cx="352" cy="56" r="190" fill="url(#glowCyan)" />
  <circle cx="60" cy="250" r="150" fill="url(#glowCyan)" opacity="0.55" />
  <circle cx="114" cy="140" r="118" fill="none" stroke="#ffffff" stroke-opacity="0.09" stroke-width="20" />

  ${syncArc(cx, cy, 96, -168, -34, 9.5, 'arrowWhite')}
  ${syncArc(cx, cy, 96, 12, 146, 9.5, 'arrowWhite')}

  <g filter="url(#softShadow)">
    <rect x="60" y="86" width="108" height="108" rx="25" fill="#ffffff" />
  </g>
  ${ribbonPath(93, 108, 42, 64, 'url(#ribbonGrad)')}

  <path d="M 216 66 C 236 44, 266 38, 296 42" fill="none" stroke="#e0f2fe" stroke-opacity="0.65" stroke-width="5" stroke-linecap="round" stroke-dasharray="1 13" />

  ${glassBookmarkCard({ x: 244, y: 34, w: 154, h: 98, rotate: 8, lineOpacity: 0.78, fillOpacityScale: 0.8 })}
  ${glassBookmarkCard({ x: 228, y: 90, w: 168, h: 108, rotate: -3, lineOpacity: 0.85, fillOpacityScale: 0.92 })}
  ${glassBookmarkCard({ x: 214, y: 148, w: 184, h: 108, rotate: 2, lineOpacity: 0.95, fillOpacityScale: 1 })}

  ${syncArc(318, 140, 128, 196, 252, 6, 'arrowSoft', '#e0f2fe', 0.55)}
  `;
}

function marqueePromoBody() {
  const cx = 365;
  const cy = 280;
  return `
  <circle cx="1180" cy="110" r="340" fill="url(#glowCyan)" />
  <circle cx="180" cy="500" r="300" fill="url(#glowCyan)" opacity="0.6" />
  <circle cx="${cx}" cy="${cy}" r="248" fill="none" stroke="#ffffff" stroke-opacity="0.08" stroke-width="34" />

  <g transform="rotate(-20 220 270)">
    ${glassBookmarkCard({ x: 92, y: 178, w: 270, h: 176, rotate: 0, lineOpacity: 0.65, fillOpacityScale: 0.65 })}
  </g>

  ${syncArc(cx, cy, 214, -170, -62, 17, 'arrowWhite')}
  ${syncArc(cx, cy, 214, -50, 58, 17, 'arrowWhite', '#ffffff', 0.88)}
  ${syncArc(cx, cy, 214, 70, 178, 17, 'arrowWhite', '#e0f2fe', 0.92)}

  <g filter="url(#softShadow)">
    <rect x="222" y="137" width="286" height="286" rx="66" fill="#ffffff" />
  </g>
  ${ribbonPath(310, 196, 110, 168, 'url(#ribbonGrad)')}

  <path d="M 604 182 C 700 120, 758 118, 858 152" fill="none" stroke="#e0f2fe" stroke-opacity="0.82" stroke-width="12" stroke-linecap="round" marker-end="url(#arrowSoft)" />
  <path d="M 614 286 C 708 286, 770 286, 876 286" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="9" stroke-linecap="round" stroke-dasharray="2 24" />
  <path d="M 604 384 C 700 446, 768 444, 868 414" fill="none" stroke="#e0f2fe" stroke-opacity="0.82" stroke-width="12" stroke-linecap="round" marker-end="url(#arrowSoft)" />
  <circle cx="726" cy="286" r="14" fill="#e0f2fe" fill-opacity="0.85" />
  <circle cx="772" cy="286" r="9" fill="#ffffff" fill-opacity="0.65" />

  ${glassBookmarkCard({ x: 898, y: 56, w: 348, h: 178, rotate: 5, lineOpacity: 0.78, fillOpacityScale: 0.82 })}
  ${glassBookmarkCard({ x: 880, y: 196, w: 362, h: 184, rotate: -2, lineOpacity: 0.88, fillOpacityScale: 0.92 })}
  ${glassBookmarkCard({ x: 912, y: 336, w: 352, h: 178, rotate: -5, lineOpacity: 0.95, fillOpacityScale: 1 })}
  `;
}

async function renderPromoPages(context, files) {
  const page = await context.newPage();
  try {
    for (const item of files) {
      await page.setViewportSize({ width: item.w, height: item.h });
      await page.setContent(item.html, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts && document.fonts.ready);
      const outPath = path.join(OUT_DIR, item.name);
      await page.screenshot({ path: outPath, type: 'png', fullPage: false, animations: 'disabled' });
      const info = assertPngSize(outPath, item.w, item.h);
      console.log(`[assets:store] 已生成 ${item.name}（${item.w}x${item.h}，${info.bytes} 字节）`);
    }
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(path.join(H.EXT_DIR, 'manifest.json'))) {
    throw new Error('未找到已构建扩展 ' + H.EXT_DIR + '，请先运行 npm run build');
  }

  const runRoot = H.makeRunRoot('store-assets');
  const repoDir = path.join(runRoot, 'DemoBookmarkRepo');
  fs.mkdirSync(repoDir, { recursive: true });

  const profiles = [];
  const summary = [];
  const pickerNotes = [];

  try {
    console.log('[assets:store] 启动 Profile A（纯虚构演示账号 account-a@example.com）...');
    const profA = await H.launchChromeProfile({
      name: 'store-A',
      userDataDir: path.join(runRoot, 'profiles', 'A'),
    });
    profiles.push(profA);
    const pageA = await H.prepareCleanProfile(profA, EMAIL_A, { profileLabelCustom: true });
    await H.updateSettings(pageA, {
      profileLabel: EMAIL_A,
      profileLabelCustom: true,
      autoSync: false,
      backendType: 'local-file',
    });
    await H.clearAllBookmarksInEnabledRoots(pageA);
    await H.sleep(500);
    await H.clearAllBookmarksInEnabledRoots(pageA);

    console.log('[assets:store] Profile A 通过真实 UI 绑定 DemoBookmarkRepo ...');
    const stA0 = await selectRepoLogged(profA, pageA, repoDir, 'Profile A');
    pickerNotes.push('Profile A 绑定仓库');
    H.assert(stA0.settings.localRepoDir === 'DemoBookmarkRepo', 'A 已选文件夹名称应为 DemoBookmarkRepo: ' + stA0.settings.localRepoDir);
    H.assert(stA0.env.folderPermission === 'granted', 'A 文件夹权限应为 granted');

    await seedInitialBookmarksA(pageA);
    await H.sleep(500);
    const rA1 = await H.syncFirstPush(pageA);
    H.assert(rA1 && rA1.ok === true && rA1.status !== 'conflict' && rA1.status !== 'error', 'A 首次推送失败: ' + JSON.stringify(rA1));
    const rA2 = await H.syncNow(pageA);
    H.assert(rA2 && rA2.status !== 'conflict' && rA2.status !== 'error', 'A 二次同步异常: ' + JSON.stringify(rA2));
    await H.updateSettings(pageA, { autoSync: false, profileLabel: EMAIL_A, profileLabelCustom: true });
    H.assert(H.countFilesInDir(path.join(repoDir, 'commits'), '.json') >= 1, '仓库已有 commit 文件');

    // 截图 1：状态总览 + 仓库配置
    const pageAOver = await H.openExtPage(profA.context, profA.extensionId, 'options.html#overview');
    await pageAOver.setViewportSize({ width: VIEW_W, height: VIEW_H });
    await pageAOver.reload({ waitUntil: 'domcontentloaded' });
    await pageAOver.waitForSelector('.stat-grid-4 .stat-tile');
    await pageAOver.waitForFunction(
      () => document.body.innerText.includes('DemoBookmarkRepo') && document.body.innerText.includes('权限已授权'),
      null,
      { timeout: 30000 },
    );
    await H.sleep(700);
    const stAOver = await H.sendBg(pageAOver, { type: 'state.get' });
    H.assert(stAOver.branch.baseCommitIds.length > 0, 'A 基线 commit 非空');
    H.assert(stAOver.branch.localBranchDiffItems === 0, 'A 未推送差异应为 0: ' + stAOver.branch.localBranchDiffItems);
    H.assert(stAOver.conflicts.count === 0 && stAOver.env.folderPermission === 'granted', 'A 应无冲突且权限已授权');

    await applyShotBase(
      pageAOver,
      `
      .options-topbar-inner, .options-layout { max-width: 1220px; }
      .options-layout { grid-template-columns: 180px minmax(0, 1fr); gap: 20px; padding-top: 14px; padding-bottom: 14px; }
      .options-content { gap: 18px; }
      .section-card-header { padding: 12px 18px; }
      .section-card-body { padding: 14px 18px; gap: 12px; }
      .stat-tile { padding: 12px 13px; gap: 6px; }
      .stat-tile-value { line-height: 1.35; }
      .stat-tile:first-child .stat-tile-value { font-size: 14px !important; }
      .stat-tile:first-child .stat-tile-value span { white-space: nowrap; }
      `,
    );
    const shot1Metrics = await pageAOver.evaluate(({ w, h }) => {
      const q = (s) => document.querySelector(s);
      const topbar = q('.options-topbar');
      const overview = q('#overview');
      const repo = q('#repo');
      const folderCard = Array.from(repo.querySelectorAll('.card')).find((el) =>
        el.textContent.includes('已选文件夹名称'),
      );
      const buttonsRow = Array.from(repo.querySelectorAll('.btn-group')).find((el) =>
        el.textContent.includes('重新选择文件夹'),
      );
      let best = null;
      for (let z = 1.22; z >= 0.92; z -= 0.01) {
        const zr = Math.round(z * 100) / 100;
        document.body.style.zoom = String(zr);
        window.scrollTo(0, 0);
        const fb = folderCard.getBoundingClientRect();
        const bb = buttonsRow.getBoundingClientRect();
        const ob = overview.getBoundingClientRect();
        const tb = topbar.getBoundingClientRect();
        const overflowX = document.documentElement.scrollWidth > w;
        const buttonsFit = bb.bottom <= h - 12;
        const folderFit = fb.bottom <= h - 12;
        // 优先完整露出文件夹卡片与操作按钮行，且底边尽量贴近底部留白 20px，zoom 越大越清晰
        const targetBottom = buttonsFit ? bb.bottom : fb.bottom;
        const penalty =
          (buttonsFit ? 0 : folderFit ? 400 : 20000) +
          Math.abs(targetBottom - (h - 20)) * 0.6 +
          (1.2 - zr) * 120 +
          (overflowX ? 5000 : 0);
        if (!best || penalty < best.penalty) {
          best = {
            z: zr,
            penalty,
            buttonsFit,
            folderFit,
            folderBottom: fb.bottom,
            buttonsBottom: bb.bottom,
            overviewBottom: ob.bottom,
            topbarBottom: tb.bottom,
          };
        }
      }
      document.body.style.zoom = String(best.z);
      window.scrollTo(0, 0);
      return best;
    }, { w: VIEW_W, h: VIEW_H });
    console.log('[assets:store] 截图 1 构图参数:', JSON.stringify(shot1Metrics));
    H.assert(shot1Metrics.folderFit, '截图 1 文件夹绑定卡片未完整显示: ' + JSON.stringify(shot1Metrics));
    summary.push(await captureShot(pageAOver, 'screenshot-1-overview.png', VIEW_W, VIEW_H, {
      topbarEmail: EMAIL_A,
      viewportRequiredEmails: [EMAIL_A],
    }));
    await pageAOver.close().catch(() => {});

    // Profile B：准备少量本机演示书签，绑定同一仓库但尚未接入 -> 首次接入预览
    console.log('[assets:store] 启动 Profile B（纯虚构演示账号 account-b@example.com）...');
    const profB = await H.launchChromeProfile({
      name: 'store-B',
      userDataDir: path.join(runRoot, 'profiles', 'B'),
    });
    profiles.push(profB);
    const pageB = await H.prepareCleanProfile(profB, EMAIL_B, { profileLabelCustom: true });
    await H.updateSettings(pageB, {
      profileLabel: EMAIL_B,
      profileLabelCustom: true,
      autoSync: false,
      backendType: 'local-file',
    });
    await H.clearAllBookmarksInEnabledRoots(pageB);
    await H.sleep(400);

    const localFolder = await H.createFolder(pageB, { title: '本机精选', underBar: true });
    await H.createBookmark(pageB, { parentId: localFolder.id, title: '效率工具箱', url: 'https://example.com/toolbox' });
    await H.createBookmark(pageB, { parentId: localFolder.id, title: '灵感收集册', url: 'https://example.com/inspiration' });
    await H.sleep(400);

    const stB0 = await selectRepoLogged(profB, pageB, repoDir, 'Profile B');
    pickerNotes.push('Profile B 绑定仓库');
    H.assert(stB0.settings.localRepoId === stA0.settings.localRepoId, 'B 与 A 绑定同一 localRepoId');
    H.assert(stB0.env.folderPermission === 'granted', 'B 文件夹权限 granted');
    await H.updateSettings(pageB, { autoSync: false, profileLabel: EMAIL_B, profileLabelCustom: true });

    // 截图 2：首次接入向导
    const pageBOnb = await H.openExtPage(profB.context, profB.extensionId, 'options.html#onboarding');
    await pageBOnb.setViewportSize({ width: VIEW_W, height: VIEW_H });
    await pageBOnb.reload({ waitUntil: 'domcontentloaded' });
    await pageBOnb.waitForSelector('#onboarding .mode-card');
    await pageBOnb.getByRole('button', { name: '刷新预览' }).click();
    await pageBOnb.waitForFunction(
      () => {
        const nums = Array.from(document.querySelectorAll('#onboarding .compare-grid .metric-num')).map((n) => n.textContent.trim());
        return nums.length >= 6 && nums.every((t) => t !== '—') && document.body.innerText.includes('远端仓库已有历史');
      },
      null,
      { timeout: 30000 },
    );
    const previewB = await H.sendBg(pageB, { type: 'onboarding.preview' });
    H.assert(previewB.needsOnboarding === true, 'B 应处于待首次接入状态: ' + JSON.stringify(previewB));
    await H.sleep(600);

    await applyShotBase(
      pageBOnb,
      `
      .options-topbar-inner, .options-layout { max-width: 1180px; }
      .options-layout { grid-template-columns: 182px minmax(0, 1fr); gap: 20px; padding-top: 14px; padding-bottom: 14px; }
      #onboarding .section-card-header { padding: 13px 18px; }
      #onboarding .section-card-body { padding: 14px 18px; gap: 11px; }
      #onboarding .compare-col { padding: 11px 14px; }
      #onboarding .mode-card { padding: 13px 14px; }
      `,
    );
    const shot2Metrics = await pageBOnb.evaluate(({ w, h }) => {
      const q = (s) => document.querySelector(s);
      const topbar = q('.options-topbar');
      const sec = q('#onboarding');
      const modeGrid = q('#onboarding .mode-grid');
      let best = null;
      for (let z = 1.05; z >= 0.72; z -= 0.01) {
        const zr = Math.round(z * 100) / 100;
        document.body.style.zoom = String(zr);
        for (let i = 0; i < 4; i++) {
          const secTop = sec.getBoundingClientRect().top;
          const tbBottom = topbar.getBoundingClientRect().bottom;
          window.scrollBy(0, secTop - (tbBottom + 8));
        }
        const secR = sec.getBoundingClientRect();
        const mg = modeGrid.getBoundingClientRect();
        const overflowX = document.documentElement.scrollWidth > w;
        const fits = secR.bottom <= h - 10 && mg.bottom <= h - 20 && !overflowX;
        const gapBelow = h - secR.bottom;
        const penalty = (fits ? 0 : 10000) + Math.abs(gapBelow - 16) + (1 - zr) * 200;
        if (!best || penalty < best.penalty) {
          best = { z: zr, penalty, secTop: secR.top, secBottom: secR.bottom, modeBottom: mg.bottom, gapBelow };
        }
      }
      document.body.style.zoom = String(best.z);
      for (let i = 0; i < 4; i++) {
        const secTop = sec.getBoundingClientRect().top;
        const tbBottom = topbar.getBoundingClientRect().bottom;
        window.scrollBy(0, secTop - (tbBottom + 8));
      }
      return best;
    }, { w: VIEW_W, h: VIEW_H });
    console.log('[assets:store] 截图 2 构图参数:', JSON.stringify(shot2Metrics));
    H.assert(shot2Metrics.secBottom <= VIEW_H - 6, '截图 2 onboarding 卡片底部未完整露出: ' + JSON.stringify(shot2Metrics));
    summary.push(await captureShot(pageBOnb, 'screenshot-2-onboarding.png', VIEW_W, VIEW_H, {
      topbarEmail: EMAIL_B,
      viewportRequiredEmails: [EMAIL_B],
    }));
    await pageBOnb.close().catch(() => {});

    // B 正式以 remote-wins 接入远端，A 再拉取一次使两端基线完全一致
    const rBOnb = await H.syncFreshProfileFromRemote(pageB, 'remote-wins');
    H.assert(rBOnb && rBOnb.status !== 'conflict' && rBOnb.status !== 'error' && rBOnb.ok !== false, 'B remote-wins 接入失败: ' + JSON.stringify(rBOnb));
    for (const t of CONFLICT_TARGETS) {
      await H.waitForCondition(async () => (await H.findBookmarksByUrl(pageB, t.url)).length === 1, {
        description: 'B 拉取到基线书签 ' + t.url,
      });
    }
    const rAPull = await H.syncNow(pageA);
    H.assert(rAPull && rAPull.status !== 'conflict' && rAPull.status !== 'error' && rAPull.ok !== false, 'A 拉取 B 接入结果失败: ' + JSON.stringify(rAPull));
    await H.syncNow(pageB);
    await H.updateSettings(pageA, { autoSync: false, profileLabel: EMAIL_A, profileLabelCustom: true });
    await H.updateSettings(pageB, { autoSync: false, profileLabel: EMAIL_B, profileLabelCustom: true });

    // 构造 3 条真实同 URL 标题冲突
    console.log('[assets:store] 构造 A/B 并发改标题冲突（3 个书签）...');
    for (const t of CONFLICT_TARGETS) {
      const aBm = (await H.findBookmarksByUrl(pageA, t.url))[0];
      const bBm = (await H.findBookmarksByUrl(pageB, t.url))[0];
      H.assert(aBm && bBm, '两端均找到基线书签: ' + t.url);
      await H.renameBookmark(pageA, aBm.id, t.a);
      await H.renameBookmark(pageB, bBm.id, t.b);
    }
    await H.sleep(500);
    const rApush = await H.syncNow(pageA);
    H.assert(rApush && rApush.status !== 'conflict' && rApush.status !== 'error' && rApush.ok !== false, 'A 冲突前推送失败: ' + JSON.stringify(rApush));
    const rBconf = await H.syncNow(pageB);
    H.assert(rBconf && rBconf.status === 'conflict', 'B 应进入 conflict 状态: ' + JSON.stringify(rBconf));
    const bConflictCount = await H.getConflictsCount(pageB);
    H.assert(bConflictCount >= 2, 'B 冲突数应 >=2，实际: ' + bConflictCount);
    console.log(`[assets:store] B 冲突状态确认：status=conflict，conflicts.get 数量=${bConflictCount}（预期 3）`);

    const pageBConf = await H.openExtPage(profB.context, profB.extensionId, 'conflicts.html');
    await pageBConf.setViewportSize({ width: VIEW_W, height: VIEW_H });
    await pageBConf.waitForSelector('article.conflict-card', { state: 'visible', timeout: 30000 });
    await pageBConf.waitForFunction(
      (expected) => document.querySelectorAll('article.conflict-card').length === expected,
      bConflictCount,
      { timeout: 30000 },
    );
    await H.sleep(400);

    // 截图 3：冲突处理页
    await applyShotBase(
      pageBConf,
      `
      .conflicts-page { padding-top: 8px; gap: 12px; }
      .conflicts-sticky-header { padding-top: 4px; padding-bottom: 4px; gap: 8px; }
      .conflicts-header-card { padding: 12px 16px; gap: 8px; }
      .conflict-card { padding: 12px 16px; gap: 7px; }
      .side-box { padding: 8px 10px; gap: 4px; }
      .side-field-row { gap: 1px; }
      .side-field-key { font-size: 11px; }
      .side-node-title, .side-url, .side-path { padding: 1px 4px; }
      .side-meta { font-size: 11px; }
      .conflict-reason { font-size: 12px; }
      .choice-section { gap: 6px; }
      .choice-row { padding: 7px 10px; }
      .conflicts-sticky-footer { padding: 9px 16px; }
      `,
    );
    const shot3Metrics = await pageBConf.evaluate(({ h }) => {
      const q = (s) => document.querySelector(s);
      const header = q('.conflicts-sticky-header');
      const footer = q('.conflicts-sticky-footer');
      const cards = Array.from(document.querySelectorAll('article.conflict-card'));
      const candidates = [0.95, 0.9, 0.88, 0.85, 0.82, 0.8, 0.78, 0.75, 0.72, 0.7, 0.68, 0.65];
      let best = null;
      for (const z of candidates) {
        document.body.style.zoom = String(z);
        const alignCard0 = () => {
          for (let i = 0; i < 4; i++) {
            const hb = header.getBoundingClientRect().bottom;
            const c0 = cards[0].getBoundingClientRect().top;
            window.scrollBy(0, c0 - (hb + 8));
          }
        };
        alignCard0();
        const hb = header.getBoundingClientRect().bottom;
        const fb = footer.getBoundingClientRect().top;
        const rects = cards.map((c) => c.getBoundingClientRect());
        const fitCount = rects.filter((r) => r.bottom <= fb - 6).length;
        // 优先完整放下 3 张（但字号不能太小 z>=0.8），否则优先完整放下 2 张且尽量大 zoom
        let penalty;
        if (fitCount >= 3 && z >= 0.8) penalty = (1 - z) * 1000;
        else penalty = (fitCount >= 2 ? 500 : 5000) + (1 - z) * 1000;
        if (!best || penalty < best.penalty) {
          best = {
            z,
            penalty,
            fitCount,
            headerBottom: hb,
            footerTop: fb,
            card0: { top: rects[0].top, bottom: rects[0].bottom },
            card1: { top: rects[1].top, bottom: rects[1].bottom },
            card2: rects[2] ? { top: rects[2].top, bottom: rects[2].bottom } : null,
          };
        }
      }
      document.body.style.zoom = String(best.z);
      for (let i = 0; i < 4; i++) {
        const hb = header.getBoundingClientRect().bottom;
        const c0 = cards[0].getBoundingClientRect().top;
        window.scrollBy(0, c0 - (hb + 8));
      }
      return best;
    }, { h: VIEW_H });
    console.log('[assets:store] 截图 3 构图参数:', JSON.stringify(shot3Metrics));
    summary.push(await captureShot(pageBConf, 'screenshot-3-conflicts.png', VIEW_W, VIEW_H, {
      viewportRequiredEmails: [EMAIL_B],
    }));

    // 真实 DOM 选择并提交冲突解决 -> 生成合并 commit
    console.log('[assets:store] 在 B 冲突页通过 DOM 选择方案并提交解决...');
    const choicePlan = ['采用本机版本', '采用远端版本', '采用本机版本'];
    const cardLocs = pageBConf.locator('article.conflict-card');
    const nCards = await cardLocs.count();
    for (let i = 0; i < nCards; i++) {
      const card = cardLocs.nth(i);
      const labelText = choicePlan[i % choicePlan.length];
      await card.locator('label.choice-row', { hasText: labelText }).first().click({ timeout: 15000 });
      await H.sleep(120);
    }
    H.assert((await pageBConf.locator('article.conflict-card[data-conflict-unresolved="false"]').count()) === nCards, '全部冲突卡片均已选择方案');
    const submitBtn = pageBConf.getByRole('button', { name: /提交解决方案并同步/ }).first();
    await submitBtn.click({ timeout: 20000 });
    await H.waitForCondition(async () => (await H.getConflictsCount(pageB)) === 0, {
      timeoutMs: 60000,
      description: 'B 冲突解决提交完成',
    });
    H.assert((await H.getConflictsCount(pageB)) === 0, '冲突解决后 B 冲突为 0');
    await pageBConf.close().catch(() => {});

    const rAPullMerge = await H.syncNow(pageA);
    H.assert(rAPullMerge && rAPullMerge.status !== 'conflict' && rAPullMerge.status !== 'error', 'A 拉取合并结果失败: ' + JSON.stringify(rAPullMerge));

    // A 再做一次增改同步，使最新一条作者为 account-a@example.com 且带远端 HEAD / 本机基线标记
    const laterFolder = await H.findBookmarkByTitle(pageA, '稍后阅读');
    H.assert(laterFolder.length >= 1, 'A 找到稍后阅读文件夹');
    await H.createBookmark(pageA, {
      parentId: laterFolder[0].id,
      title: '发布前检查清单',
      url: 'https://example.com/launch-checklist',
    });
    const specBm = await H.findBookmarksByUrl(pageA, 'https://example.com/design');
    if (specBm.length) await H.renameBookmark(pageA, specBm[0].id, '示例产品设计规范');
    await H.sleep(500);
    const rAextra = await H.syncNow(pageA);
    H.assert(rAextra && rAextra.status !== 'conflict' && rAextra.status !== 'error' && rAextra.ok !== false, 'A 追加版本提交失败: ' + JSON.stringify(rAextra));
    await H.syncNow(pageB);
    await H.updateSettings(pageA, { autoSync: false, profileLabel: EMAIL_A, profileLabelCustom: true });

    const historyItems = await H.sendBg(pageA, { type: 'history.list', limit: 80 });
    H.assert(Array.isArray(historyItems) && historyItems.length >= 4, '历史记录应 >=4 条: ' + (historyItems && historyItems.length));
    H.assert(historyItems.some((it) => it.resolutionCount > 0), '历史中应包含含冲突解决的合并 commit');
    H.assert(historyItems.some((it) => it.author && it.author.label === EMAIL_A), '历史中应包含作者 ' + EMAIL_A);

    // 截图 4：提交历史与版本管理
    const pageAHis = await H.openExtPage(profA.context, profA.extensionId, 'options.html#history');
    await pageAHis.setViewportSize({ width: VIEW_W, height: VIEW_H });
    await pageAHis.waitForSelector('#history .commit-item');
    await pageAHis.getByRole('button', { name: '刷新历史' }).click();
    await pageAHis.locator('#history .badge', { hasText: '远端 HEAD' }).first().waitFor({
      state: 'visible',
      timeout: 30000,
    });
    await pageAHis.waitForFunction(
      (minCount) => document.querySelectorAll('#history .commit-item').length >= minCount,
      Math.min(4, historyItems.length),
      { timeout: 30000 },
    );
    await H.sleep(500);

    await applyShotBase(pageAHis, '#history .section-card-body { gap: 12px; }');
    const firstItem = pageAHis.locator('#history .commit-item').first();
    await firstItem.getByRole('button', { name: '查看变更' }).click();
    await pageAHis.waitForFunction(
      () => {
        const first = document.querySelector('#history .commit-item');
        return first && (first.querySelectorAll('.diff-entry').length > 0 || first.textContent.includes('与父版本无差异'));
      },
      null,
      { timeout: 20000 },
    );
    await pageAHis.evaluate(() => {
      document.querySelectorAll('.section-highlight').forEach((n) => n.classList.remove('section-highlight'));
    });

    const shot4Metrics = await pageAHis.evaluate(({ h }) => {
      const topbar = document.querySelector('.options-topbar');
      const sec = document.querySelector('#history');
      const items = Array.from(document.querySelectorAll('#history .commit-item'));
      let best = null;
      for (let z = 1.12; z >= 0.86; z -= 0.01) {
        const zr = Math.round(z * 100) / 100;
        document.body.style.zoom = String(zr);
        for (let i = 0; i < 4; i++) {
          const secTop = sec.getBoundingClientRect().top;
          const tbBottom = topbar.getBoundingClientRect().bottom;
          window.scrollBy(0, secTop - (tbBottom + 8));
        }
        const topsBottom = items.map((it) => it.querySelector('.commit-top').getBoundingClientRect().bottom);
        // 优先让第 4 或第 3 个 commit 卡片底边贴近视口底（完整卡片，不截半）
        for (const idx of [3, 2]) {
          if (!items[idx]) continue;
          const b = items[idx].getBoundingClientRect().bottom;
          const headerTop = sec.getBoundingClientRect().top;
          const tbBottom = topbar.getBoundingClientRect().bottom;
          if (headerTop < tbBottom - 2 || items[0].getBoundingClientRect().top < tbBottom) continue;
          if (topsBottom[idx] > h - 6) continue;
          const gap = h - b;
          const penalty = Math.abs(gap - 18) + (idx === 3 ? 0 : 10);
          if (!best || penalty < best.penalty) {
            best = { z: zr, idx, penalty, gapBelow: gap, secTop: sec.getBoundingClientRect().top, itemBottom: b, item0Top: items[0].getBoundingClientRect().top };
          }
        }
      }
      if (!best) {
        document.body.style.zoom = '1';
        best = { z: 1, idx: -1, fallback: true };
      }
      document.body.style.zoom = String(best.z);
      for (let i = 0; i < 4; i++) {
        const secTop = sec.getBoundingClientRect().top;
        const tbBottom = topbar.getBoundingClientRect().bottom;
        window.scrollBy(0, secTop - (tbBottom + 8));
      }
      return best;
    }, { h: VIEW_H });
    console.log('[assets:store] 截图 4 构图参数:', JSON.stringify(shot4Metrics));
    summary.push(await captureShot(pageAHis, 'screenshot-4-history.png', VIEW_W, VIEW_H, {
      topbarEmail: EMAIL_A,
      viewportRequiredEmails: [EMAIL_A, EMAIL_B],
    }));
    await pageAHis.close().catch(() => {});

    // 图标原样复制 + 两张宣传图
    const iconSrc = path.join(H.EXT_DIR, 'icons', 'icon128.png');
    const iconDest = path.join(OUT_DIR, 'icon128.png');
    fs.copyFileSync(iconSrc, iconDest);
    const iconInfo = assertPngSize(iconDest, 128, 128);
    H.assert(
      Buffer.compare(fs.readFileSync(iconSrc), fs.readFileSync(iconDest)) === 0,
      'icon128.png 复制后与源文件字节不一致',
    );
    console.log(`[assets:store] 已复制 icon128.png（128x128，${iconInfo.bytes} 字节，与 dist 字节一致）`);

    await renderPromoPages(profA.context, [
      { name: 'promo-small-440x280.png', w: 440, h: 280, html: buildPromoHtml(440, 280, smallPromoBody()) },
      { name: 'promo-marquee-1400x560.png', w: 1400, h: 560, html: buildPromoHtml(1400, 560, marqueePromoBody()) },
    ]);

    const expectedFiles = [
      ['screenshot-1-overview.png', 1280, 800],
      ['screenshot-2-onboarding.png', 1280, 800],
      ['screenshot-3-conflicts.png', 1280, 800],
      ['screenshot-4-history.png', 1280, 800],
      ['icon128.png', 128, 128],
      ['promo-small-440x280.png', 440, 280],
      ['promo-marquee-1400x560.png', 1400, 560],
    ];
    for (const [name, w, h] of expectedFiles) {
      assertPngSize(path.join(OUT_DIR, name), w, h);
    }
    console.log('[assets:store] 全部 7 个 PNG 文件存在性与精确像素尺寸断言通过。');
    console.log(`[assets:store] 截图统计：B 冲突卡后台数量=${bConflictCount}，历史 commit 数=${historyItems.length}，演示邮箱 A=${EMAIL_A} / B=${EMAIL_B}`);
  } finally {
    for (const p of profiles.slice().reverse()) {
      await p.close().catch(() => {});
    }
    if (!KEEP) {
      await H.removeDirWithRetry(runRoot);
      try {
        fs.rmdirSync(H.TMP_E2E_ROOT);
      } catch {
        // .tmp-e2e 非空或不存在时忽略
      }
      if (fs.existsSync(runRoot)) {
        console.warn('[assets:store] 警告：临时目录未完全删除: ' + runRoot);
      } else {
        console.log('[assets:store] 临时测试目录与测试 Chrome 已全部清理。');
      }
    } else {
      console.log('[assets:store] --keep 模式保留现场目录: ' + runRoot);
    }
  }
}

main().catch((err) => {
  console.error('[assets:store] 失败：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

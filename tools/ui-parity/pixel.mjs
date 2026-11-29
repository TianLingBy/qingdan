#!/usr/bin/env node
/**
 * ui:pixel —— 第 8 道机器关（docs/ui/parity-plan.md §3）
 *
 * 基线**只从设计稿生成**（design/v3.0/index.html）。应用截图永远不生成基线 ——
 * 否则「拿错误当标准」，见 codex 第 2 轮红队第 1 条。
 *
 * 做法：同一台浏览器、同一尺寸（1440×1000, DPR=1）、同一主题，两端各截一张整页图，
 * 在浏览器里用 canvas 逐像素比（不引第三方图像库），差异超阈值即红并输出三图。
 *
 * 用法：
 *   node tools/ui-parity/pixel.mjs                 # 比对（基线不存在时先建）
 *   node tools/ui-parity/pixel.mjs --update-baseline   # 只允许从设计稿重建基线
 *   node tools/ui-parity/pixel.mjs --only stocktakes
 *   node tools/ui-parity/pixel.mjs --noise 20      # 噪声标定：同一端连拍 20 次，报告差异区间
 *   node tools/ui-parity/pixel.mjs --ratio 0.002   # 临时放宽（PR 里必须写理由）
 *
 * 产物：tools/ui-parity/baselines/<id>.png（原型）
 *       tools/ui-parity/reports/<id>/{actual,diff}.png + report.json
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const AUTH = join(HERE, '.auth', 'state.json');
const BASE_DIR = join(HERE, 'baselines');
const REP_DIR = join(HERE, 'reports');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const APP_BASE = opt('--app-base', process.env.UI_PARITY_APP_BASE || 'https://qingdan.internal');
const REF_FILE = opt('--ref', join(ROOT, 'design/v3.0/index.html'));
const ONLY = opt('--only', '');
const MAX_RATIO = Number(opt('--ratio', process.env.UI_PARITY_MAX_RATIO || '0.001'));
const NOISE = Number(opt('--noise', '0'));
const UPDATE_BASELINE = flag('--update-baseline');

const cases = JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')).filter((c) => !ONLY || c.id.includes(ONLY));

let launchChromium;
try {
  ({ launchChromium } = await import('./browser.mjs'));
} catch {
  console.log('SKIP ui:pixel —— 未安装 playwright-core。');
  process.exit(0);
}

const VIEWPORT = { width: 1440, height: 1000 };
mkdirSync(BASE_DIR, { recursive: true });

const browser = await launchChromium();
const refCtx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
const appCtx = existsSync(AUTH)
  ? await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', storageState: AUTH, ignoreHTTPSErrors: true })
  : null;

async function shootPrototype(c) {
  const page = await refCtx.newPage();
  await page.goto(`file:///${REF_FILE.replace(/\\/g, '/')}#${c.refHash}`, { waitUntil: 'load' });
  await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, c.theme || 'light');
  await page.waitForTimeout(600);
  const buf = await page.screenshot({ type: 'png' });
  await page.close();
  return buf;
}

async function shootApp(c) {
  const page = await appCtx.newPage();
  await page.goto(`${APP_BASE}${c.route}`, { waitUntil: 'networkidle' });
  await page.evaluate((t) => { document.documentElement.dataset.mode = t; }, c.theme || 'light');
  if (c.ready) await page.waitForSelector(c.ready, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(600);
  const buf = await page.screenshot({ type: 'png' });
  await page.close();
  return buf;
}

/** 在浏览器里逐像素比（不引图像库）：返回 { ratio, diffPng(base64) } */
const DIFF = async ({ aB64, bB64, tolerance }) => {
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const a = await load('data:image/png;base64,' + aB64);
  const b = await load('data:image/png;base64,' + bB64);
  const w = Math.min(a.width, b.width);
  const h = Math.min(a.height, b.height);
  const cv = (img) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return g.getImageData(0, 0, w, h).data;
  };
  const da = cv(a);
  const db = cv(b);
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const og = out.getContext('2d');
  const od = og.createImageData(w, h);
  let diff = 0;
  for (let i = 0; i < da.length; i += 4) {
    const d = Math.max(
      Math.abs(da[i] - db[i]),
      Math.abs(da[i + 1] - db[i + 1]),
      Math.abs(da[i + 2] - db[i + 2]),
    );
    if (d > tolerance) {
      diff++;
      od.data[i] = 255; od.data[i + 1] = 0; od.data[i + 2] = 0; od.data[i + 3] = 255;
    } else {
      const g = (da[i] + da[i + 1] + da[i + 2]) / 3;
      od.data[i] = od.data[i + 1] = od.data[i + 2] = 200 - g * 0.6;
      od.data[i + 3] = 255;
    }
  }
  og.putImageData(od, 0, 0);
  return {
    ratio: diff / (w * h),
    size: `${w}x${h}`,
    diffPng: out.toDataURL('image/png').split(',')[1],
  };
};

let failed = 0;
const page = await refCtx.newPage();

if (NOISE) {
  console.log(`噪声标定：同一端连拍 ${NOISE} 次，看像素抖动区间\n`);
  for (const c of cases) {
    const shots = [];
    for (let i = 0; i < NOISE; i++) shots.push(await shootApp(c).catch(() => null));
    const ok = shots.filter(Boolean);
    if (ok.length < 2) { console.log(`  ${c.id}: 截图失败，跳过`); continue; }
    let max = 0;
    for (let i = 1; i < ok.length; i++) {
      const { ratio } = await page.evaluate(DIFF, { aB64: ok[0].toString('base64'), bB64: ok[i].toString('base64'), tolerance: 12 }).catch(() => ({ ratio: -1 }));
      if (ratio > max) max = ratio;
    }
    console.log(`  ${c.id}: 抖动上限 ${(max * 100).toFixed(3)}%`);
  }
  await browser.close();
  process.exit(0);
}

for (const c of cases) {
  const basePath = join(BASE_DIR, `${c.id}.png`);
  if (UPDATE_BASELINE || !existsSync(basePath)) {
    const shot = await shootPrototype(c);
    writeFileSync(basePath, shot);
    console.log(`${UPDATE_BASELINE ? '已重建' : '已新建'}基线 ${c.id}（来自设计稿）`);
    continue;
  }
  if (!appCtx) {
    console.log(`SKIP ${c.id} —— 缺少登录态 ${AUTH}（node tools/ui-parity/login.mjs --phone …）`);
    continue;
  }
  const base = readFileSync(basePath);
  const actual = await shootApp(c);
  const dir = join(REP_DIR, c.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'actual.png'), actual);

  const res = await page.evaluate(DIFF, { aB64: base.toString('base64'), bB64: actual.toString('base64'), tolerance: 12 });
  writeFileSync(join(dir, 'diff.png'), Buffer.from(res.diffPng, 'base64'));
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ case: c.id, ratio: res.ratio, size: res.size, maxRatio: MAX_RATIO }, null, 2));

  const pct = (res.ratio * 100).toFixed(3);
  if (res.ratio > MAX_RATIO) {
    failed++;
    console.log(`FAIL pixel ${c.id} —— 差异 ${pct}%（阈值 ${(MAX_RATIO * 100).toFixed(3)}%），见 reports/${c.id}/diff.png`);
  } else {
    console.log(`PASS pixel ${c.id} —— 差异 ${pct}%`);
  }
}

await page.close();
await refCtx.close();
if (appCtx) await appCtx.close();
await browser.close();

if (failed) {
  console.log(`\n✗ ${failed} 个场景像素差异超阈值。基线只从设计稿生成，改页面别改基线。`);
  process.exit(1);
}
console.log('\n✓ 像素差异在阈值内。');

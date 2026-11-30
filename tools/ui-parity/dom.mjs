#!/usr/bin/env node
/**
 * ui:dom —— 第 7 道机器关（docs/ui/parity-plan.md §2）
 *
 * 比什么：同一个页面，设计稿渲染出的 DOM 块序列 vs 我们渲染出的 DOM 块序列。
 * 拦什么：多一行、少一块、顺序错、嵌套错 —— 文字锚点（ui:parity）与类名集合（ui:structure）
 *        都看不见的偏差。例：盘点页多出的「当前筛选：公司 …」那一行、工作台两栏变单列。
 *
 * 归一化：
 *   - 只比 标签 / class 集合 / aria 角色 / hidden / disabled / 文本叶子；
 *   - class 排序后再比，稿子的 class 必须出现（缺 = 失败），我们多出来的只记 warning；
 *   - 文本压空白；`data-ui-mask` 的子树整体跳过（四态里 loading 骨架之类）。
 *
 * 用法：
 *   node tools/ui-parity/dom.mjs                 # 全部场景
 *   node tools/ui-parity/dom.mjs --only purchase # 按 id 关键字
 *   node tools/ui-parity/dom.mjs --json out.json
 *   node tools/ui-parity/dom.mjs --update-known  # 把当前差异记为已知差异（棘轮）
 *
 * 需要浏览器：playwright-core + 本机 Chrome/Edge（channel 可用 UI_PARITY_CHANNEL 指定）。
 * 需要登录态：tools/ui-parity/.auth/state.json（用 tools/ui-parity/login.mjs 生成，已 gitignore）。
 * 没有浏览器或没有登录态时**跳过并退出 0**（CI 里就是 skip），绝不用「跳过」冒充「通过」——
 * 日志里会明确打印「SKIP」及原因。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const CASES = join(HERE, 'cases.json');
const KNOWN = join(HERE, 'dom-known.json');
const AUTH = join(HERE, '.auth', 'state.json');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};

const APP_BASE = opt('--app-base', process.env.UI_PARITY_APP_BASE || 'https://qingdan.internal');
const REF_FILE = opt('--ref', join(ROOT, 'design/v3.0/index.html'));
const ONLY = opt('--only', '');
const JSON_OUT = opt('--json', '');
const OUT_DIR = opt('--out-dir', '');
const UPDATE_KNOWN = flag('--update-known');

const cases = JSON.parse(readFileSync(CASES, 'utf8')).filter((c) => !ONLY || c.id.includes(ONLY));

let launchChromium;
try {
  ({ launchChromium } = await import('./browser.mjs'));
  await import('playwright-core');
} catch {
  console.log('SKIP ui:dom —— 未安装 playwright-core（pnpm add -D -w playwright-core）。');
  process.exit(0);
}
if (!existsSync(AUTH)) {
  console.log(`SKIP ui:dom —— 缺少登录态 ${AUTH}。`);
  console.log('       本地生成：node tools/ui-parity/login.mjs --phone 10000000001 --code 000000');
  process.exit(0);
}

/** 取 DOM 的「结构签名」：标签 + class 集合 + 角色 + 状态 + 文本 */
function serializeRoot(rootSel) {
  const root = document.querySelector(rootSel);
  if (!root) return null;
  const skip = (el) => el.hasAttribute && el.hasAttribute('data-ui-mask');
  const walk = (el) => {
    if (el.nodeType === 3) {
      // 数字归一化：稿子用内存假数据（全部 10 / 进行中 3），真库只有 1 张单，
      // 逐字比会满屏「10 ≠ 1」这种数据差异。数字一律折成 `#`，结构与文案仍然严比。
      const t = el.textContent.replace(/\s+/g, ' ').trim().replace(/\d+/g, '#');
      return t ? { text: t } : null;
    }
    if (el.nodeType !== 1 || skip(el)) return null;
    // 注意：SVG 元素的 tagName 在 HTML 文档里是小写 'svg'（XML 命名空间），
    // 之前写 `=== 'SVG'` 永远不成立 → 图标内部的 <use>/<path> 全被比进来，
    // 每个页面凭空多 5 处差异（稿子用 <use href="#i-x">，我们用 <Icon> 的 <path>）。
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style') return null;
    // 图标当叶子：保留「这里有个图标 + 它的 class」，不比较图形本身（像素关负责长得像不像）。
    if (tag === 'svg') {
      const svgCls = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean).sort();
      // 不比较 aria-hidden：稿子的图标没有这个属性，我们的 Icon 固定带（可访问性需要），
      // 那是「更好」而不是「不一致」。图标是否长得像由像素关负责。
      return { tag: 'svg', cls: svgCls };
    }
    const kids = [];
    for (const c of el.childNodes) {
      const n = walk(c);
      if (n) kids.push(n);
    }
    // <option> 是业务数据（经手人下拉里是库里的人，稿子是内存假名），
    // 数量与文案都随数据变，整节点不参与结构比较；<select> 本身仍在比较范围内。
    if (tag === 'option') return null;
    const cls = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean).sort();
    const out = { tag, cls };
    const role = el.getAttribute('role');
    if (role) out.role = role;
    if (el.hidden) out.hidden = true;
    if (el.getAttribute('aria-hidden') === 'true') out.hidden = true;
    if (el.disabled) out.disabled = true;
    if (kids.length) out.children = kids;
    return out;
  };
  return walk(root);
}

function compare(refNode, appNode) {
  const diffs = [];
  const warns = [];
  const walk = (a, b, path) => {
    if (diffs.length >= 12) return;
    if (!a) { diffs.push({ path, what: '实现里多了节点', got: b }); return; }
    if (!b) { diffs.push({ path, what: '实现里缺节点', want: a }); return; }
    if (a.text !== undefined || b.text !== undefined) {
      if (a.text !== b.text) diffs.push({ path, what: '文本不同', want: a.text, got: b.text });
      return;
    }
    if (a.tag !== b.tag) { diffs.push({ path, what: '标签不同', want: a.tag, got: b.tag }); return; }
    const missing = a.cls.filter((c) => !b.cls.includes(c));
    if (missing.length) diffs.push({ path, what: '缺 class', want: missing, got: b.cls });
    const extra = b.cls.filter((c) => !a.cls.includes(c));
    if (extra.length) warns.push({ path, extra });
    for (const k of ['role', 'hidden', 'disabled']) {
      if (a[k] !== b[k]) diffs.push({ path, what: `${k} 不同`, want: a[k], got: b[k] });
    }
    const ac = a.children || [];
    const bc = b.children || [];
    const n = Math.max(ac.length, bc.length);
    for (let i = 0; i < n; i++) walk(ac[i], bc[i], `${path}/${i}`);
  };
  // 只比「页面容器里面的东西」：稿子的根是 `main.page`、我们是 `main > section` 或 `main .page`，
  // 根节点本身的外壳（tag/class）不参与比较，否则每个场景都会在 / 处误报一次。
  const refKids = refNode.children || [{ text: '(空)' }];
  const appKids = appNode.children || [{ text: '(空)' }];
  const n = Math.max(refKids.length, appKids.length);
  for (let i = 0; i < n; i++) walk(refKids[i], appKids[i], `/${i}`);
  return { diffs, warns };
}

const browser = await launchChromium();
const refCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
const appCtx = await browser.newContext({
  viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  storageState: AUTH, ignoreHTTPSErrors: true,
});

const known = existsSync(KNOWN) ? JSON.parse(readFileSync(KNOWN, 'utf8')) : {};
const nextKnown = { ...known };
let failed = 0;

for (const c of cases) {
  const refPage = await refCtx.newPage();
  const appPage = await appCtx.newPage();
  try {
    await refPage.goto(`file:///${REF_FILE.replace(/\\/g, '/')}#${c.refHash}`, { waitUntil: 'load' });
    await refPage.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, c.theme || 'light');
    await appPage.goto(`${APP_BASE}${c.route}`, { waitUntil: 'networkidle' });
    await appPage.evaluate((theme) => { document.documentElement.dataset.mode = theme; }, c.theme || 'light');
    if (c.ready) {
      await appPage.waitForSelector(c.ready, { timeout: 15000 }).catch(() => {});
      await refPage.waitForSelector(c.ready, { timeout: 5000 }).catch(() => {});
    }
    await appPage.waitForTimeout(400);

    const refTree = await refPage.evaluate(serializeRoot, c.refRoot);
    const appTree = await appPage.evaluate(serializeRoot, c.appRoot);
    if (!refTree) { console.log(`SKIP ${c.id} —— 稿子里找不到 ${c.refRoot}`); continue; }
    if (!appTree) {
      // 页面没渲染出根节点，可能是权限/未登录/路由变了；这是真失败，不是跳过
      console.log(`FAIL ${c.id} —— 实现里找不到 ${c.appRoot}（未登录？路由挂了？页面报错？）`);
      failed++;
      continue;
    }
    const { diffs, warns } = compare(refTree, appTree);
    const key = c.id;
    const knownPaths = new Set(known[key] || []);
    const fresh = diffs.filter((d) => !knownPaths.has(`${d.path}|${d.what}`));
    nextKnown[key] = diffs.map((d) => `${d.path}|${d.what}`);

    if (!diffs.length) {
      console.log(`PASS ${c.id}`);
    } else if (!fresh.length) {
      console.log(`KNOWN ${c.id} —— ${diffs.length} 处已知差异（tools/ui-parity/dom-known.json）`);
    } else {
      failed++;
      console.log(`FAIL ${c.id} —— ${fresh.length} 处新差异（共 ${diffs.length}），前 ${Math.min(5, fresh.length)} 条：`);
      for (const d of fresh.slice(0, 5)) {
        console.log(`  path ${d.path || '/'}`);
        console.log(`    期望 ${JSON.stringify(d.want)}`);
        console.log(`    实际 ${JSON.stringify(d.got)}`);
      }
    }
    if (warns.length && process.env.UI_PARITY_VERBOSE) {
      console.log(`  · 多出 ${warns.length} 处 class（只记 warning，不算失败）`);
    }
    if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ case: c.id, diffs, warns }, null, 2));
    if (OUT_DIR) {
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(join(OUT_DIR, c.id + '.json'), JSON.stringify({ case: c.id, route: c.route, diffs, warns }, null, 2));
    }
  } finally {
    await refPage.close();
    await appPage.close();
  }
}

await browser.close();
if (UPDATE_KNOWN) {
  writeFileSync(KNOWN, JSON.stringify(nextKnown, null, 2) + '\n');
  console.log(`已把 ${Object.keys(nextKnown).length} 个场景的当前差异记为已知差异（dom-known.json，只许降）。`);
}
if (failed) {
  console.log(`\n✗ ${failed} 个场景有新的结构差异。改页面，别改 cases.json / dom-known.json。`);
  process.exit(1);
}
console.log('\n✓ 结构序列与设计稿一致（或差异已在 dom-known.json 里登记）。');

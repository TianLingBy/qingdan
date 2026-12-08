#!/usr/bin/env node
// 结构验收：设计稿每页的「结构类」必须在实现里出现。
//
// 为什么需要它：文字锚点（title / 表头 / 筛选项）过了，不代表版式对。2026-11-29 工作台
// 就是「四个 KPI 卡名称自己起、主列+右栏变单列、柱状图写成六行字」，而 check.mjs 只比文字，
// 全绿。本脚本把每页在 design/v3.0/index.html 里实际用到的类名集合当结构签名，逐页比对。
//
// 用法：
//   node tools/ui-parity/structure.mjs                 # 全量
//   node tools/ui-parity/structure.mjs 工作台           # 按关键字
//   node tools/ui-parity/structure.mjs --files a.tsx,b.tsx   # CI：只查改动文件
//   node tools/ui-parity/structure.mjs --rebase        # 把当前缺口写进 baseline（只增不减地记账，慎用）
//   node tools/ui-parity/structure.mjs --no-ui-imports # 旧口径：只看页面自己写的类名
//
// 约定：
//   - structure.json 的 required = 设计稿该页的「结构类」（已剔除 22 页通用的外壳/状态类）；
//   - `_shell` 是应用外壳分组，其余下划线前缀保留给元数据；
//   - baseline = 这一页**已知**的缺口（历史存量）。出现 baseline 之外的缺口 → 红。
//   - enforce: true 的页（已重做完成的页 / 正在返工的页）baseline 必须为空，一天不许带缺口。
//   - 页面 import 的 `apps/web/src/ui/**` 组件画出来的类名算页面「有」（见下面 uiClassesOf）。
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const specPath = resolve(here, 'structure.json');
const spec = JSON.parse(readFileSync(specPath, 'utf8'));

const argv = process.argv.slice(2);
const filesIdx = argv.indexOf('--files');
const rebase = argv.includes('--rebase');
/** 只看页面自己写的类名（旧口径），用来核对「ui/ import 到底补了多少格」。 */
const noUiImports = argv.includes('--no-ui-imports');
const filter = filesIdx >= 0 ? null : argv.filter((a) => !a.startsWith('--')).join(' ').trim();
const changed = filesIdx >= 0
  ? new Set(
      (argv[filesIdx + 1] ?? '')
        .split(',')
        .map((s) => s.trim().replace(/\\/g, '/'))
        .filter(Boolean),
    )
  : null;

/** 从 tsx 里抽出所有「类名 token」：className="..." / className={`...`} / class 列表里的常量串 */
function classesOf(source) {
  const tokens = new Set();
  // 所有字符串字面量（含模板串），按空白切开当类名候选
  const literals = source.match(/(?:'[^'\n]*'|"[^"\n]*"|`[^`]*`)/g) ?? [];
  for (const lit of literals) {
    for (const token of lit.slice(1, -1).split(/[\s${}()["'`,]+/)) {
      if (token && /^[a-z][a-z0-9-]*$/i.test(token)) tokens.add(token);
    }
  }
  return tokens;
}

/* ---------- 顺 import 把 apps/web/src/ui/** 里的类名并进来 ----------
 *
 * 为什么要有这一段（D12）：`#510`/`#511` 之后，`component-only` 明禁页面写原语类名
 * （`chip` / `card` / `table` / `st` …），页面只能 import `apps/web/src/ui/**` 的组件；
 * 而本关原来只扫**页面源码里的字符串字面量**，于是 `<Chip>` 画出来的 `.chip`、
 * `<ListPage>` 画出来的 `.tools` 全被算成「页面没做结构」——两关在同一页上互相打脸
 * （`/audit-logs` 就是第一例：改用骨架后新增缺口 5，而页面一个类名都没少画）。
 *
 * 口径：**页面 import 了哪个组件，那个组件（以及它内部 import 的 ui 模块）写过的类名
 * 就算这个页面「有」**。只跟进 `apps/web/src/ui/**` 内的模块，不追业务组件与页面之间
 * 的互相引用 —— 否则一页 import 一个详情组件，整站的类名都会算到它头上。
 * 想还原旧口径（只看页面自己写了什么）：`--no-ui-imports`。
 */
const UI_DIR = resolve(repo, 'apps/web/src/ui');

function importsOf(source) {
  const specs = new Set();
  for (const m of source.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) specs.add(m[1]);
  return [...specs];
}

/** 把 import 的模块名解析成磁盘文件；只认相对路径与 `@/ui` 别名。 */
function resolveModule(spec, fromFile) {
  const base = spec.startsWith('.')
    ? resolve(dirname(fromFile), spec)
    : spec.startsWith('@/ui')
      ? resolve(repo, 'apps/web/src', spec.slice(2))
      : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts')]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // 不存在就试下一个后缀
    }
  }
  return null;
}

const inUi = (file) => file === UI_DIR || file.startsWith(`${UI_DIR}${sep}`);

function uiClassesOf(pageFile) {
  const tokens = new Set();
  const seen = new Set();
  const queue = [];
  for (const spec of importsOf(readFileSync(pageFile, 'utf8'))) {
    const target = resolveModule(spec, pageFile);
    if (target && inUi(target)) queue.push(target);
  }
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const token of classesOf(source)) tokens.add(token);
    for (const spec of importsOf(source)) {
      const target = resolveModule(spec, file);
      if (target && inUi(target)) queue.push(target);
    }
  }
  return tokens;
}

let failed = 0;
const rows = [];
for (const [key, page] of Object.entries(spec)) {
  if (key.startsWith('_') && key !== '_shell') continue;
  if (!page.file) continue;
  if (changed && ![...changed].some((f) => page.file.endsWith(f) || f.endsWith(page.file))) continue;
  if (filter && !`${key} ${page.file}`.includes(filter)) continue;
  if (filter === null && !changed && changed !== null) continue;

  const abs = resolve(repo, page.file);
  let source;
  try {
    source = readFileSync(abs, 'utf8');
  } catch {
    rows.push(`SKIP ${key}（找不到 ${page.file}）`);
    continue;
  }
  const have = classesOf(source);
  if (!noUiImports) for (const token of uiClassesOf(abs)) have.add(token);
  const missing = page.required.filter((c) => !have.has(c));
  const baseline = new Set(page.baseline ?? []);
  const fresh = missing.filter((c) => !baseline.has(c));

  if (rebase) {
    if (!page.enforce) page.baseline = missing;
    rows.push(`${page.enforce ? 'KEEP' : 'SET '} ${key}（${page.file}）baseline=${page.enforce ? (page.baseline ?? []).length : missing.length}`);
    continue;
  }

  if (fresh.length === 0) {
    rows.push(`PASS ${key}（${page.file}）缺口 ${missing.length}${missing.length ? '：' + missing.join(' ') : ''}`);
  } else {
    failed += 1;
    rows.push(`FAIL ${key}（${page.file}）新增缺口 ${fresh.length}：${fresh.join(' ')}`);
  }
}

if (rebase) writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8');
for (const row of rows) console.log(row);
if (failed) {
  console.log(`\n结构验收失败 ${failed} 页。修法：\n  1) 照 design/v3.0/index.html 该页的 DOM 结构写，不要自造类名替换结构类；\n  2) 确属设计稿改动 → 先找负责人重导 structure.json，不许自己改；\n  3) 只在 --rebase 时允许把缺口记进 baseline，且 enforce 页不允许带缺口。`);
  process.exit(1);
}
console.log('\n结构验收通过（没有 baseline 之外的新缺口）。');

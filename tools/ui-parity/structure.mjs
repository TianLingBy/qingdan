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
//
// 约定：
//   - structure.json 的 required = 设计稿该页的「结构类」（已剔除 22 页通用的外壳/状态类）；
//   - baseline = 这一页**已知**的缺口（历史存量）。出现 baseline 之外的缺口 → 红。
//   - enforce: true 的页（已重做完成的页 / 正在返工的页）baseline 必须为空，一天不许带缺口。
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const specPath = resolve(here, 'structure.json');
const spec = JSON.parse(readFileSync(specPath, 'utf8'));

const argv = process.argv.slice(2);
const filesIdx = argv.indexOf('--files');
const rebase = argv.includes('--rebase');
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

let failed = 0;
const rows = [];
for (const [key, page] of Object.entries(spec)) {
  if (key.startsWith('_')) continue;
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

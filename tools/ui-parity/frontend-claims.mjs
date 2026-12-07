#!/usr/bin/env node
/**
 * ui:claims —— 第 13 道关：前端「能力断言」不许与后端事实矛盾。
 *
 * 为什么要这一关（2026-12-05，来自 #563）：
 *   后端把 B 单完成、N 单发出/接收、A 入库建批次、R/S 完成、N→C 草稿、收款脱敏全做完了，
 *   但 `flow-map.ts` 的文案还停在「调用返回 501」「契约里没有这两个动作」。
 *   原有的机器关都比「文字锚点 / 结构类」——它们断言的是**文案本身**，
 *   文案与事实相反时照样全绿。于是 6 处过期描述在 22 页全 PASS 的情况下躺了一个多月。
 *
 * 这一关把「文案里说没有」与「契约/实现里到底有没有」做交叉核对：
 *   R1  `501` / `返回 501` 这类断言：若同一文件里提到的 operationId 在 apps/api 已挂载 → 红。
 *   R2  `契约里没有 X` 断言：若 `packages/contracts` 里 grep 到 X → 红。
 *   R3  `未上线 / 尚未上线` 断言：若该端点（如 /positions）在 contracts 有 operationId → 红。
 *   R4  `items[0] ??` 这类静默错配兜底 → 红（应只认精确匹配）。
 *
 * 已知合理用例写进 `claims-allowlist.json`（棘轮：只许降，新增必须写理由）。
 *
 * 用法：
 *   node tools/ui-parity/frontend-claims.mjs                 # 全量
 *   node tools/ui-parity/frontend-claims.mjs --files a.tsx   # CI：只查改动文件
 *   node tools/ui-parity/frontend-claims.mjs --rebase        # 把当前剩余写进 allowlist
 *   node tools/ui-parity/frontend-claims.mjs --list          # 打印规则
 *
 * 纪律：红 = 改前端文案（或去核实后端到底做没做），**不是改本脚本**。
 */
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const WEB = join(ROOT, 'apps/web/src');
const CONTRACTS = join(ROOT, 'packages/contracts/src');
const API = join(ROOT, 'apps/api/src/modules');
const ALLOWLIST = join(HERE, 'claims-allowlist.json');

const argv = process.argv.slice(2);
const filesIdx = argv.indexOf('--files');
const rebase = argv.includes('--rebase');
const listOnly = argv.includes('--list');
const changed = filesIdx >= 0
  ? argv[filesIdx + 1].split(',').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean)
  : null;

/* ------------------------------ 事实侧：后端会什么 ------------------------------ */

function walkFiles(dir, filter, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, filter, out);
    else if (filter(name)) out.push(full);
  }
  return out;
}

/** 契约里登记的 operationId 全集。 */
const CONTRACT_IDS = new Set();
/** 契约里出现过的所有标识符片段（用于 R2「契约里没有 X」核对）。 */
const CONTRACT_TEXT = [];
for (const f of walkFiles(CONTRACTS, (n) => /\.ts$/.test(n) && !/\.test\./.test(n))) {
  const s = readFileSync(f, 'utf8');
  CONTRACT_TEXT.push(s);
  for (const m of s.matchAll(/operationId:\s*'([^']+)'/g)) CONTRACT_IDS.add(m[1]);
}
const CONTRACT_BLOB = CONTRACT_TEXT.join('\n');
/** 逐行版本：用来判断某标识符是否是「真字段声明」（排除注释里「本文件不设 X」这类反向说明）。 */
const CONTRACT_TEXT_LINES = CONTRACT_BLOB.split('\n');

/** apps/api 路由里已挂载的 operationId（'op': handler 形式）。 */
const API_MOUNTED = new Set();
for (const f of walkFiles(API, (n) => /routes\.ts$/.test(n))) {
  const s = readFileSync(f, 'utf8');
  for (const m of s.matchAll(/'([a-z_]+\.[a-z_.]+)':\s*(?:async|\w)/g)) API_MOUNTED.add(m[1]);
}

/* ------------------------------ 规则 ------------------------------ */

const RULES = [
  {
    id: 'stale-501',
    /** 「调用返回 501」「501 未实现」这类断言 */
    match: /501/,
    explain: '文案声称返回 501（未实现）',
    /** hit 上下文里是否已经有同名 operationId 在 API 挂载 → 说明断言过期 */
    verify(line, fileText) {
      const near = line.match(/([a-z_]+\.[a-z_.]+)/g) ?? [];
      const stale = near.filter((id) => API_MOUNTED.has(id));
      return stale.length > 0 ? `同文件提到的 ${stale[0]} 已在 apps/api 挂载` : null;
    },
  },
  {
    id: 'contract-missing-claim',
    match: /契约里没有\s*[`'"]?([A-Za-z_][A-Za-z0-9_]*)`?'?/,
    explain: '声称契约里没有某筛选参数/字段',
    verify(line) {
      const m = line.match(/契约里没有\s*[`'"“]?([A-Za-z_][A-Za-z0-9_]*)/);
      if (!m) return null;
      const needle = m[1];
      if (needle.length < 4) return null;
      // 只在「说的是筛选/查询/列表参数」时才核对——那是这条断言最常出错的场景。
      if (!/筛选|参数|查询|排序|列表|filter|query/i.test(line)) return null;
      // 只认「真字段声明」（行首 identifier:），排除注释里提到「本文件不设 X」这种反向说明。
      const declaredAsField = CONTRACT_TEXT_LINES.some((l) => {
        const t = l.trim();
        if (t.startsWith('*') || t.startsWith('//')) return false;
        return new RegExp(`^${needle}\\s*:`).test(t);
      });
      return declaredAsField ? `契约里确实声明了字段 \`${needle}\`` : null;
    },
  },
  {
    id: 'not-online-claim',
    match: /尚未上线|还没上线|未上线/,
    explain: '声称某端点尚未上线',
    verify(line) {
      // 提取同一行里的端点路径，如 /positions
      const path = line.match(/\/[a-z][a-z0-9/-]*/);
      if (!path) return null;
      const seg = path[0].replace(/^\//, '').split('/')[0];
      if (!seg || seg.length < 3) return null;
      // 契约里是否登记了以该段为域的 operationId（如 platform.position.list）
      const hasOp = [...CONTRACT_IDS].some((id) => id.includes(seg.replace(/-/g, '_')));
      return hasOp ? `契约里已登记 ${seg} 相关 operationId` : null;
    },
  },
  {
    id: 'silent-fallback',
    match: /items\[0\]\s*\?\?|\?\?\s*page\.items\[0\]/,
    explain: '匹配失败时静默兜底成列表第一条（会串数据）',
    verify() {
      return '应只认精确匹配，匹配不到返回 null';
    },
  },
];

if (listOnly) {
  for (const r of RULES) console.log(`${r.id}: ${r.explain}`);
  process.exit(0);
}

/* ------------------------------ 扫描前端 ------------------------------ */

function webFiles() {
  if (changed) {
    return changed
      .map((f) => resolve(ROOT, f))
      .filter((f) => f.startsWith(WEB) && /\.(tsx?|css)$/.test(f) && existsSync(f) && !/\.test\./.test(f));
  }
  return walkFiles(WEB, (n) => /\.(tsx?|css)$/.test(n) && !/\.test\./.test(n));
}

let allow = {};
try {
  allow = JSON.parse(readFileSync(ALLOWLIST, 'utf8')).entries ?? {};
} catch {
  allow = {};
}

const problems = [];
const seen = new Set();
for (const file of webFiles()) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      if (!rule.match.test(line)) continue;
      const why = rule.verify(line, text);
      if (!why) continue;
      const key = `${rel}:${rule.id}:${line.trim().slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      problems.push({ rel, line: i + 1, rule: rule.id, text: line.trim().slice(0, 100), why });
    }
  });
}

if (rebase) {
  const next = {};
  for (const p of problems) next[`${p.rel}:${p.line}`] = { rule: p.rule, text: p.text, why: p.why };
  writeFileSync(
    ALLOWLIST,
    JSON.stringify(
      {
        note: '前端「能力断言」与后端事实矛盾的已知存量（棘轮，只许降）。新增必须写理由，禁止为了让关过而批量刷新。',
        updatedAt: new Date().toISOString().slice(0, 10),
        entries: next,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(`已把 ${problems.length} 处存量写入 ${relative(ROOT, ALLOWLIST)}`);
  process.exit(0);
}

const fresh = problems.filter((p) => !allow[`${p.rel}:${p.line}`]);
if (problems.length === 0) {
  console.log('能力断言检查通过：前端没有「说没有、其实有」的过期文案。');
  process.exit(0);
}

console.log(`能力断言检查：共 ${problems.length} 处，其中新增 ${fresh.length} 处。`);
for (const p of problems) {
  const tag = allow[`${p.rel}:${p.line}`] ? '存量' : '新增';
  console.log(`  [${tag}] ${p.rel}:${p.line} (${p.rule}) ${p.text}`);
  console.log(`         → ${p.why}`);
}
if (fresh.length > 0) {
  console.log(`
修法：
  1) 核实后端到底做没做（packages/contracts/src + apps/api/src/modules）；做了就改前端文案，没做才保留断言；
  2) 确实无法从文案判断的，在 tools/ui-parity/claims-allowlist.json 写一条并注明理由；
  3) 不许改本脚本的规则来让红变绿。
见 #563 / docs/ui/parity-plan.md。`);
  process.exit(1);
}
console.log('能力断言检查通过（只有已知存量）。');

#!/usr/bin/env node
/**
 * 颜色断言：v3.0 的令牌必须在「亮 / 暗」两种模式下都真正生效。
 *
 * 为什么需要它：INC-2026-11-29-01 里「颜色完全不对」不是色值抄错，而是级联输了 ——
 * `tokens-v013.css` / `app-v013.css` 的 `html[data-mode="light"]`（特异性 0,1,1）里
 * 写着 `--accent:#14161A`、`--text-1:#14161A`、`--bg-0:#FFFFFF`，而
 * `tokens-v30.css` 原先只在 `:root`（0,1,0）声明桥接，于是亮色下主色一直是近黑。
 *
 * 本脚本静态解析 CSS（不需要浏览器），对每个模式算出「哪条声明真正赢」，
 * 再与 `design/v3.0/index.html` 的期望值比对。任何一条不对 → 退出 1。
 *
 * 用法：node tools/ui-parity/colors.mjs [--verbose]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const CSS_DIR = path.join(ROOT, 'apps/web/src/styles');
const TOKENS_V30 = path.join(CSS_DIR, 'tokens-v30.css');
const INDEX_CSS = path.join(ROOT, 'apps/web/src/index.css');
const SRC_DIR = path.join(ROOT, 'apps/web/src');

/** 期望值来自 design/v3.0/index.html（`:root` = 亮色，`[data-theme="dark"]` = 暗色）。 */
const EXPECTED = {
  light: {
    '--bg': '#f5f4f0',
    '--surface': '#ffffff',
    '--ink': '#17160f',
    '--accent': '#dc4a26',
    '--text-1': '#17160f', // 桥接 -> var(--ink)
    '--bg-0': '#f5f4f0', // 桥接 -> var(--bg)；v0.13 写的是 #FFFFFF
    '--accent-light': '#dc4a26', // 桥接 -> var(--accent)；v0.13 写的是 #14161A
  },
  dark: {
    '--bg': '#0e0e0c',
    '--surface': '#171613',
    '--ink': '#f1efe8',
    '--accent': '#dc4a26',
    '--text-1': '#f1efe8',
    '--bg-0': '#0e0e0c',
    '--accent-light': '#dc4a26',
  },
};

/** 粗粒度特异性：带属性选择器（html[data-mode=...]）= 11，`:root` = 1。本仓库足够用。 */
function specificity(selector) {
  return /\[data-mode/.test(selector) ? 11 : 1;
}

/** 把一份 CSS 拆成 [{ selectors, vars, order }]，只关心自定义属性声明。 */
function parseBlocks(css, fileLabel) {
  const blocks = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  let order = 0;
  while ((m = re.exec(stripped)) !== null) {
    const selectors = m[1]
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    if (selectors.length === 0) continue;
    const vars = new Map();
    for (const decl of m[2].split(';')) {
      const idx = decl.indexOf(':');
      if (idx < 0) continue;
      const name = decl.slice(0, idx).trim();
      if (!name.startsWith('--')) continue;
      vars.set(name, decl.slice(idx + 1).trim());
    }
    if (vars.size > 0) {
      blocks.push({ selectors, vars, order: order++, file: fileLabel });
    }
  }
  return blocks;
}

/** 该块是否在某模式下生效。`:root` 两种模式都生效。 */
function appliesTo(block, mode) {
  return block.selectors.some((s) => {
    if (s === ':root' || s === 'html' || s === '*') return true;
    const mm = s.match(/^html\[data-mode=["']?(\w+)["']?\]$/);
    if (mm) return mm[1] === mode;
    return false;
  });
}

/** 按「特异性 → 源序」选出该模式下真正生效的声明表。 */
function winningVars(blocks, mode) {
  const winners = new Map();
  for (const block of blocks) {
    if (!appliesTo(block, mode)) continue;
    const spec = Math.max(...block.selectors.map(specificity));
    for (const [name, value] of block.vars) {
      const prev = winners.get(name);
      if (!prev || spec > prev.spec || (spec === prev.spec && block.order >= prev.order)) {
        winners.set(name, { value, spec, order: block.order, file: block.file });
      }
    }
  }
  return winners;
}

/** 解析单层 var(--x)，用于校验桥接变量最终落到什么颜色。 */
function resolveValue(name, winners, depth = 0) {
  const entry = winners.get(name);
  if (!entry) return null;
  const raw = entry.value.trim();
  const mm = raw.match(/^var\(\s*(--[\w-]+)\s*(?:,[^)]*)?\)$/);
  if (mm && depth < 5) {
    const inner = resolveValue(mm[1], winners, depth + 1);
    return inner === null ? null : { value: inner.value, chain: [name, ...inner.chain] };
  }
  return { value: raw, chain: [name] };
}

function normalize(value) {
  return value.toLowerCase().replace(/\s+/g, '');
}

function checkImportOrder(problems) {
  let css;
  try {
    css = readFileSync(INDEX_CSS, 'utf8');
  } catch {
    problems.push('读不到 apps/web/src/index.css');
    return [];
  }
  const imports = [...css.matchAll(/@import\s+"([^"]+)"/g)].map((m) => m[1]);
  const find = (name) => imports.findIndex((p) => p.includes(name));
  const tokens = find('tokens-v30.css');
  const base = find('app-v30.css');
  const ext = find('app-v30-ext.css');

  // v0.13 的两张表必须彻底离开导入链：它们的 `border-radius:999px!important` / `font-size:16px`
  // 会把稿子的 32px chip、10px 圆角、12.5px 字号压回去（事故第一层原因，见 docs/postmortem-2026-11-29-ui-parity.md）。
  const legacy = imports.filter((p) => p.includes('tokens-v013.css') || p.includes('app-v013.css'));
  if (legacy.length > 0) {
    problems.push(
      `index.css 又把 v0.13 的样式表拉回来了（${legacy.join('、')}）：它们的 !important 会压掉稿子尺寸，v3.0 下不许出现`,
    );
  }

  if (tokens < 0 || base < 0) {
    problems.push('index.css 里找不到 tokens-v30.css 或 app-v30.css 的 @import');
    return imports;
  }
  if (tokens > base) {
    problems.push(
      `index.css 的导入顺序错了：tokens-v30.css（第 ${tokens + 1} 个）必须在 app-v30.css（第 ${base + 1} 个）之前，否则令牌来得比使用它的规则还晚`,
    );
  }
  if (ext >= 0 && ext < base) {
    problems.push(
      `index.css 的导入顺序错了：app-v30-ext.css（第 ${ext + 1} 个）必须在 app-v30.css（第 ${base + 1} 个）之后，它是偏差层、只许覆盖不许被覆盖`,
    );
  }
  return imports;
}

/**
 * 按 index.css 的导入顺序解析**全部**本地样式表 —— 只解析 tokens-v30.css 是不够的：
 * 事故正是「v30 的声明明明写了，但被 v0.13 的同名声明按特异性/源序压住」。
 */
function parseAllStyles(imports, problems) {
  const blocks = [];
  let order = 0;
  for (const spec of imports) {
    if (!spec.startsWith('.')) continue; // "tailwindcss" 之类的外部包跳过
    const file = path.resolve(SRC_DIR, spec);
    let css;
    try {
      css = readFileSync(file, 'utf8');
    } catch {
      continue; // 允许仓库里不存在的可选样式表
    }
    const label = path.relative(SRC_DIR, file).replace(/\\/g, '/');
    for (const block of parseBlocks(css, label)) {
      block.order = order++;
      blocks.push(block);
    }
  }
  if (blocks.length === 0) problems.push('没有解析到任何样式表（检查 apps/web/src/index.css 的 @import）');
  return blocks;
}

function main() {
  const verbose = process.argv.includes('--verbose');
  const problems = [];

  const imports = checkImportOrder(problems);
  const blocks = parseAllStyles(imports, problems);
  if (!blocks.length) {
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }

  const report = [];
  for (const [mode, expected] of Object.entries(EXPECTED)) {
    const winners = winningVars(blocks, mode);
    for (const [name, want] of Object.entries(expected)) {
      const resolved = resolveValue(name, winners);
      if (!resolved) {
        problems.push(`[${mode}] ${name} 没有在任何生效的声明里出现（会被 v0.13 的值接管）`);
        continue;
      }
      const got = normalize(resolved.value);
      if (got !== normalize(want)) {
        const via = resolved.chain.length > 1 ? `（经 ${resolved.chain.join(' -> ')}）` : '';
        problems.push(`[${mode}] ${name} = ${resolved.value}${via}，期望 ${want}`);
        continue;
      }
      const via = resolved.chain.length > 1 ? `（经 ${resolved.chain.join(' -> ')}）` : '';
      const from = winners.get(name)?.file ?? '?';
      report.push(
        `  ok  ${mode.padEnd(5)} ${name.padEnd(15)} ${resolved.value}${via}  [${from}]`,
      );
    }
  }

  if (verbose) console.log(report.join('\n'));

  if (problems.length > 0) {
    console.error(`颜色断言失败 ${problems.length} 项：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    console.error(`
修法：
  1) design/v3.0/index.html 是唯一真源，照它的值改 apps/web/src/styles/tokens-v30.css；
  2) 桥接（--bg-0 / --text-1 / --accent-light …）必须写进
     \`:root, html[data-mode="light"], html[data-mode="dark"]\` 这个选择器列表，
     只写在 :root 会被 v0.13 的 html[data-mode="light"]（特异性 0,1,1）压掉；
  3) 不要为了让断言过而改本脚本或期望值 —— 期望值抄自稿子。
见 docs/decisions.md D107 与 docs/postmortem-2026-11-29-ui-parity.md。
`);
    process.exit(1);
  }

  console.log(`颜色断言通过：亮/暗两种模式各 ${Object.keys(EXPECTED.light).length} 个关键变量取值正确。`);
}

main();

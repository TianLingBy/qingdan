#!/usr/bin/env node
/**
 * 第 4 道机器关：不许出现 Tailwind 的「死色」。
 *
 * 为什么：INC-2026-11-29-01 里暗色模式下 `<h1>`、KPI 数字全是黑的 —— 因为外壳
 * `apps/web/src/layouts/AppLayout.tsx` 挂着 `text-slate-900`，页面又没声明自己的文字色，
 * 全部继承成近黑。切令牌、切主题都没用，因为这些地方压根没走令牌。
 * 稿子的写法是 `.card{color:var(--ink)}`，暗色下 `--ink` 自动变亮。
 *
 * 规则：`apps/web/src/**` 的 tsx 里，颜色只能用语义类（`.st` / `.tag` / `--ink-*` / `--accent`），
 * 不许写 `text-slate-900` / `bg-white` 这类调色板工具类。
 *
 * 两种额度：
 *   - `enforce` 里的文件：必须 0 处（外壳、已验收页）；
 *   - 其余文件：记在 `baseline` 里，只许降不许升（棘轮），返工那页时把它打到 0。
 *
 * 用法：
 *   node tools/ui-parity/tailwind-colors.mjs                 # 全量
 *   node tools/ui-parity/tailwind-colors.mjs --files a.tsx   # CI：只查改动文件
 *   node tools/ui-parity/tailwind-colors.mjs --rebase        # 把当前数字写回 baseline
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'apps/web/src');
const CONFIG = path.join(ROOT, 'tools/ui-parity/tailwind-colors.json');

const PALETTE =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black';
const PREFIX =
  'text|bg|border|border-t|border-r|border-b|border-l|ring|divide|from|to|via|placeholder|fill|stroke|outline|decoration|accent|caret|shadow';

/** 只在 className / clsx 里出现的字符串也会被扫到；误伤极少，宁可多抓。 */
const PATTERN = new RegExp(`\\b(?:${PREFIX})-(?:${PALETTE})(?:-\\d{2,3})?\\b`, 'g');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, out);
      continue;
    }
    if (!/\.(tsx|ts)$/.test(name)) continue;
    if (/\.test\.(tsx|ts)$/.test(name)) continue;
    out.push(full);
  }
  return out;
}

function hitsOf(file) {
  const src = readFileSync(file, 'utf8');
  const hits = src.match(PATTERN) ?? [];
  return { count: hits.length, sample: [...new Set(hits)].slice(0, 4) };
}

function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

function loadConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch {
    return { note: '', enforce: [], baseline: {} };
  }
}

function main() {
  const args = process.argv.slice(2);
  const rebase = args.includes('--rebase');
  const filesFlag = args.indexOf('--files');
  const filter = filesFlag >= 0 ? (args[filesFlag + 1] ?? '').split(',').filter(Boolean) : null;

  const config = loadConfig();
  const enforce = new Set(config.enforce ?? []);
  const baseline = { ...(config.baseline ?? {}) };

  let files = walk(SRC);
  if (filter) {
    files = files.filter((f) => {
      const r = rel(f);
      return filter.some((p) => r === p || r.endsWith(p) || p.endsWith(r));
    });
  }

  const problems = [];
  const notes = [];
  const nextBaseline = {};

  for (const file of files) {
    const r = rel(file);
    const { count, sample } = hitsOf(file);
    if (rebase) {
      if (!enforce.has(r) && count > 0) nextBaseline[r] = count;
      continue;
    }
    if (count === 0) continue;

    if (enforce.has(r)) {
      problems.push(`${r} 是 enforce 文件，仍有 ${count} 处死色：${sample.join(' ')}`);
      continue;
    }
    const allowed = baseline[r] ?? 0;
    if (count > allowed) {
      problems.push(`${r} 死色 ${count} 处，基线 ${allowed}：${sample.join(' ')}`);
    } else if (count < allowed) {
      notes.push(`${r} 已降到 ${count} 处（基线 ${allowed}），返工完请跑 --rebase 把基线收下来`);
    }
  }

  if (rebase) {
    const next = { ...config, note: config.note ?? '', baseline: nextBaseline };
    writeFileSync(CONFIG, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`已写回基线：${Object.keys(nextBaseline).length} 个文件有死色。`);
    return;
  }

  if (notes.length > 0) {
    console.log(notes.map((n) => `  · ${n}`).join('\n'));
  }

  if (problems.length > 0) {
    console.error(`Tailwind 死色检查失败 ${problems.length} 项：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    console.error(`
修法：
  1) 颜色一律用语义类或令牌：状态用 .st / .st.now / .st.ok / .st.warn / .st.bad（见 app-v30.css），
     文字用 var(--ink) / var(--ink-2) / var(--ink-3)，背景用 var(--surface) / var(--surface-2)；
  2) 设计稿 design/v3.0/index.html 是唯一真源，那边没有任何 Tailwind 调色板类；
  3) 页面收干净了跑一次 \`node tools/ui-parity/tailwind-colors.mjs --rebase\` 收基线；
  4) 不要为了让关过而改本脚本或 baseline 里的数字。
见 docs/decisions.md D107 与 docs/postmortem-2026-11-29-ui-parity.md。
`);
    process.exit(1);
  }

  console.log('Tailwind 死色检查通过：改动范围内没有新增硬编码颜色。');
}

main();

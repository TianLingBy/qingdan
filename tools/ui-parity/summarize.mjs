#!/usr/bin/env node
/**
 * 把 ui:dom / ui:pixel 的产物汇总成一份可入库的 Markdown（docs/ui/parity-reports/<date>.md）
 * 并复制各场景的 dom.json（不含截图，截图在 gitignore 的 tools/ui-parity/reports/ 里）。
 *
 * 用法：node tools/ui-parity/summarize.mjs --dom D:\AI\browser-output\dom-reports --date 2026-11-29
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };

const DOM_DIR = opt('--dom', join(HERE, 'dom-reports'));
const DATE = opt('--date', new Date().toISOString().slice(0, 10));
const PIXEL_DIR = join(HERE, 'reports');
const OUT_DIR = join(ROOT, 'docs/ui/parity-reports');
const OUT_DOM = join(OUT_DIR, 'dom');

mkdirSync(OUT_DOM, { recursive: true });

const rows = [];
const names = existsSync(DOM_DIR) ? readdirSync(DOM_DIR).filter((f) => f.endsWith('.json')) : [];
for (const f of names.sort()) {
  const data = JSON.parse(readFileSync(join(DOM_DIR, f), 'utf8'));
  copyFileSync(join(DOM_DIR, f), join(OUT_DOM, f));
  const rep = join(PIXEL_DIR, data.case, 'report.json');
  const ratio = existsSync(rep) ? JSON.parse(readFileSync(rep, 'utf8')).ratio : null;
  rows.push({ ...data, ratio });
}

const pct = (v) => (v == null ? '—' : (v * 100).toFixed(2) + '%');
const label = (id) => id.replace(/-light$/, '').replace(/-dark$/, '') + (id.endsWith('-dark') ? '（暗）' : '');

let md = `# UI 平权实测报告 ${DATE}

> 由 \`pnpm ui:dom\`（结构序列，容差 0）与 \`pnpm ui:pixel\`（像素，基线只取自设计稿）生成。
> 逐场景明细在 \`docs/ui/parity-reports/dom/<场景>.json\`；截图（actual/diff）在本地 \`tools/ui-parity/reports/\`，不入库。
> **怎么读**：「结构差异」是当前实现与设计稿的真实不同条数（>0 即未达标）；「像素差异」是整页差异率（阈值 0.1%）。

| 页面 | 结构差异 | 像素差异 | 前三条结构差异 |
| --- | --- | --- | --- |
`;

for (const r of rows) {
  const top = r.diffs.slice(0, 3).map((d) => `${d.path || '/'} ${d.what}${d.want !== undefined ? '（期望 ' + short(d.want) + '，实际 ' + short(d.got) + '）' : ''}`);
  md += `| ${label(r.case)} | ${r.diffs.length} | ${pct(r.ratio)} | ${top.join('<br>')} |\n`;
}

md += `

## 汇总

- 场景数：${rows.length}（22 页亮色 + 2 个暗色对照）
- 结构完全一致的场景：${rows.filter((r) => r.diffs.length === 0).length}
- 像素差异在 0.1% 以内的场景：${rows.filter((r) => r.ratio != null && r.ratio <= 0.001).length}
- 最大像素差异：${rows.filter((r) => r.ratio != null).sort((a, b) => b.ratio - a.ratio)[0]?.case ?? '—'} ${pct(rows.filter((r) => r.ratio != null).sort((a, b) => b.ratio - a.ratio)[0]?.ratio)}

## 复现

\`\`\`powershell
# 1) 起设计稿静态服务（免得 file:// 与浏览器限制打架）
python -m http.server 8781 --directory design/v3.0
# 2) 生成本地登录态（验证码先由服务端签发）
node tools/ui-parity/login.mjs --phone 10000000001 --code 000000
# 3) 跑两关
pnpm ui:dom --out-dir $env:TEMP\\dom-reports
pnpm ui:pixel
# 4) 汇总成本文
node tools/ui-parity/summarize.mjs --dom $env:TEMP\\dom-reports --date ${DATE}
\`\`\`
`;

function short(v) {
  const s = JSON.stringify(v);
  return s === undefined ? '—' : s.length > 60 ? s.slice(0, 60) + '…' : s;
}

writeFileSync(join(OUT_DIR, `${DATE}.md`), md);
console.log(`已写出 docs/ui/parity-reports/${DATE}.md（${rows.length} 个场景，dom json 复制到 docs/ui/parity-reports/dom/）`);

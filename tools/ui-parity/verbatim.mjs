#!/usr/bin/env node
/**
 * ui:verbatim —— 第 2 道机器关：app-v30.css 必须仍是设计稿 <style> 的逐字副本。
 *
 * 为什么需要：事故的第一层原因就是「有人照着稿子重写了一遍 CSS」。
 * 上一版 app-v30.css 与稿子的 504 条规则里，196 条同名规则的值被改过，
 * 于是每个页面都「类名对、长得不像」。这道关把「手改样式」变成一次构建失败。
 *
 * 比较方式：不比对原始文本（会被 prettier、行尾、缩进干扰），而是
 *   1. 两边都去掉注释、去掉 @import 之类的外链；
 *   2. 按 `}` 切成语句块，逐块把空白压成一个空格再比；
 *   3. 第一个不一致的块，打印稿子行号 + 双方内容（各自截断到 160 字）。
 *
 * 用法：
 *   node tools/ui-parity/verbatim.mjs            # 全量比对
 *   node tools/ui-parity/verbatim.mjs --quiet    # 只报一行结论
 *
 * 退出码：0 = 与稿子一致；1 = 有偏差（含规则数量不同）。
 *
 * 规矩（docs/ui/frontend-change-rules.md 第十二节）：
 *   要改样式 → 先改 design/v3.0/index.html → 再把 <style> 整块重新复制到 app-v30.css。
 *   不许在本文件里手改数值；自家发明的类放 app-v30-ext.css。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DESIGN = path.join(ROOT, 'design/v3.0/index.html');
const APP_CSS = path.join(ROOT, 'apps/web/src/styles/app-v30.css');
const QUIET = process.argv.includes('--quiet');

/** 去掉注释（含文件头的出处说明），并把空白压平。 */
function normalizeBlock(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>])\s*/g, '$1')
    .trim();
}

/** 把一段 CSS 切成「每条规则一块」，顺便记下它在原文中的起始行号。 */
function toRules(css) {
  const rules = [];
  let buf = '';
  let startLine = 1;
  let line = 1;
  let depth = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '\n') line++;
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const skipped = end < 0 ? css.length : end + 2;
      for (let j = i; j < skipped; j++) if (css[j] === '\n') line++;
      i = skipped - 1;
      continue;
    }
    if (buf.trim() === '') startLine = line;
    buf += ch;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const block = normalizeBlock(buf);
        if (block) rules.push({ text: block, line: startLine });
        buf = '';
      }
    }
  }
  const tail = normalizeBlock(buf);
  if (tail) rules.push({ text: tail, line: startLine });
  return rules;
}

function main() {
  const html = readFileSync(DESIGN, 'utf8');
  const m = html.match(/<style>([\s\S]*?)<\/style>/);
  if (!m) {
    console.error('✗ 在 design/v3.0/index.html 里找不到 <style> 块');
    process.exit(1);
  }
  const designRules = toRules(m[1]).filter((r) => !r.text.startsWith('@import'));
  const appRules = toRules(readFileSync(APP_CSS, 'utf8')).filter((r) => !r.text.startsWith('@import'));

  const problems = [];
  if (designRules.length !== appRules.length) {
    problems.push(
      `规则数量不同：稿子 ${designRules.length} 条，app-v30.css ${appRules.length} 条` +
        (appRules.length < designRules.length ? '（少了规则 = 有人删过）' : '（多了规则 = 手写过）'),
    );
  }

  const limit = Math.min(designRules.length, appRules.length);
  for (let i = 0; i < limit && problems.length < 8; i++) {
    const a = designRules[i];
    const b = appRules[i];
    if (a.text === b.text) continue;
    problems.push(
      `第 ${i + 1} 条与稿子不同（稿子 design/v3.0/index.html:${a.line}）\n` +
        `    稿子: ${a.text.slice(0, 160)}\n` +
        `    我们: ${b.text.slice(0, 160)}`,
    );
  }

  if (problems.length === 0) {
    if (!QUIET) console.log(`逐字副本校验通过：${designRules.length} 条规则与设计稿完全一致。`);
    return;
  }

  console.error('✗ app-v30.css 不再是设计稿 <style> 的逐字副本：');
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    '\n修法：\n' +
      '  1) 要改样式，先改 design/v3.0/index.html（唯一真源），再把 <style> 整块复制到 app-v30.css；\n' +
      '  2) 自家发明的类请放 apps/web/src/styles/app-v30-ext.css，并在头注释写理由；\n' +
      '  3) 不要为了让本脚本通过而改它 —— 它比的是稿子。\n' +
      '见 docs/ui/parity-plan.md 第 2 道关与 docs/decisions.md D107。',
  );
  process.exit(1);
}

main();

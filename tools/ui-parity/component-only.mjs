#!/usr/bin/env node
/**
 * ui:component-only —— 第 3 道机器关：页面与外壳不许自己拼设计稿的零件。
 *
 * 为什么需要：22 页事故里「状态片红了、按钮橙了、卡片圆角不对」全部来自
 * 页面手写 `className="chip on"` / `"btn btn-p"` / `"card"` —— 类名一自由，
 * 组件层就形同虚设（同一个「发起盘点单」在 6 个页面里有 4 种写法）。
 *
 * 规则（用 TypeScript AST 扫，不做正则匹配）：
 *   R1  `apps/web/src/pages/**`、`apps/web/src/layouts/**` 里
 *       JSX 的 `className` 字面量不得包含设计稿原语类名（见 PRIMITIVES）。
 *   R2  同一范围内 `style={{ … }}` 不得出现颜色/尺寸属性
 *       （允许 `--c` 这类 CSS 变量透传，那是稿子自己的用法）。
 *   R3  `apps/web/src/ui/**` 内部不受限（组件本来就该写类名）。
 *
 * 用法：
 *   node tools/ui-parity/component-only.mjs                 # 全量
 *   node tools/ui-parity/component-only.mjs --files a.tsx   # CI 只查改动文件
 *   node tools/ui-parity/component-only.mjs --list          # 打印原语类名清单
 *
 * 退出码：0 = 干净；1 = 有违规。
 *
 * 注：`apps/web/src/ui/**`（#510 组件库）落地后，本关还会加一条「页面只准 import @/ui」；
 * 现在那层还不存在，先只拦「自己拼零件」。
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SRC = path.join(ROOT, 'apps/web/src');
const SCOPES = ['pages', 'layouts'].map((d) => path.join(SRC, d));
const BASELINE = path.join(ROOT, 'tools/ui-parity/component-only.json');

/** 设计稿里属于「零件」的类名：页面不许直接写，要写在 ui/ 组件里。 */
const PRIMITIVES = new Set([
  // 容器与骨架
  'card', 'card-h', 'panel', 'sec', 'hero', 'vessel', 'batchcard', 'chartbox',
  // 按钮与工具栏
  'btn', 'pri', 'sm', 'big', 'acts', 'rowacts', 'tools', 'ph',
  // 状态与标签
  'chip', 'chips', 'st', 'tag', 'kpi', 'kpi-l', 'kpi-v', 'kpi-m', 'kpis',
  // 表单
  'fm', 'c3', 'field', 'ipt', 'sel', 'modal', 'modalActs', 'lg-form', 'lg-field',
  // 表格与分页
  'r-row', 'r', 'tf', 'pager', 'tw', 'thead', 'tbody',
  // 分段与检索
  'seg', 'search', 'datebox', 'kbd',
  // 四态
  'sk', 'sk-card', 'st-block', 'st-empty', 'st-error', 'st-loading', 'st-filled',
  // 外壳
  'sb', 'sb-head', 'sb-foot', 'brand', 'nav', 'nav-open', 'topbar', 'crumb', 'ava',
]);

/** style={{}} 里允许的键：CSS 变量（稿子用 --c 给状态片上色）。 */
function allowedStyleKey(key) {
  return key.startsWith('--');
}

/** 目录是否存在（`apps/web/src/ui` 还没建时不要抛错）。 */
function statSafe(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, out);
      continue;
    }
    if (!/\.tsx$/.test(name)) continue;
    if (/\.test\.tsx$/.test(name)) continue;
    out.push(full);
  }
  return out;
}

/** className 字面量里出现的原语类名。 */
function primitiveClassesInText(text) {
  const hits = [];
  for (const token of text.split(/\s+/)) {
    if (PRIMITIVES.has(token)) hits.push(token);
  }
  return hits;
}

function checkFile(file, problems) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'className' && node.initializer) {
      const init = node.initializer;
      const texts = [];
      if (ts.isStringLiteral(init)) texts.push(init.text);
      else if (ts.isJsxExpression(init) && init.expression) {
        const expr = init.expression;
        if (ts.isStringLiteral(expr)) texts.push(expr.text);
        else if (ts.isTemplateExpression(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          if (ts.isNoSubstitutionTemplateLiteral(expr)) texts.push(expr.text);
          else {
            texts.push(expr.head.text);
            for (const span of expr.templateSpans) texts.push(span.literal.text);
          }
        } else if (ts.isCallExpression(expr)) {
          for (const arg of expr.arguments) {
            if (ts.isArrayLiteralExpression(arg)) {
              for (const el of arg.elements) if (ts.isStringLiteral(el)) texts.push(el.text);
            } else if (ts.isStringLiteral(arg)) texts.push(arg.text);
          }
        }
      }
      const hits = [...new Set(texts.flatMap(primitiveClassesInText))];
      if (hits.length > 0) {
        problems.push(
          `${rel}:${lineOf(node)} 手写了设计稿零件类名 ${hits.map((h) => `"${h}"`).join('、')} —— ` +
            '页面只能调 @/ui 的组件（Chip/Button/Card/Status/…），不许自己拼',
        );
      }
    }

    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'style' && node.initializer) {
      const init = node.initializer;
      let obj = null;
      if (ts.isJsxExpression(init) && init.expression && ts.isObjectLiteralExpression(init.expression)) {
        obj = init.expression;
      }
      if (obj) {
        const bad = [];
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key = prop.name.getText(source).replace(/^['"]|['"]$/g, '');
          if (!allowedStyleKey(key)) bad.push(key);
        }
        if (bad.length > 0) {
          problems.push(
            `${rel}:${lineOf(node)} 用了行内样式 ${bad.map((b) => `"${b}"`).join('、')} —— ` +
              '颜色与尺寸只能来自 tokens-v30.css 的变量；只允许透传 --c 这类 CSS 变量',
          );
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(source);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    console.log([...PRIMITIVES].sort().join(' '));
    return;
  }

  const filesFlag = args.indexOf('--files');
  let files;
  if (filesFlag >= 0 && args[filesFlag + 1]) {
    files = args[filesFlag + 1]
      .split(',')
      .map((f) => path.resolve(ROOT, f.trim()))
      .filter((f) => /\.tsx$/.test(f) && !/\.test\.tsx$/.test(f))
      .filter((f) => SCOPES.some((s) => f.startsWith(s)) && statSync(f, { throwIfNoEntry: false })?.isFile());
  } else {
    files = SCOPES.flatMap((dir) => (statSync(dir, { throwIfNoEntry: false }) ? walkFiles(dir) : []));
  }

  if (files.length === 0) {
    console.log('component-only: 本次没有需要检查的页面文件。');
    return;
  }

  /** 逐文件计数：{ "apps/web/src/pages/...": 12 } */
  const counts = new Map();
  const details = new Map();
  for (const file of files) {
    const problems = [];
    checkFile(file, problems);
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    counts.set(rel, problems.length);
    details.set(rel, problems);
  }

  // 棘轮：存量记进 baseline，只许降；新文件默认额度 0（= 一次都不许手写零件）。
  let baseline = {};
  try {
    baseline = JSON.parse(readFileSync(BASELINE, 'utf8')).files ?? {};
  } catch {
    baseline = {};
  }

  if (args.includes('--rebase')) {
    if (filesFlag >= 0) {
      console.error('✗ --rebase 只能全量跑（不许只刷改动文件），否则基线会被悄悄放大');
      process.exit(1);
    }
    const sorted = {};
    for (const [rel, n] of [...counts].sort()) if (n > 0) sorted[rel] = n;
    writeFileSync(
      BASELINE,
      JSON.stringify(
        {
          note: '手写零件类名的存量额度（棘轮，只许降）。新增页面默认 0。刷新只能由工具维护者在 PR 里写明原因。—— docs/ui/parity-plan.md 第 3 道关',
          updatedAt: new Date().toISOString().slice(0, 10),
          files: sorted,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(`已把 ${Object.keys(sorted).length} 个文件的存量写入 ${path.relative(ROOT, BASELINE)}（共 ${[...counts.values()].reduce((a, b) => a + b, 0)} 处）。`);
    return;
  }

  const failures = [];
  for (const [rel, n] of counts) {
    const allowed = baseline[rel] ?? 0;
    if (n > allowed) {
      failures.push({
        rel,
        allowed,
        actual: n,
        // 只把「超出额度」的部分打出来，避免存量噪音
        messages: (details.get(rel) ?? []).slice(allowed),
      });
    }
  }

  if (failures.length === 0) {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    console.log(
      `component-only 通过：${counts.size} 个页面/外壳文件里新增手写零件 0 处（存量 ${total} 处按 baseline 棘轮记账，只许降）。`,
    );
    return;
  }

  const added = failures.reduce((n, f) => n + (f.actual - f.allowed), 0);
  const uiDir = path.join(SRC, 'ui');
  const hasUiKit = statSafe(uiDir);
  if (!hasUiKit) {
    // #510（组件库）没落地之前，页面照稿子搬 DOM 必然要写 card / btn / chip ——
    // 那时这条关只会拦住所有正确答案。改成只告警不拦；`apps/web/src/ui/` 一出现就自动转硬拦。
    console.warn(`⚠ 新增 ${added} 处「自己拼零件」（${failures.length} 个文件）—— 暂不拦截：apps/web/src/ui/ 还没落地（#510）。`);
    for (const f of failures.slice(0, 10)) console.warn(`  ${f.rel}  额度 ${f.allowed} → 实际 ${f.actual}`);
    console.warn('  组件库落地后本关自动转为硬拦；在那之前请把重复的块记进 docs/ui/component-catalog.md 候选。');
    return;
  }
  console.error(`✗ 新增 ${added} 处「自己拼零件」（涉及 ${failures.length} 个文件）：`);
  for (const f of failures.slice(0, 20)) {
    console.error(`  ${f.rel}  额度 ${f.allowed} → 实际 ${f.actual}`);
    for (const msg of f.messages.slice(0, 5)) console.error(`    - ${msg}`);
  }
  if (failures.length > 20) console.error(`  …还有 ${failures.length - 20} 个文件`);
  console.error(
    '\n修法：\n' +
      '  1) 用 apps/web/src/ui/** 里的组件（Chip / Button / Card / Status / PageHeader / Table / Pager …）；\n' +
      '  2) 组件还没覆盖到 → 先在 #510 补组件，不要在页面里临时拼；\n' +
      '  3) 颜色/尺寸一律走 tokens-v30.css 的语义变量，不许行内写死；\n' +
      '  4) 存量额度只许降：改到某页时顺手把该页的额度打到 0，并同步下调 baseline。\n' +
      '见 docs/ui/parity-plan.md 第 3 道关、docs/ui/frontend-change-rules.md 第十二节。',
  );
  process.exit(1);
}

main();

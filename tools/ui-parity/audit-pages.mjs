/**
 * 「逐块对照稿子」的机器版（#431 重做第一批，2026-11-29）。
 *
 * 用法（先起联调环境）：
 *   node tools/ui-parity/audit-pages.mjs                 # 六页全跑
 *   node tools/ui-parity/audit-pages.mjs sales-orders     # 只跑一页
 *   node tools/ui-parity/audit-pages.mjs --json           # 输出 JSON（给 CI / 别的脚本吃）
 *
 * 前置：API(:3000) + Vite(:5173) + 无头 Chrome(:9222)，并且**种子数据要齐**（四态）。
 * 脚本只读 DOM，不写页面；截图另由 `.tmp/e2e-v013/shoot-*-redo.mjs` 负责。
 *
 * 为什么需要它：`check.mjs` 只核「标题 / 表头 / 统计片」三样文字（那是 CI 门禁，必须稳定）；
 * 但上一轮返工的教训是——文字对齐了，结构仍然能跑偏（页头没换成 `.ph`、表头没右对齐、
 * 分页条不画、行内还挂着按钮）。这里把这些能机的都量一遍，并且**给每一条不一致分类**：
 *
 *   一致       两边归一化后相同
 *   数据依赖   稿子是演示数据、真实应用是种子数据，条数 / 统计片条目天然不同
 *   已登记     明确写进 `docs/ui/v3.0-redo/*.md` 的有意差异（下面 KNOWN_DIFFS，逐条带理由）
 *   真不一致   以上都不是 —— 这才是要动手的东西
 *
 * 稿子取 `design/v3.0/index.html#<hash>` 的 `#page`；实现取真实应用的 `section.page-body`。
 * 两边类名是同一套（`.ph` / `.acts` / `.tools` / `.chips` / `.chip` / `.tf` / `.list-card`），
 * 所以选择器可以共用 —— 类名对不上就跑不出数来，这本身就是「骨架照抄」的验收。
 */
import { mkdirSync, writeFileSync } from 'node:fs';

const CDP = process.env.CDP_URL ?? 'http://127.0.0.1:9222';
const APP = process.env.APP_URL ?? 'http://localhost:5173';
const PROTO =
  process.env.PROTO_URL ??
  'file:///C:/Users/LZY/WorkBuddy/2026-11-04-22-19-35/qingdan/design/v3.0/index.html';
const OUT_DIR = '.tmp/e2e-v013';

const PAGES = [
  { key: 'purchase-orders', route: '/purchase-orders', label: '采购单 A' },
  { key: 'processing-orders', route: '/processing-orders', label: '加工单 B' },
  { key: 'sales-orders', route: '/sales-orders', label: '销售单 E' },
  { key: 'internal-trades', route: '/internal-trades', label: '内部交易单 N' },
  { key: 'settlements', route: '/settlements', label: '结算单 C' },
  { key: 'reversals', route: '/reversals', label: '冲正单据' },
];

/**
 * 已登记的有意差异：`<page key>|<检查项>` → 理由。
 * 每一条都必须能在 `docs/ui/v3.0-redo/` 里找到对应段落；找不到就说明该登记的没登记。
 */
const KNOWN_DIFFS = {
  'purchase-orders|页头按钮': '`导出 CSV` 不画：属 #425「本期不接」清单（前端 `ApiClient` 没有下载通道）。',
  'processing-orders|可排序列': 'B 单走游标分页，`ProcessingOrderListQuerySchema` 没有 sort（D95 只在 A / E 试点）。',
  'sales-orders|表头文案': '少「毛利率」：`SalesOrder` 契约没有毛利字段，毛利只在 C 单收口（D5 / D29），已登记 anchors waiver。',
  'sales-orders|表头对齐': '同上，少一列导致逐列错位，不是对齐规则不同。',
  'internal-trades|可排序列': '`InternalTradeOrderListQuerySchema` 只有 cursor / limit，没有 sort。',
  'settlements|可排序列': '`SettlementOrderListQuerySchema` 只有 cursor / limit，没有 sort。',
  'settlements|页头按钮': '多了「提成比例配置」：比例配置只有这一个入口（`/commission-rates` 只在 C 页开），待负责人裁定是否挪进外壳。',
  'reversals|表头文案': '冲正页是「同页分栏」而不是稿子的「三栏并排」，栏内仍是表格（稿子那三栏只有 id / 状态 / 说明，没有金额与动作）。待裁定。',
  'reversals|表头对齐': '同上。',
  'reversals|四态行': '同上（稿子三栏是卡片行，没有四态行）。',
  'reversals|副标题': '稿子写「同页三栏呈现」，本页是同页分栏（tab）—— 只把「三栏」改成「分栏」，其余照抄。随三栏 / 分栏一起裁定。',
  'reversals|页脚分页': '稿子三栏是卡片行、没有页脚分页条；本页栏内是表格 + 游标分页。随结构一起裁定。',
  'reversals|密度·thFont': '稿子这一页没有表格（三栏卡片行），这三项密度无可比对象。',
  'reversals|密度·thHeight': '同上。',
  'reversals|密度·overflow': '同上。',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const asJson = process.argv.includes('--json');
const picked = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const targets = picked.length ? PAGES.filter((p) => picked.includes(p.key)) : PAGES;

/* ---------------- CDP 底座 ---------------- */
const tab = await (
  await fetch(`${CDP}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })
).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.method === 'Page.javascriptDialogOpening') {
    send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    return;
  }
  if (msg.id && pending.has(msg.id)) {
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
    else entry.resolve(msg.result);
  }
};
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression: `(() => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? '页面脚本异常');
  }
  return result.result.value;
}
const goto = async (url, ms = 1700) => {
  await send('Page.navigate', { url });
  await sleep(ms);
};

/* ---------------- 页面内测量（只读） ---------------- */
const MEASURE = (root) => `
  const R = document.querySelector('${root}');
  if (!R) return { missingRoot: true };
  const txt = (el) => (el ? el.textContent.replace(/\\s+/g, ' ').trim() : null);
  const all = (sel) => [...R.querySelectorAll(sel)];
  const px = (el, prop = 'fontSize') => (el ? getComputedStyle(el)[prop] : null);
  const h = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);

  const h1 = R.querySelector('h1');
  const sub = R.querySelector('.ph p');
  const acts = all('.acts > button, .acts > .btn');
  const tools = R.querySelector('.tools');
  const chips = all('.chips .chip');
  const segs = all('.tools .seg button');
  const ths = all('table thead th');
  const rows = all('tbody tr.r-row');
  const firstRow = rows[0];
  const tf = R.querySelector('.tf');
  const tw = R.querySelector('.tw');
  const table = R.querySelector('table');

  return {
    title: txt(h1),
    sub: txt(sub),
    acts: acts.map((b) => ({ label: txt(b), disabled: b.disabled === true })),
    searchPlaceholder: txt(tools && tools.querySelector('.field input')),
    chips: chips.map((c) => txt(c).replace(/\\d+/g, '').trim()),
    segs: segs.map((s) => txt(s)),
    note: txt(R.querySelector('.tools .note')),
    th: ths.map((t) => ({
      label: txt(t),
      align: getComputedStyle(t).textAlign,
      sortable: t.classList.contains('so'),
    })),
    rowCount: rows.length,
    rowClickable: firstRow ? firstRow.classList.contains('click') : null,
    inlineButtons: firstRow ? firstRow.querySelectorAll('button').length : null,
    footer: tf ? txt(tf.querySelector('span')) : null,
    pager: !!(tf && tf.querySelector('.pager, .batchpager')),
    stateRows: ['loading', 'error', 'empty'].filter((s) => R.querySelector('.st-tr.st-' + s)),
    metrics: {
      h1Font: px(h1),
      subFont: px(sub),
      thFont: px(ths[0]),
      thHeight: h(ths[0]),
      rowHeight: h(firstRow),
      monoFont: px(firstRow && firstRow.querySelector('td.mono')),
      chipHeight: h(chips[0]),
      overflow: tw && table ? table.scrollWidth - tw.clientWidth : null,
    },
  };
`;

/* ---------------- 登录 ---------------- */
await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
});
await send('Network.enable');
await send('Network.clearBrowserCookies');
await goto(`${APP}/login`, 1500);
await evaluate(`
  const setValue = (el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const inputs = [...document.querySelectorAll('input')];
  setValue(inputs[0], '10000000001');
  setValue(inputs[1], '000000');
  document.querySelector('form').requestSubmit();
  return 1;
`);
await sleep(2600);

/* ---------------- 逐页对照 ---------------- */
const results = [];
for (const page of targets) {
  await goto(`${PROTO}#${page.key}`, 2200);
  const proto = await evaluate(MEASURE('#page'));
  await goto(`${APP}${page.route}`, 2000);
  const impl = await evaluate(MEASURE('section.page-body'));
  results.push({ ...page, proto, impl });
}

/* ---------------- 归一化 + 分类 ---------------- */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** 页头按钮：稿子的加号是 svg，本仓是文本 `+`，比较时抹平。 */
const ify = (v) => (typeof v === 'string' ? v.replace(/^\+\s*/, '') : v);
const normActList = (list) =>
  list.map((item) => (typeof item === 'object' ? { ...item, label: ify(item.label) } : ify(item)));

const DENSITY = ['h1Font', 'subFont', 'thFont', 'thHeight', 'rowHeight', 'monoFont', 'chipHeight', 'overflow'];
const rowsOut = [];
/** 统计片条目由数据决定（稿子本身也是「有该状态才画一格」），只记录不判错。 */
const DATA_DEPENDENT = new Set(['统计片文案', '行内按钮数', '行数']);

for (const r of results) {
  const { label, key, proto: p, impl: i } = r;
  const push = (field, pv, iv) => {
    let verdict = '一致';
    let why = '';
    if (!same(pv, iv)) {
      const known = KNOWN_DIFFS[`${key}|${field}`];
      if (DATA_DEPENDENT.has(field)) verdict = '数据依赖';
      else if (known) {
        verdict = '已登记';
        why = known;
      } else verdict = '**真不一致**';
    }
    rowsOut.push({ page: label, field, proto: pv, impl: iv, verdict, why });
  };

  if (i.missingRoot) {
    rowsOut.push({
      page: label,
      field: '容器 `.ph`',
      proto: '有',
      impl: '无',
      verdict: '**真不一致**',
      why: '找不到列表页骨架容器（`.ph` / `.tools` / `.tf` 不在同一容器里）',
    });
    continue;
  }

  push('标题', p.title, i.title);
  push('副标题', p.sub, i.sub);
  push('页头按钮', normActList(p.acts), normActList(i.acts));
  push('搜索占位符', p.searchPlaceholder, i.searchPlaceholder);
  push('统计片文案', p.chips, i.chips);
  push('分段（看谁的）', p.segs, i.segs);
  push('表头文案', p.th.map((t) => t.label), i.th.map((t) => t.label));
  push('表头对齐', p.th.map((t) => t.align), i.th.map((t) => t.align));
  push(
    '可排序列',
    p.th.filter((t) => t.sortable).map((t) => t.label),
    i.th.filter((t) => t.sortable).map((t) => t.label),
  );
  push('行可点', p.rowClickable, i.rowClickable);
  push('行内按钮数', p.inlineButtons, i.inlineButtons);
  push('四态行', p.stateRows, i.stateRows);
  push('页脚分页', p.pager, i.pager);
  push('行数', p.rowCount, i.rowCount);
  for (const k of DENSITY) push(`密度·${k}`, p.metrics[k], i.metrics[k]);
}

const count = (v) => rowsOut.filter((r) => r.verdict === v).length;
const summary = {
  pages: results.length,
  cells: rowsOut.length,
  ok: count('一致'),
  dataDependent: count('数据依赖'),
  known: count('已登记'),
  mismatched: count('**真不一致**'),
};

if (asJson) {
  console.log(JSON.stringify({ summary, rows: rowsOut }, null, 2));
} else {
  const md = [
    '| 页 | 检查项 | 稿子 | 实现 | 判 |',
    '| --- | --- | --- | --- | --- |',
    ...rowsOut.map(
      (r) =>
        `| ${r.page} | ${r.field} | ${JSON.stringify(r.proto)} | ${JSON.stringify(r.impl)} | ${
          r.verdict === '一致' ? '✓' : r.verdict === '已登记' ? '已登记' : r.verdict === '数据依赖' ? '数据依赖' : '✗'
        } |`,
    ),
  ];
  const known = rowsOut.filter((r) => r.verdict === '已登记');
  const bad = rowsOut.filter((r) => r.verdict === '**真不一致**');
  console.log(md.join('\n'));
  if (known.length) {
    console.log('\n已登记差异：');
    for (const r of known) console.log(`- ${r.page} · ${r.field} —— ${r.why}`);
  }
  if (bad.length) {
    console.log('\n真不一致：');
    for (const r of bad) console.log(`- ${r.page} · ${r.field}：稿子 ${JSON.stringify(r.proto)} / 实现 ${JSON.stringify(r.impl)}`);
  }
  console.log(
    `\n合计 ${summary.cells} 项：一致 ${summary.ok} · 数据依赖 ${summary.dataDependent} · 已登记 ${summary.known} · 真不一致 ${summary.mismatched}`,
  );
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(`${OUT_DIR}/audit-pages.json`, JSON.stringify({ summary, rows: rowsOut }, null, 2));
}

ws.close();
process.exit(summary.mismatched > 0 ? 1 : 0);

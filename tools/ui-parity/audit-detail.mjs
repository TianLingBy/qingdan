/**
 * 详情面板的逐块对照（#431 重做第一批，「逐块对照稿子」的另一半）。
 *
 * 用法（先起 API :3000 + Vite :5173 + 无头 Chrome :9222，并种齐四态数据）：
 *   node tools/ui-parity/audit-detail.mjs            # 五页
 *   node tools/ui-parity/audit-detail.mjs --json
 *
 * 稿子侧：`design/v3.0/index.html` 里点一行打开 `#drawer`（右侧抽屉）。
 * 实现侧：真实应用里点一行，读 `section.card.detail`（列表下方的内联面板）。
 *
 * 量的是「有哪些块、块里有几条」，不是像素：详情这一层两边形态本来就不同
 * （抽屉 vs 内联卡片，见 `docs/ui/v3.0-redo/decisions.md` D7），
 * 所以这里输出的是**结构清单与缺口**，不做 pass / fail。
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
];
const asJson = process.argv.includes('--json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const r = await send('Runtime.evaluate', {
    expression: `(() => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? '页面脚本异常');
  return r.result.value;
}
const goto = async (url, ms = 1900) => {
  await send('Page.navigate', { url });
  await sleep(ms);
};

const PROBE = (root, kind) => `
  const R = document.querySelector('${root}');
  if (!R) return { missing: true };
  const txt = (el) => (el ? el.textContent.replace(/\\s+/g, ' ').trim() : null);
  const list = (sel) => [...R.querySelectorAll(sel)].map((el) => txt(el)).filter(Boolean);
  const count = (sel) => R.querySelectorAll(sel).length;
  /* 两边类名不同：稿子是抽屉（.dw-h / .act-g / .sub-acts / .tl），本仓是内联卡（.detail-head / .detail-acts） */
  const acts = '${kind}' === 'proto' ? '.act-g .act b' : '.detail-acts button';
  const reasons = '${kind}' === 'proto' ? '.act small' : '.detail-acts .detail-why';
  return {
    headerNo: txt(R.querySelector('h2')),
    meta: '${kind}' === 'proto' ? null : txt(R.querySelector('.detail-meta')),
    track: list('.track .stp'),
    infoLabels: list('.dl dt'),
    lineCols: list('.ln thead th'),
    lineRows: count('.ln tbody tr'),
    hasLineFoot: !!R.querySelector('.ln tfoot'),
    timeline: list('.tl li'),
    primaryActs: list(acts),
    /* 动作旁的原因 / 权限小字：稿子写在小字里，本仓写在 .detail-why 里 */
    actReasons: list(reasons),
    subActs: list('.sub-acts button'),
    panelClass: R.className,
  };
`;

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

const results = [];
for (const page of PAGES) {
  /* ---- 稿子：点第一行开抽屉 ---- */
  await goto(`${PROTO}#${page.key}`, 2200);
  const protoOpened = await evaluate(`
    const row = document.querySelector('#page tbody tr.r-row');
    if (!row) return false;
    row.click();
    return true;
  `);
  await sleep(700);
  const proto = protoOpened ? await evaluate(PROBE('#drawer', 'proto')) : { missing: true };

  /* ---- 实现：点第一行开内联详情 ---- */
  await goto(`${APP}${page.route}`, 2100);
  const implOpened = await evaluate(`
    const row = document.querySelector('tbody tr.r-row.click');
    if (!row) return false;
    row.click();
    return true;
  `);
  await sleep(1800);
  const impl = implOpened
    ? await evaluate(`
        const panel = [...document.querySelectorAll('section.card.detail, .card.detail')][0];
        if (!panel) return { missing: true };
        const txt = (el) => (el ? el.textContent.replace(/\\s+/g, ' ').trim() : null);
        const list = (sel) => [...panel.querySelectorAll(sel)].map((el) => txt(el)).filter(Boolean);
        const count = (sel) => panel.querySelectorAll(sel).length;
        return {
          headerNo: txt(panel.querySelector('header h2')),
          meta: txt(panel.querySelector('.detail-meta')),
          track: list('.track .stp'),
          infoLabels: list('.dl dt'),
          lineCols: list('.ln thead th'),
          lineRows: count('.ln tbody tr'),
          hasLineFoot: !!panel.querySelector('.ln tfoot'),
          timeline: list('.tl li'),
          /*
            动作两侧的拆法不同，量的时候得分开看：
            稿子是「主动作一排（.act-g）+ 次级一排（.sub-acts）」；
            本仓是「页头工具区（.detail-tools，页面级动作）+ 底部动作行（.detail-acts）」，
            末端那个危险 / 收尾动作带 .act-end 推到右边。
            所以实现侧：页头非 ghost 按钮（关闭是 ghost，固定存在，不算动作）
            加上底部非 .act-end 按钮算主动作，.act-end 算次级。
          */
          primaryActs: [
            ...list('.detail-tools button:not(.btn-ghost)'),
            ...list('.detail-acts button:not(.act-end)'),
          ],
          actReasons: list('.detail-acts .detail-why'),
          subActs: list('.detail-acts button.act-end'),
          panelClass: panel.className,
        };
      `)
    : { missing: true };

  results.push({ ...page, proto, impl });
  console.log(`· ${page.label} 量完`);
}

/* ---------------- 输出 ---------------- */

/**
 * 已登记的差异：稿子有、实现故意不做 / 暂时做不了。
 *
 * 不登记就等于「漏项」，登记了才算「说清楚了」。理由写在 `docs/ui/v3.0-redo/` 下对应页的
 * 文档里，这里只留一句摘要，免得下次跑出来又当成新发现。
 */
const KNOWN = [
  {
    page: '结算单 C',
    block: '行明细列',
    note: '有意不同：C 单是计算与结算凭证，商品明细以来源 E / N 单为准（详情 note 已写明）',
  },
  {
    page: '结算单 C',
    block: '行明细合计行',
    note: '有意不同：同上，C 单不重复列明细，自然也没有明细合计行',
  },
  {
    page: '采购单 A',
    block: '动作旁的原因小字',
    note: '数据依赖：点开的是「进行中」单，没有点不动的动作就没有原因小字；B/E/N 点到的首行是终态单才有',
  },
];
/** 五页通用的后端缺口：流转记录要按单据过滤审计日志。 */
const TIMELINE_GAP =
  '待后端：`GET /api/v1/audit-logs` 只有 cursor/limit，没有 objectType/objectId 过滤，取不到这张单的流转';

const shape = (v) => (Array.isArray(v) ? `[${v.length}] ${v.join(' / ')}` : String(v));
const rows = [];
for (const r of results) {
  const blocks = [
    ['单据信息（dt 标签）', r.proto.infoLabels, r.impl.infoLabels],
    ['行明细列', r.proto.lineCols, r.impl.lineCols],
    ['行明细合计行', r.proto.hasLineFoot, r.impl.hasLineFoot],
    ['状态轨道', r.proto.track, r.impl.track],
    ['流转记录', r.proto.timeline, r.impl.timeline],
    ['主动作', r.proto.primaryActs, r.impl.primaryActs],
    ['动作旁的原因小字', r.proto.actReasons, r.impl.actReasons],
    ['次级动作', r.proto.subActs, r.impl.subActs],
  ];
  for (const [block, pv, iv] of blocks) {
    const implHas = Array.isArray(iv) ? iv.length > 0 : Boolean(iv);
    const protoHas = Array.isArray(pv) ? pv.length > 0 : Boolean(pv);
    const known = KNOWN.find((k) => k.page === r.label && k.block === block);
    /* 四态：有 / 已登记（有意不同或等后端）/ 缺（未登记，要修）/ 不适用（两边都没有） */
    const status = implHas
      ? '有'
      : !protoHas
        ? '不适用'
        : known
          ? '已登记'
          : block === '流转记录'
            ? '等后端'
            : '缺';
    rows.push({ page: r.label, block, proto: shape(pv), impl: shape(iv), status, note: known?.note ?? (status === '等后端' ? TIMELINE_GAP : '') });
  }
}

if (asJson) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log('| 页 | 块 | 稿子（抽屉） | 实现（内联面板） | 实现有吗 |');
  console.log('| --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const cell = r.status === '缺' ? '**缺**' : r.status === '已登记' || r.status === '等后端' ? `${r.status} · ${r.note}` : r.status;
    console.log(`| ${r.page} | ${r.block} | ${r.proto} | ${r.impl} | ${cell} |`);
  }
  const missing = [...new Set(rows.filter((r) => r.status === '缺').map((r) => r.block))];
  const registered = [...new Set(rows.filter((r) => r.status === '已登记').map((r) => r.block))];
  const waiting = [...new Set(rows.filter((r) => r.status === '等后端').map((r) => r.block))];
  console.log(`\n未登记的不一致：${missing.length ? missing.join('、') : '无'}`);
  console.log(`已登记的有意差异：${registered.length ? registered.join('、') : '无'}`);
  console.log(`等后端的块：${waiting.length ? waiting.join('、') : '无'}`);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(`${OUT_DIR}/audit-detail.json`, JSON.stringify(results, null, 2));
}

ws.close();
process.exit(0);

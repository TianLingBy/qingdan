#!/usr/bin/env node
/**
 * 后端功能表生成器：把接口真源渲染成人能读的「域 × 端点 × 权限 × If-Match × 前端命中」矩阵。
 *
 * 功能
 *   读 `packages/contracts/openapi.json`（`pnpm openapi` 的产物，与 `docs/api/openapi.yaml` 同源、
 *   由 CI 的 `spec-drift` 保证不漂移），逐域输出 Markdown 表格到 `docs/api/feature-matrix.md`，
 *   并另开两节：① 后端已就绪但前端源码没命中的端点 ② 后端确实没有的能力（前端不许画）。
 *
 * 原理
 *   1. 权限列直接用规范里的 `x-scope`，它就是后端 `requireScope` 的动作，不另做映射——
 *      两处各写一份必然漂移（本项目已因「前端按角色猜权限」栽过）。
 *   2. `x-requires-if-match` 为真 = 写端点要乐观锁，前端不带 `If-Match` 会被 428 `PRECONDITION_REQUIRED` 拒。
 *   3. 域枚举只认实际 spec 的 tags（`spec.tags` 定顺序/中文名，操作上的 `tags` 补齐未知域），
 *      `DOMAIN_CN` 只做缺标签时的兜底，绝不当过滤器——否则新增域会被静默丢掉。
 *   4. 「前端源码命中」的判据是在 `apps/web/src/**` 里搜路径模板（`{id}` 允许被 `${...}` 或任意段替换）。
 *      这是**粗判**：命中只代表源码里出现过这个 URL，不代表页面挂了组件，不能据此直接派修。
 *
 * 用法
 *   pnpm openapi                    # 先重生成 openapi.json（spec 改了必跑）
 *   node tools/gen-feature-matrix.mjs            # 默认写 docs/api/feature-matrix.md
 *   node tools/gen-feature-matrix.mjs --check    # 只校验，不写：主表与 spec 逐项对齐且文件幂等
 *   node tools/gen-feature-matrix.mjs --dir <repo> --out <file>
 *
 * 退出码：0 成功；1 --check 校验失败；2 用法错误或缺 openapi.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const ROOT = path.resolve(arg('dir', path.join(here, '..')));
const SPEC = path.join(ROOT, 'packages/contracts/openapi.json');
const OUT = path.resolve(arg('out', path.join(ROOT, 'docs/api/feature-matrix.md')));
const CHECK = argv.includes('--check');

if (!fs.existsSync(SPEC)) {
  console.error(`缺 ${SPEC}：先跑 pnpm openapi`);
  process.exit(2);
}
const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8'));

// 只做缺标签时的兜底，不参与筛选；新域不需要改这里。
const DOMAIN_CN = {
  api_integration: 'API 对接', employee: '员工与登录', permission: '权限与岗位', company: '公司',
  audit: '操作日志', product: '商品', customer: '客户', supplier: '供应商', processor: '加工厂',
  inventory_qty: '库存批次', inventory_flow: '库存流水', stocktake: '盘点', sales: '销售单 E',
  customer_return: '客户退货 R', purchase: '采购单 A', supplier_return: '供应商退货 S',
  processing: '加工单 B', internal_trade: '内部交易 N', settlement: '结算单 C', commission: '提成',
  payment: '支付', billing: '订阅计费', workbench: '工作台', profit_report: '利润报表'
};

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
}
const webFiles = [];
walk(path.join(ROOT, 'apps/web/src'), webFiles);
const webText = webFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

const rows = [];
for (const [p, item] of Object.entries(spec.paths)) {
  for (const [m, op] of Object.entries(item)) {
    if (!['get', 'post', 'put', 'patch', 'delete'].includes(m)) continue;
    const core = p.replace(/^\/api\/v1/, '');
    const re = new RegExp(
      core.replace(/\{[^}]+\}/g, '(?:\\$\\{[^}]*\\}|\\[[^\\]]*\\]|[A-Za-z0-9_.:\\-]+)').replace(/\//g, '\\/')
    );
    rows.push({
      method: m.toUpperCase(),
      core,
      tag: (op.tags || ['untagged'])[0],
      scope: op['x-scope'] || '—',
      ifMatch: !!op['x-requires-if-match'],
      summary: (op.summary || '').replace(/\s+/g, ' ').replace(/\|/g, '／'),
      used: re.test(webText) || webText.includes(core)
    });
  }
}

// 主表与 spec 的操作一一对应；拒绝同一方法和路径重复出现。
const keys = new Set();
for (const r of rows) {
  const key = `${r.method} ${r.core}`;
  if (keys.has(key)) throw new Error(`spec 内重复端点：${key}`);
  keys.add(key);
}

// spec.tags 决定顺序与中文名；操作里出现但 spec.tags 没声明的域追加在末尾，绝不丢行。
const tagMeta = new Map((spec.tags || []).filter((t) => t && t.name).map((t) => [t.name, (t.description || '').trim()]));
const labelOf = (t) => tagMeta.get(t) || DOMAIN_CN[t] || t;
const usedTags = new Set(rows.map((r) => r.tag));
const tags = [];
for (const t of spec.tags || []) if (t && usedTags.has(t.name) && !tags.includes(t.name)) tags.push(t.name);
for (const r of rows) if (!tags.includes(r.tag)) tags.push(r.tag);

const uiMissing = rows.filter(
  (r) => !r.used && !['/health', '/payments/', '/openapi.json'].some((x) => r.core.startsWith(x))
);
const notMounted = rows.filter((r) => /suggest$/.test(r.core));
const main = (() => {
  try {
    return fs.readFileSync(path.join(ROOT, '.git/HEAD'), 'utf8').trim();
  } catch {
    return '';
  }
})();

const PAGE_HINT = [
  [/\/contacts$/, '档案页 → 对接人抽屉（推测）'],
  [/contactId\}/, '档案页 → 对接人抽屉（推测）'],
  [/\/summary$/, '档案页 → 汇总卡（推测）'],
  [/stocktakes\/.*\/reject/, '冲正页 → 盘点单驳回（推测）'],
  [/purchase-orders\/export/, '采购单列表 → 导出 CSV（推测）'],
  [/inventory\/batches\/export/, '库存列表 → 导出 CSV（推测）'],
  [/billing\/subscription/, '设置中心 → 订阅套餐（推测）'],
  [/employees\/me\/phone/, '设置中心 → 我的账号 → 换手机号（推测）']
];
const hintOf = (core) => (PAGE_HINT.find(([re]) => re.test(core)) || [null, '未定'])[1];

const md = [];
md.push('# 后端功能表（给前端）');
md.push('');
md.push('> 由 `node tools/gen-feature-matrix.mjs` 从接口真源重生成（`packages/contracts/openapi.json`，');
md.push('> 与 `docs/api/openapi.yaml` 同源，CI `spec-drift` 保证不漂移）。不要手改本文件，改 spec 再重生成。');
md.push('>');
md.push('> 四条约定：');
md.push('> 1. **权限**列就是后端 `requireScope` 的动作，前端按钮的「能不能点」照它判：`allows(scope, 域, 动作)`；');
md.push('>    `read_all` 只影响列表「看谁的」，不改变单个动作能不能做。');
md.push('> 2. **If-Match** 为「是」的写端点必须带乐观锁 `If-Match: "<version>"`（取自上一次 GET 的详情），不带会被 **428** `PRECONDITION_REQUIRED` 拒，版本旧会被 **409** `VERSION_CONFLICT` 拒。');
md.push('> 3. 无 `view_price` 权限时后端把金额字段置 `null`，前端显示「—」，不要当 0。');
md.push('> 4. **「前端源码命中」只是粗判**：在 `apps/web/src/**` 搜到路径（含模板拼接）就算命中，不代表页面真挂了组件，更不代表可验收。**不能据此直接派修**，派活前必须人工打开对应页面确认。');
md.push('>');
md.push('> **平台开发者端点**（`developer_*` 域）是轻单平台运营/开发者专用通道，scope 不属于员工权限体系，**不代表任何员工可调用**；员工端界面一律不展示。');
md.push('');
md.push('## 总览');
md.push('');
md.push(`- 端点合计 **${rows.length}** 个，分布在 **${tags.length}** 个域。`);
md.push(`- 前端源码命中 **${rows.filter((r) => r.used).length}** 个（粗判，不代表已接线）；`);
md.push(`  **${rows.filter((r) => !r.used).length}** 个源码未命中，其中 **${uiMissing.length}** 个列于文末（排除健康检查、支付和规范文档；不是派修清单）。`);
md.push('');
for (const t of tags) {
  const list = rows.filter((r) => r.tag === t);
  md.push(`## ${labelOf(t)}（\`${t}\`，${list.length} 个端点）`);
  md.push('');
  if (t.startsWith('developer_')) {
    md.push('> 平台开发者专用：scope 不属于员工权限体系，**不代表任何员工可调用**，员工端界面不展示。');
    md.push('');
  }
  md.push('| 方法 | 路径 | 权限 | If-Match | 前端源码命中（粗判） | 说明 |');
  md.push('| --- | --- | --- | --- | --- | --- |');
  for (const r of list) {
    md.push(
      `| ${r.method} | \`${r.core}\` | ${r.scope === '—' ? '—' : '`' + r.scope + '`'} | ${r.ifMatch ? '是' : '—'} | ${r.used ? '✓' : '**未命中**'} | ${r.summary.slice(0, 90)} |`
    );
  }
  md.push('');
}
md.push('## 前端源码未命中的端点（粗判，不是派修清单）');
md.push('');
md.push('> 本节只表示在 `apps/web/src/**` 里没搜到该 URL，**不代表页面缺失，也不能据此直接派修**。');
md.push('> #425 本期明确不接的端点不在本次范围（见 `docs/ui/frontend-change-rules.md`），不要按本表接线。');
md.push('');
md.push('| 方法 | 路径 | 权限 | 可能落点（推测，仅供核对，不代表本期接线） |');
md.push('| --- | --- | --- | --- |');
for (const r of uiMissing) {
  md.push(`| ${r.method} | \`${r.core}\` | ${r.scope === '—' ? '—' : '`' + r.scope + '`'} | ${hintOf(r.core)} |`);
}
md.push('');
md.push('## 联想端点：封装已写、页面未挂（现状记录，本期不派修）');
md.push('');
md.push('联想端点前端已有客户端封装与组件，但页面未挂；**仅作现状记录，不在本期接线范围，不要据此派修**。');
md.push('');
md.push('- 客户端：`apps/web/src/components/masterdata-suggest-api.ts`（`masterdataSuggestApi.suggest(kind, { companyId, name })`）');
md.push('- 组件：`apps/web/src/components/SuggestHint.tsx`（`<SuggestHint kind="customer" name={name} companyId={companyId} onPick={...} />`）');
md.push('- 落点需负责人另行确认是否在本期范围，本表不指定页面。');
md.push('');
md.push('| 方法 | 路径 | 权限 |');
md.push('| --- | --- | --- |');
for (const r of notMounted) md.push(`| ${r.method} | \`${r.core}\` | \`${r.scope}\` |`);
md.push('');
md.push('## 后端确实没有的能力（前端不许画）');
md.push('');
md.push('| 想画的东西 | 后端现状 |');
md.push('| --- | --- |');
md.push('| 销售单「审批」按钮 | 销售单没有审批端点，只有 `ship`（出库）与 `cancel`（取消）；审批只存在于采购 `complete`、加工 `complete`、退货 `complete`、盘点 `approve` |');
md.push('| 单据「删除」 | 一律软停用／取消，没有物理删除端点 |');
md.push('| 批量操作（批量发货／批量取消） | 没有批量端点，只能逐单 |');
md.push('| 附件／图片上传 | 没有上传端点 |');
md.push('| 打印 PDF | 打印是服务端渲染的 HTML 文本（`/print`），没有 PDF 端点 |');
md.push('| 销售／客户统计图表 | 只有 `profit_report` 两个端点与 `commission` 三个，其余图表没有数据源 |');
md.push('');

const text = md.join('\n') + '\n';

if (CHECK) {
  const problems = [];
  if (!fs.existsSync(OUT)) {
    problems.push(`缺生成物 ${OUT}`);
  } else {
    const actual = fs.readFileSync(OUT, 'utf8');
    // 主表 = 6 列且带「前端源码命中」表头的行；其余小节是 3/4 列，不会误收。
    const tableRows = [...actual.matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \| (?:—|`([^`]+)`) \| (是|—) \| (?:✓|\*\*未命中\*\*) \|/gm)]
      .map((m) => ({ method: m[1], core: m[2], scope: m[3] || '—', ifMatch: m[4] === '是' }));
    const expected = new Map(rows.map((r) => [`${r.method} ${r.core}`, r]));
    const seen = new Set();
    for (const row of tableRows) {
      const key = `${row.method} ${row.core}`;
      if (seen.has(key)) problems.push(`主表重复：${key}`);
      seen.add(key);
      const want = expected.get(key);
      if (!want) problems.push(`主表多出 spec 没有的端点：${key}`);
      else if (want.scope !== row.scope) problems.push(`scope 不一致：${key} 表=${row.scope} spec=${want.scope}`);
      else if (want.ifMatch !== row.ifMatch) problems.push(`If-Match 不一致：${key} 表=${row.ifMatch} spec=${want.ifMatch}`);
    }
    for (const key of expected.keys()) if (!seen.has(key)) problems.push(`主表缺失：${key}`);
    if (tableRows.length !== rows.length) problems.push(`主表 ${tableRows.length} 行，spec ${rows.length} 项`);
    if (actual !== text) problems.push('生成物与当前 spec/生成器不一致（请重生成，勿手改）');
  }
  if (problems.length) {
    for (const p of problems) console.error('FAIL ' + p);
    process.exit(1);
  }
  console.log(`OK rows=${rows.length} tags=${tags.length} 主表逐项对齐且幂等`);
  process.exit(0);
}

fs.writeFileSync(OUT, text, 'utf8');
console.log(`written ${OUT}  rows=${rows.length}  tags=${tags.length}  missing=${uiMissing.length}  ${main ? 'HEAD=' + main : ''}`);

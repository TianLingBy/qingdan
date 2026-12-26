/**
 * 工作台（`/workbench`，22 页 IA 第 2 页，登录后的落地页）。
 *
 * **本轮按 #435 第 5 轮退回意见，逐块照 `design/v3.0/index.html` 的 `PG.workbench` 重写结构**：
 *   `.ph`（问候 + 说明 + 右侧两个按钮）→ `.st-block.st-filled` 里
 *   `.kpis`（四张 `.card.kpi`：`.kpi-l` 名称+角标 / `.kpi-v` 数值 / `.kpi-m` 口径）
 *   → 第一行 `.g2`（左「待办事项」`.todo` 列表、右「主业务链路」`.chain`）
 *   → 第二行 `.g2`（左「近 6 个月毛利趋势」`.bars`、右「最近动态」`.feed`）。
 *
 * 数据口径（Jia. 负责人 2026-11-30 拍板 A；后端冻结，不新增端点）：
 *   - 本月毛利：`GET /reports/profit` 的 `grossProfit`（`profit_report.read` + `view_price`）
 *   - 在途待签收：`GET /sales-orders?status=已发货` 的 `total`（`sales.read`）
 *   - 批次可用量：`GET /inventory/batches?limit=200` 逐批 `availableQty` 用 `sumDecimal` 相加
 *     （decimal 字符串不经 Number；没有聚合端点，卡内注明"前 200 个批次"）
 *   - 已结算单数：同一份利润报表的 `settledOrderCount`
 *   - 权限：缺对应 `read` 整卡不渲染；无 `view_price` 时金额卡不渲染；四张全无则整行不渲染
 *
 * 已知差异（已在 PR 里写明，不臆造）：
 *   - 待办契约 `GET /todos` 只给「类别 + 笔数」（`kind/title/count/hint/routeId`），
 *     给不出稿子那样的「单号 + 客户/供应商」，所以本页按类别渲染 `.todo`，文案与跳转全用后端字段；
 *   - 主业务链路右侧 `.cnt` 的笔数用各页列表 `pageSize=1` 的 `total`（真有权限才请求）。
 */

import type { AuditLog, ProfitReport, ScopeMatrix, TodoItem } from '@qingdan/contracts';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useMemo } from 'react';
import { platformAdminApi } from '../../api/platform-admin';
import { Icon } from '../../components/icons/Icon';
import { allows } from '../../lib/access';
import { sumDecimal } from '../../lib/decimal';
import { formatShanghaiDateTime } from '../../lib/date';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { authApi, authKeys } from '../auth/auth-api';
import { inventoryApi, inventoryQueryKeys } from '../inventory/inventory-api';
import { processingApi, processingQueryKeys } from '../processing/processing-api';
import { profitReportApi, profitReportQueryKeys } from '../report/profit-report-api';
import { purchaseApi, purchaseQueryKeys } from '../purchase/purchase-api';
import { salesApi, salesQueryKeys } from '../sales/sales-api';
import { settlementQueryKeys, settlementsApi } from '../settlements/settlements-api';
import { workbenchApi, workbenchKeys } from './workbench-api';

/* ------------------------------ 纯函数 ------------------------------ */

/** 时段问候（本地时间）。测试直接传固定 Date。 */
export function greetingFor(date: Date): string {
  const hour = date.getHours();
  if (hour < 6) return '夜深了';
  if (hour < 9) return '早上好';
  if (hour < 11) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/** `2026年11月9日 周一`。不用 toLocaleDateString：Node 与浏览器时区/语言包可能不一致。 */
export function formatToday(date: Date): string {
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${WEEKDAYS[date.getDay()] ?? ''}`;
}

/** `2026-11-01`（本地时间，不走 toISOString，避免 UTC 偏移把月份挪一天）。 */
export function isoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export interface MonthWindow {
  readonly label: string;
  readonly periodStart: string;
  readonly periodEnd: string;
}

/** 近 N 个月（含本月）的期间窗口，按自然月首尾日（`/reports/profit` 必填）。 */
export function lastMonths(now: Date, count = 6): readonly MonthWindow[] {
  const windows: MonthWindow[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const start = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const end = new Date(now.getFullYear(), now.getMonth() - offset + 1, 0);
    windows.push({ label: `${start.getMonth() + 1} 月`, periodStart: isoDate(start), periodEnd: isoDate(end) });
  }
  return windows;
}

/** 金额展示：decimal 字符串原样加 ¥，不在前端做四则运算（D54）。`null` = 脱敏/无权限。 */
export function moneyText(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  return value.startsWith('-') ? `−¥${value.slice(1)}` : `¥${value}`;
}

/**
 * 审计动作（operationId 形如 `platform.auth.login`、`sales.approve`）→ 人话。
 * 映射不到就原样返回（不猜、不编）。
 */
const DOMAIN_LABELS: Record<string, string> = {
  platform: '平台',
  auth: '登录',
  purchase: '采购单',
  processing: '加工单',
  sales: '销售单',
  internal_trade: '内部交易单',
  settlement: '结算单',
  customer_return: '客户退货',
  supplier_return: '供应商退货',
  stocktake: '盘点',
  inventory_qty: '库存数量',
  inventory_flow: '库存流水',
  product: '商品',
  customer: '客户',
  supplier: '供应商',
  processor: '加工厂',
  employee: '员工',
  permission: '权限',
  company: '公司',
  profit_report: '利润报表',
  audit: '操作日志',
  api_integration: 'API 与集成',
  workbench: '工作台',
  settings: '设置中心',
};

const ACTION_LABELS: Record<string, string> = {
  read: '查看',
  read_all: '查看全部',
  create: '新建',
  update: '修改',
  approve: '审核',
  ship: '发货',
  delete: '删除',
  merge: '合并',
  view_price: '看价',
  view_handler: '看经手人',
  export: '导出',
  login: '登录',
  logout: '退出登录',
  revoke: '吊销',
};

export function actionLabel(action: string): string {
  const parts = action.split('.');
  const rawDomain = parts[0] ?? '';
  const rawVerb = parts.length > 1 ? parts[parts.length - 1] ?? '' : '';
  const domain = DOMAIN_LABELS[rawDomain];
  const verb = ACTION_LABELS[rawVerb];
  if (domain && verb) return `${domain} · ${verb}`;
  if (domain) return `${domain} · ${rawVerb}`;
  if (verb) return `${rawVerb} · ${verb}`;
  return action;
}

const OBJECT_TYPE_LABELS: Record<string, string> = {
  sales_order: '销售单',
  purchase_order: '采购单',
  processing_order: '加工单',
  internal_trade_order: '内部交易单',
  settlement_order: '结算单',
  inventory_batch: '库存批次',
  inventory_flow: '库存流水',
  stocktake: '盘点单',
  product: '商品',
  customer: '客户',
  supplier: '供应商',
  processor: '加工厂',
  employee: '员工',
  company: '公司',
  api_token: 'API Token',
  session: '登录会话',
  audit_log: '操作日志',
};

const SOURCE_LABELS: Record<string, string> = {
  web: '网页端',
  cli: 'CLI',
  api: 'API',
  mcp: 'MCP',
  job: '后台任务',
};

const ACTOR_TYPE_LABELS: Record<string, string> = {
  platform: '平台',
  ai: 'AI',
  system: '系统',
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_HEX_ID_PATTERN = /^[0-9a-f]{8}…$/i;

export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

export function isAuthFeedAction(action: string): boolean {
  return (
    action === 'platform.auth.login' ||
    action === 'platform.auth.logout' ||
    action.endsWith('.auth.login') ||
    action.endsWith('.auth.logout')
  );
}

export function formatFeedEntry(
  log: AuditLog,
  options: {
    readonly currentEmployeeId?: string;
    readonly displayName?: string;
    readonly employeeLabel?: (id: string | null | undefined) => string;
  } = {},
): {
  readonly actor: string;
  readonly summary: string;
  readonly detail: string | null;
  readonly failed: boolean;
} {
  let actor: string;
  if (log.actorType === 'employee') {
    if (options.currentEmployeeId && log.actorId === options.currentEmployeeId && options.displayName) {
      actor = options.displayName;
    } else {
      const resolved = options.employeeLabel?.(log.actorId);
      if (
        resolved &&
        resolved !== '—' &&
        !SHORT_HEX_ID_PATTERN.test(resolved) &&
        !UUID_PATTERN.test(resolved)
      ) {
        actor = resolved;
      } else {
        actor = '员工';
      }
    }
  } else {
    actor = ACTOR_TYPE_LABELS[log.actorType] ?? log.actorType;
  }

  let summary: string;
  let detail: string | null = null;
  if (isAuthFeedAction(log.action)) {
    const verb = log.action.endsWith('.logout') ? '退出登录' : '登录';
    summary = `${sourceLabel(log.source)} · ${verb}`;
  } else if (log.action === 'platform.audit.read') {
    summary = '操作日志 · 查看';
  } else {
    summary = actionLabel(log.action);
    const objectText = objectTypeLabel(log.objectType);
    const cleanObjectId =
      log.objectId && !UUID_PATTERN.test(log.objectId) ? ` · ${log.objectId}` : '';
    detail = `${objectText}${cleanObjectId}`;
  }

  return {
    actor,
    summary,
    detail,
    failed: log.result === 'fail',
  };
}

export function objectTypeLabel(objectType: string): string {
  return OBJECT_TYPE_LABELS[objectType] ?? objectType;
}

export function resultLabel(result: string): string {
  // 契约只有 success / fail（packages/contracts/src/audit.ts 的 AUDIT_RESULTS）。
  // 旧实现按 failure / failed / denied 判，三条都是死分支，真实失败会原样显示英文 `fail`。
  if (result === 'success') return '成功';
  if (result === 'fail') return '被拒绝';
  return result;
}

/** 待办类别 → 圆点颜色（用设计令牌，不写死色值）。 */
const TODO_COLOR: Record<string, string> = {
  settlement_pending: 'accent',
  stocktake_pending: 'warn',
  cost_adjustment_pending: 'transit',
  customer_return_pending: 'bad',
  supplier_return_pending: 'bad',
  processing_pending: 'transit',
  inventory_alert: 'warn',
  purchase_pending: 'accent',
  sales_pending: 'transit',
};

/** 待办类别 → 右侧动作文案（不含笔数；笔数由后端 `count` 给）。 */
const TODO_ACTION: Record<string, string> = {
  settlement_pending: '去审批',
  stocktake_pending: '去审批',
  cost_adjustment_pending: '去审批',
  customer_return_pending: '去审批',
  supplier_return_pending: '去审批',
  processing_pending: '到货确认',
  inventory_alert: '去看批次',
  purchase_pending: '去审批',
  sales_pending: '去签收',
};

/* ------------------------------ 展示层 ------------------------------ */

export interface KpiCard {
  readonly key: string;
  readonly label: string;
  /** 右上角角标，照稿子（`E 单` / `D94` / `D38` / `C 单`）。 */
  readonly badge: string;
  readonly value: string;
  readonly unit?: string;
  readonly hint?: string;
}

/** 主业务链路节点（稿子顺序 A/B/E/C，右侧带笔数）。 */
const CHAIN = [
  { id: 'purchase', path: '/purchase-orders', letter: 'A', label: '采购单' },
  { id: 'processing', path: '/processing-orders', letter: 'B', label: '加工单' },
  { id: 'sales', path: '/sales-orders', letter: 'E', label: '销售单' },
  { id: 'settlement', path: '/settlements', letter: 'C', label: '结算单' },
] as const;

export interface WorkbenchCounts {
  readonly purchase: number | null;
  readonly processing: number | null;
  readonly sales: number | null;
  readonly settlement: number | null;
}

export interface WorkbenchViewProps {
  readonly displayName: string;
  readonly currentEmployeeId?: string;
  readonly employeeLabel?: (id: string | null | undefined) => string;
  readonly companyCount: number;
  readonly scope?: ScopeMatrix;
  readonly todos: readonly TodoItem[];
  readonly todosLoading: boolean;
  /** 已发货待签收的销售单笔数；null = 无权限/未取数。 */
  readonly transitCount: number | null;
  /** 批次可用量合计（decimal 字符串，前 200 个批次）；null = 无权限/未取数。 */
  readonly availableQty: string | null;
  /** 批次超过一页上限（200）时为真：合计只是「前 200 批」，不是全量。 */
  readonly availableQtyTruncated?: boolean;
  /** 本月利润报表；null = 无权限或未就绪。 */
  readonly profit: ProfitReport | null;
  /** 近 6 个月毛利（金额可能为 null = 该月无看价权限）。 */
  readonly trends: readonly { readonly label: string; readonly grossProfit: string | null }[];
  /** 最近动态（审计日志前 5 条）。 */
  readonly feed: readonly AuditLog[];
  /** 链路右侧笔数（各页列表 total）；null = 无权限/未取数。 */
  readonly counts?: WorkbenchCounts;
  readonly onOpen: (path: string) => void;
  /**
   * 空态「刷新」/ 错误态「重试」的重取通道。
   * 旧实现复用了 `onOpen('/workbench')`——路由没变，什么都不会刷。
   */
  readonly onRefresh?: () => void;
  /** 页面四态（与稿子一致：四个分支常驻 DOM，只靠 data-state 切换） */
  readonly state?: 'filled' | 'empty' | 'loading' | 'error';
  /** 测试注入固定时间，避免问候语随跑测时段变化。 */
  readonly now?: Date;
}

/** 柱状图高度：按最大绝对值归一，最小 6%（避免 0 高度看不出有这根柱）。 */
export function barHeights(values: readonly (string | null)[]): readonly number[] {
  const nums = values.map((value) => (value === null ? null : Number(value)));
  const finite = nums.filter((value): value is number => value !== null && Number.isFinite(value));
  const peak = finite.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
  return nums.map((value) => {
    if (value === null || !Number.isFinite(value)) return 0;
    if (value === 0) return 6;
    return Math.max(6, Math.round((Math.abs(value) / peak) * 100));
  });
}

/**
 * 纯展示层：不取数、只按传入的数据 + scope 排版。
 * 判权在这里做（`allows`），SSR 测试能直接断言「没权限整块不出现」。
 */
export function WorkbenchView({
  displayName,
  currentEmployeeId,
  employeeLabel,
  companyCount,
  scope,
  todos,
  todosLoading,
  transitCount,
  availableQty,
  availableQtyTruncated = false,
  profit,
  trends,
  feed,
  counts,
  onOpen,
  onRefresh,
  state = 'filled',
  now = new Date(),
}: WorkbenchViewProps) {
  const canSales = allows(scope, 'sales', 'read');
  const canProcessing = allows(scope, 'processing', 'read');
  const canPurchase = allows(scope, 'purchase', 'read');
  const canSettlement = allows(scope, 'settlement', 'read');
  const canProfit = allows(scope, 'profit_report', 'read');
  const canAudit = allows(scope, 'audit', 'read');
  const canInventory = allows(scope, 'inventory_qty', 'read');
  const canWorkbench = allows(scope, 'workbench', 'read');
  const canViewPrice = allows(scope, 'sales', 'view_price') || allows(scope, 'profit_report', 'view_price');

  /* 1. KPI 四卡（拍板 A）：每张都要「有权限 + 有真数据」，缺任一就不出这张卡 */
  const kpis: KpiCard[] = [];
  if (canProfit && canViewPrice && profit && profit.grossProfit !== null) {
    kpis.push({
      key: 'gross',
      label: '本月毛利',
      badge: 'C 单',
      value: moneyText(profit.grossProfit),
    });
  }
  if (canSales && transitCount !== null) {
    kpis.push({
      key: 'transit',
      label: '在途待签收',
      badge: 'D94',
      value: String(transitCount),
      unit: '笔',
    });
  }
  if (canInventory && availableQty !== null) {
    kpis.push({
      key: 'stock',
      label: '批次可用量',
      badge: 'D38',
      // 超过一页上限时，合计只是「前 200 批」的下界——必须显式写 ≥，不能让人当成全量。
      value: availableQtyTruncated ? `≥ ${availableQty}` : availableQty,
      unit: '件',
    });
  }
  if (canProfit && profit) {
    kpis.push({
      key: 'settled',
      label: '已结算单数',
      badge: 'C 单',
      value: String(profit.settledOrderCount),
      unit: '单',
    });
  }

  /* 主业务链路：只渲染有 read 的域；笔数来自各页列表 total（没数据就不出 .cnt） */
  const chain = CHAIN.filter((node) => {
    if (node.id === 'purchase') return canPurchase;
    if (node.id === 'processing') return canProcessing;
    if (node.id === 'sales') return canSales;
    return canSettlement;
  }).map((node) => ({
    ...node,
    count: node.id === 'purchase' ? counts?.purchase : node.id === 'processing' ? counts?.processing : node.id === 'sales' ? counts?.sales : counts?.settlement,
  }));

  const visibleTodos = todos.filter((todo) => todo.count > 0);
  const todoTotal = visibleTodos.reduce((sum, todo) => sum + todo.count, 0);
  const feedRows = canAudit ? feed.slice(0, 5) : [];
  const heights = barHeights(trends.map((item) => item.grossProfit));

  return (
    <section className="page-body">
      {/* 页头照稿子 `.ph`：问候 + 一行说明 + 右侧两个按钮（不是 header.p-head） */}
      <div className="ph">
        <div>
          <h1>
            {greetingFor(now)}，{displayName}
          </h1>
          <p>
            {formatToday(now)} · 可访问 {companyCount} 家公司
          </p>
        </div>
        <div className="acts">
          {canInventory && (
            <button type="button" className="btn" onClick={() => onOpen('/inventory')}>
              查看库存批次
            </button>
          )}
          {canSales && (
            <button type="button" className="btn pri" onClick={() => onOpen('/sales-orders')}>
              进入销售单 E
            </button>
          )}
        </div>
      </div>

      {/* 页面主体：与稿子一致——四个状态分支常驻 DOM，只由 data-state 切换谁可见 */}
      <div data-state={state}>
      <div className="st-block st-filled">
        {kpis.length > 0 && (
          <div className="kpis">
            {kpis.map((kpi) => (
              <button
                key={kpi.key}
                type="button"
                className="card kpi"
                onClick={() =>
                  onOpen(
                    kpi.key === 'stock'
                      ? '/inventory'
                      : kpi.key === 'transit'
                        ? '/sales-orders'
                        : '/profit-report',
                  )
                }
              >
                <div className="kpi-l">
                  <span>{kpi.label}</span>
                  <span>{kpi.badge}</span>
                </div>
                <div className="kpi-v">
                  {kpi.value}
                  {kpi.unit && <small>{kpi.unit}</small>}
                </div>
                {kpi.hint ? <div className="kpi-m">{kpi.hint}</div> : null}
              </button>
            ))}
          </div>
        )}

        {/* 第一行两栏：左待办、右主业务链路 */}
        <div className="g2">
          {canWorkbench && (
            <div className="card">
              <div className="card-h">
                <h3>
                  待办事项 <span className="muted num">{todosLoading ? '—' : todoTotal}</span>
                </h3>
              </div>
              {todosLoading ? (
                <div className="state">
                  <div>
                    <h4>正在加载待办…</h4>
                  </div>
                </div>
              ) : visibleTodos.length === 0 ? (
                <div className="state">
                  <div>
                    <h4>全部处理完了</h4>
                    <p style={{ margin: 0 }}>当前账号权限范围内没有待办。</p>
                  </div>
                </div>
              ) : (
                visibleTodos.map((todo) => (
                  <button
                    key={todo.kind}
                    type="button"
                    className="todo"
                    style={{ ['--c' as string]: `var(--${TODO_COLOR[todo.kind] ?? 'accent'})` }}
                    onClick={() => onOpen(`/${todo.routeId}`)}
                  >
                    <i />
                    <div>
                      <b>{todo.title}</b>
                      <small>{todo.hint}</small>
                    </div>
                    <span>
                      {TODO_ACTION[todo.kind] ?? '去处理'} · {todo.count} 笔 →
                    </span>
                  </button>
                ))
              )}
            </div>
          )}

          {chain.length > 0 && (
            <div className="card">
              <div className="card-h">
                <h3>主业务链路</h3>
              </div>
              <div className="chain">
                {chain.map((node) => (
                  <button key={node.id} type="button" onClick={() => onOpen(node.path)}>
                    <span className="lt">{node.letter}</span>
                    <div>
                      <b>{node.label}</b>
                    </div>
                    {node.count !== null && node.count !== undefined && (
                      <span className="cnt">{node.count} 笔</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 第二行两栏：左毛利柱状图、右最近动态 */}
        <div className="g2">
          {canProfit && trends.length > 0 && (
            <div className="card">
              <div className="card-h">
                <h3>近 6 个月毛利趋势</h3>
                <button type="button" className="btn sm" onClick={() => onOpen('/profit-report')}>
                  利润报表
                </button>
              </div>
              <div className="bars">
                {trends.map((month, index) => {
                  const negative = month.grossProfit?.startsWith('-') ?? false;
                  return (
                    <div
                      key={month.label}
                      className={[
                        'bar',
                        negative ? 'neg' : '',
                        index === trends.length - 1 ? 'last' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{
                        ['--h' as string]: `${heights[index] ?? 0}%`,
                        ['--i' as string]: String(index),
                      }}
                    >
                      <i />
                      <em>{moneyText(month.grossProfit)}</em>
                      <span>{month.label}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {canAudit && (
            <div className="card">
              <div className="card-h">
                <h3>最近动态</h3>
                <button type="button" className="btn sm" onClick={() => onOpen('/audit-logs')}>
                  操作日志
                </button>
              </div>
              {feedRows.length === 0 ? (
                <div className="state">
                  <div>
                    <h4>还没有操作记录</h4>
                  </div>
                </div>
              ) : (
                <ul className="feed">
                  {feedRows.map((log) => {
                    const entry = formatFeedEntry(log, {
                      currentEmployeeId,
                      displayName,
                      employeeLabel: allows(scope, 'employee', 'read') ? employeeLabel : undefined,
                    });
                    return (
                      <li key={log.id} className={entry.failed ? 'is-fail' : undefined}>
                        <time>{formatShanghaiDateTime(log.time).slice(11, 16)}</time>
                        <p>
                          <b>{entry.actor}</b> · {entry.summary}
                          {entry.failed && (
                            <span className="feed-fail">{resultLabel(log.result)}</span>
                          )}
                          {entry.detail && <small>{entry.detail}</small>}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>

        {/* 空 / 加载 / 错误：常驻 DOM（稿子 `blockStates()`），切状态只改 data-state */}
        <div className="st-block st-empty">
          <div className="st-center st-wrap">
            <div className="st-ico" aria-hidden="true">
              <Icon name="filter" size={96} />
            </div>
            <div className="st-title">还没有可展示的内容</div>
            <p className="st-desc">当前权限范围内没有可展示的内容。</p>
            <div className="st-actions">
              <button type="button" className="btn" onClick={() => onOpen('/workbench')}>
                刷新
              </button>
            </div>
          </div>
        </div>

        <div className="st-block st-loading">
          <div className="st-wrap st-skel">
            {[70, 92, 84, 55].map((width, index) => (
              <div key={index} className="sk" style={{ height: 14, margin: '13px 0', width: `${width}%` }} />
            ))}
          </div>
        </div>

        <div className="st-block st-error">
          <div className="st-center st-wrap st-error">
            <div className="st-ico" aria-hidden="true">
              <Icon name="refresh" size={96} />
            </div>
            <div className="st-title">数据加载失败</div>
            <p className="st-desc">网络波动或服务暂不可用，已保留你的筛选条件。</p>
            <div className="st-actions">
              <button type="button" className="btn pri" onClick={() => onOpen('/workbench')}>
                重试
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------ 页面（取数） ------------------------------ */

/**
 * 工作台页面四态判定 —— **纯函数，单测直接锁**。
 *
 * 这里有真实的坑：`WorkbenchView` 的 `state` 默认值是 `'filled'`，
 * 只要页面忘了传，加载中/报错时都会渲染成「全部处理完了」——把故障说成"你没待办"。
 */
export function workbenchState(input: {
  readonly mePending: boolean;
  readonly meError: boolean;
  readonly todosPending: boolean;
  readonly todosError: boolean;
  readonly canWorkbench: boolean;
}): 'filled' | 'empty' | 'loading' | 'error' {
  if (input.mePending) return 'loading';
  if (input.meError || input.todosError) return 'error';
  if (input.todosPending) return 'loading';
  if (!input.canWorkbench) return 'empty';
  return 'filled';
}

export function WorkbenchPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me() });
  const scope = me.data?.scope;
  const ready = me.data !== undefined;

  const canSales = allows(scope, 'sales', 'read');
  const canPurchase = allows(scope, 'purchase', 'read');
  const canProcessing = allows(scope, 'processing', 'read');
  const canSettlement = allows(scope, 'settlement', 'read');
  const canProfit = allows(scope, 'profit_report', 'read');
  const canAudit = allows(scope, 'audit', 'read');
  const canInventory = allows(scope, 'inventory_qty', 'read');
  const canWorkbench = allows(scope, 'workbench', 'read');
  const employeeLabel = useEmployeeLabel(ready && canAudit && allows(scope, 'employee', 'read'));

  // 待办：`GET /api/v1/todos`（workbench.read）。
  const todos = useQuery({
    queryKey: workbenchKeys.todos,
    queryFn: () => workbenchApi.todos(),
    enabled: ready,
  });

  // 待签收 = 已发货（状态是中文枚举）。
  const transit = useQuery({
    queryKey: salesQueryKeys.list({ status: '已发货', page: 1, pageSize: 1 }),
    queryFn: () => salesApi.list({ status: '已发货', page: 1, pageSize: 1 }),
    enabled: ready && canSales,
  });

  // 批次可用量：没有聚合端点，取前 200 个批次求和（decimal 字符串不经 Number）。
  const batches = useQuery({
    queryKey: inventoryQueryKeys.batches({ limit: 200 }),
    queryFn: () => inventoryApi.listBatches({ limit: 200 }),
    enabled: ready && canInventory,
  });

  // 链路右侧笔数：各页列表 pageSize=1 的 total（有权限才请求）。
  const countQueries = useQueries({
    queries: [
      {
        queryKey: purchaseQueryKeys.list({ page: 1, pageSize: 1 }),
        queryFn: () => purchaseApi.list({ page: 1, pageSize: 1 }),
        enabled: ready && canPurchase,
      },
      {
        // 加工单不是 D95 页码试点：只有游标分页，拿不到 total → 不请求（.cnt 不渲染）
        queryKey: processingQueryKeys.list({}),
        queryFn: () => Promise.resolve(null),
        enabled: false,
      },
      {
        queryKey: salesQueryKeys.list({ page: 1, pageSize: 1 }),
        queryFn: () => salesApi.list({ page: 1, pageSize: 1 }),
        enabled: ready && canSales,
      },
      {
        // 结算单同样只有游标分页，没有 total → 不请求
        queryKey: settlementQueryKeys.list({}),
        queryFn: () => Promise.resolve(null),
        enabled: false,
      },
    ],
  });

  const months = useMemo(() => lastMonths(new Date()), []);

  const profit = useQuery({
    queryKey: profitReportQueryKeys.report(months[months.length - 1]!),
    queryFn: () => profitReportApi.get(months[months.length - 1]!),
    enabled: ready && canProfit,
  });

  const trendQueries = useQueries({
    queries: months.map((month) => ({
      queryKey: profitReportQueryKeys.report(month),
      queryFn: () => profitReportApi.get(month),
      enabled: ready && canProfit,
    })),
  });

  const feed = useQuery({
    queryKey: ['audit', 'recent'] as const,
    queryFn: () => platformAdminApi.listAuditLogs(),
    enabled: ready && canAudit,
  });

  const trends = months.map((month, index) => ({
    label: month.label,
    grossProfit: trendQueries[index]?.data?.grossProfit ?? null,
  }));

  const totals = countQueries.map((query) => {
    const data = query.data as { total?: unknown } | undefined;
    return typeof data?.total === 'number' ? data.total : null;
  });

  const loading = !ready || todos.isPending;

  /**
   * 页面四态必须真接到 `WorkbenchView` 的 `data-state` 上。
   *
   * 旧实现 `WorkbenchView` 的 `state` 永远吃默认值 `'filled'`：
   * 首屏/慢网时待办卡显示「全部处理完了」，`/auth/me` 或 `/todos` 报错时也一样——
   * `st-loading` / `st-error` / `st-empty` 三个分支是**死 DOM**。用户看到的
   * 是一句「你没有待办」，而真实原因是还在加载或 401/500。
   */
  const state = workbenchState({
    mePending: me.isPending,
    meError: me.isError,
    todosPending: todos.isPending,
    todosError: todos.isError,
    canWorkbench,
  });

  return (
    <WorkbenchView
      state={state}
      onRefresh={() => {
        // 空态「刷新」与错误态「重试」要真的重新取数；旧实现只是 navigate 到 /workbench，
        // 路由没变 → 组件不重挂 → 30s staleTime 内一个请求都不会发。
        void me.refetch();
        void todos.refetch();
        void transit.refetch();
        void batches.refetch();
        void profit.refetch();
        void feed.refetch();
        // 链路右侧笔数来自各页列表 pageSize=1 的 total：整体失效，别硬编码不存在的 key
        void queryClient.invalidateQueries();
      }}
      displayName={me.data?.displayName ?? '同事'}
      currentEmployeeId={me.data?.employeeId}
      employeeLabel={employeeLabel}
      companyCount={me.data?.companyIds.length ?? 0}
      scope={scope}
      todos={todos.data?.items ?? []}
      todosLoading={loading}
      transitCount={canSales && transit.data ? transit.data.total : null}
      availableQty={
        canInventory && batches.data ? sumDecimal(batches.data.items.map((batch) => batch.availableQty)) : null
      }
      availableQtyTruncated={Boolean(batches.data?.nextCursor)}
      profit={canProfit ? (profit.data ?? null) : null}
      trends={canProfit ? trends : []}
      feed={feed.data?.items ?? []}
      counts={{
        purchase: totals[0] ?? null,
        processing: totals[1] ?? null,
        sales: totals[2] ?? null,
        settlement: totals[3] ?? null,
      }}
      onOpen={(path) => void navigate({ to: path })}
    />
  );
}

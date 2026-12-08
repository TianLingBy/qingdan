/**
 * 22 页 IA 路由表（唯一真源）
 *
 * 页面清单逐条对齐 `docs/prototype-v0.md` §2「页面清单（重排后 22 页 + 全局能力）」，
 * 路径一律 kebab-case；本文件是纯数据，不 import React / Router，
 * 便于 `src/router/routes.test.ts` 直接断言「22 条齐全、无重复」。
 *
 * 页号 → path 对照（页号取自 prototype-v0 §2 表格）：
 *   1 登录/企业注册/入企      → /login
 *   2 工作台                  → /workbench
 *   3 采购单 A                → /purchase-orders
 *   4 加工单 B                → /processing-orders
 *   5 销售单 E                → /sales-orders
 *   6 内部交易单 N            → /internal-trades
 *   7 结算单 C（含提成）      → /settlements
 *   8 冲正单据 R/S/I          → /reversals（客户退货 R / 供应商退货 S / 盘点盈亏 I 为页内分栏）
 *   9 商品资料                → /products
 *  10 客户                    → /customers
 *  11 供应商                  → /suppliers
 *  12 加工厂档案              → /processors
 *  13 库存数量（含委外在途）  → /inventory
 *  14 库存流水                → /inventory-flows
 *  15 盘点                    → /stocktakes
 *  16 员工                    → /employees
 *  17 权限设置                → /permissions
 *  18 公司管理                → /companies
 *  19 业务全流程图            → /flow
 *  20 利润报表                → /profit-report
 *  21 操作日志                → /audit-logs
 *  22 API 与集成              → /api-integration
 *
 * 为什么没有 /commissions、/customer-returns、/supplier-returns：
 *   prototype-v0 §2 把「提成」并入 C 单（第二批）、把 R/S/I 合并为第 8 页「冲正单据」，
 *   因此这三项都是页内分栏而不是独立页，才能保持 IA 为 22 页。
 */

/** 一期功能域分组（对齐 docs/prototype-v0.md §3.3「一期功能域清单」D44）。 */
export type Domain =
  | '公共'
  | '单据与结算'
  | '冲正'
  | '主数据'
  | '库存'
  | '组织'
  | '报表'
  | '系统';

export const NAV_DOMAINS: readonly Domain[] = [
  '公共',
  '单据与结算',
  '冲正',
  '主数据',
  '库存',
  '组织',
  '报表',
  '系统',
];

export interface RouteSpec {
  /** 稳定 id，用于测试与埋点 */
  readonly id: string;
  /** kebab-case 路径 */
  readonly path: string;
  /** 页面名（与 docs/prototype-v0.md §2 对齐） */
  readonly page: string;
  /** 所属功能域 */
  readonly domain: Domain;
  /** 左侧导航里的标题（比 page 短） */
  readonly title: string;
}

export const ROUTE_TABLE = [
  { id: 'login', path: '/login', page: '登录 / 企业注册 / 入企', domain: '公共', title: '登录 / 入企' },
  { id: 'workbench', path: '/workbench', page: '工作台', domain: '公共', title: '工作台' },
  { id: 'flow', path: '/flow', page: '业务全流程图', domain: '公共', title: '业务全流程图' },

  { id: 'purchase-orders', path: '/purchase-orders', page: '采购单 A', domain: '单据与结算', title: '采购单 A' },
  { id: 'processing-orders', path: '/processing-orders', page: '加工单 B', domain: '单据与结算', title: '加工单 B' },
  { id: 'sales-orders', path: '/sales-orders', page: '销售单 E', domain: '单据与结算', title: '销售单 E' },
  { id: 'internal-trades', path: '/internal-trades', page: '内部交易单 N', domain: '单据与结算', title: '内部交易单 N' },
  { id: 'settlements', path: '/settlements', page: '结算单 C（含提成）', domain: '单据与结算', title: '结算单 C' },

  { id: 'reversals', path: '/reversals', page: '冲正单据 R / S / I', domain: '冲正', title: '冲正单据' },

  { id: 'products', path: '/products', page: '商品资料', domain: '主数据', title: '商品资料' },
  { id: 'customers', path: '/customers', page: '客户', domain: '主数据', title: '客户' },
  { id: 'suppliers', path: '/suppliers', page: '供应商', domain: '主数据', title: '供应商' },
  { id: 'processors', path: '/processors', page: '加工厂档案', domain: '主数据', title: '加工厂档案' },
  // 第 23 页（D102 / D103）：去重审核台是「主数据」这一组的功能页，不是 prototype-v0 §2 的 22 页之一。
  // 之所以还是放进 ROUTE_TABLE：导航、可见性（PAGE_SCOPE）、工作台入口卡片三处都只读这张表，
  // 挂在表外（像 SETTINGS_ROUTE 那样）会让它进不了「主数据」导航组，也就等于这页没上线。
  {
    id: 'masterdata-dedupe',
    path: '/masterdata-dedupe',
    page: '主数据去重审核台',
    domain: '主数据',
    title: '去重审核台',
  },

  { id: 'inventory', path: '/inventory', page: '库存数量（含委外在途量）', domain: '库存', title: '库存数量' },
  { id: 'inventory-flows', path: '/inventory-flows', page: '库存流水', domain: '库存', title: '库存流水' },
  { id: 'stocktakes', path: '/stocktakes', page: '盘点（盘盈盘亏冲正）', domain: '库存', title: '盘点' },

  { id: 'employees', path: '/employees', page: '员工', domain: '组织', title: '员工' },
  { id: 'permissions', path: '/permissions', page: '权限设置', domain: '组织', title: '权限设置' },
  { id: 'companies', path: '/companies', page: '公司管理', domain: '组织', title: '公司管理' },

  { id: 'profit-report', path: '/profit-report', page: '利润报表', domain: '报表', title: '利润报表' },

  { id: 'audit-logs', path: '/audit-logs', page: '操作日志', domain: '系统', title: '操作日志' },
  { id: 'api-integration', path: '/api-integration', page: 'API 与集成', domain: '系统', title: 'API 与集成' },
] as const satisfies readonly RouteSpec[];

export type RouteEntry = (typeof ROUTE_TABLE)[number];
export type RoutePath = RouteEntry['path'];

/**
 * 设置中心（#300 / `docs/design-settings-center.md` §4.2.4）。
 *
 * 它**不属于 22 页业务 IA**，所以刻意不放进 `ROUTE_TABLE`：
 * `routes.test.ts` 锁的是「prototype-v0 §2 的 22 页」，把系统工具页混进去会让那条硬约束失真。
 * 路由由 `router.tsx` 单独注册，导航由 `components/nav` 固定插到「系统」组首位。
 */
export const SETTINGS_ROUTE = {
  id: 'settings',
  path: '/settings',
  page: '设置中心',
  domain: '系统',
  title: '设置中心',
} as const satisfies RouteSpec;

/**
 * 开发者控制台（docs/design-admin-accounts.md，2026-12-08 前端先行）。
 * 与设置中心同理不进 `ROUTE_TABLE`（那张表锁 22 页 IA）；由 `router.tsx` 单独注册。
 * 2026-12-08 用户只要了页面本身，**未要求加侧栏入口**，目前只能直接访问 URL。
 */
export const DEVELOPER_ROUTE = {
  id: 'developer',
  path: '/developer',
  page: '开发者控制台',
  domain: '系统',
  title: '开发者控制台',
} as const satisfies RouteSpec;

/**
 * 按功能域分组，供左侧导航渲染。
 * 传 `routes` 可只分组「当前身份可见」的子集（工作台与导航共用同一套 scope 过滤）。
 * 用 `RouteSpec` 而不是 `RouteEntry` 接收参数，是为了让 `SETTINGS_ROUTE` 这类
 * 「不在 22 页表里、但需要出现在导航」的系统页也能复用同一分组逻辑。
 */
export function routesByDomain(
  routes: readonly RouteSpec[] = ROUTE_TABLE,
): readonly { domain: Domain; routes: readonly RouteSpec[] }[] {
  return NAV_DOMAINS.map((domain) => ({
    domain,
    routes: routes.filter((route) => route.domain === domain),
  })).filter((group) => group.routes.length > 0);
}

/** 默认落地页（工作台）。 */
export const DEFAULT_ROUTE_PATH: RoutePath = '/workbench';

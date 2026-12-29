/**
 * 功能域词表（D44 的 20 个功能域 + D52 追加的操作日志/API 与集成 + #101 在线支付 + 订阅计费 +
 * D89 工作台 + 开发者专属域 = 33 个）。
 *
 * 这是 scope、审计 action、权限覆盖、tag、MCP 工具名共用的唯一键空间：
 * 任何模块不得自造 domain key，新增功能域必须同时改这里与 docs/decisions.md。
 * （D54 缺口 1 由 Lead 冻结：domain key 见下，审计 action = `domain.资源.动作`。）
 */
export const DOMAINS = {
  purchase: 'A 采购单',
  processing: 'B 加工单',
  sales: 'E 销售单',
  internal_trade: 'N 内部交易',
  settlement: 'C 结算单',
  commission: '提成',
  customer_return: 'R 客户退货',
  supplier_return: 'S 供应商退货',
  stocktake: '盘点调整 I',
  product: '商品',
  customer: '客户',
  supplier: '供应商',
  processor: '加工厂',
  inventory_qty: '库存数量',
  inventory_flow: '库存流水',
  stocktake_page: '盘点',
  employee: '员工',
  permission: '权限设置',
  company: '公司管理',
  profit_report: '利润报表',
  audit: '操作日志',
  api_integration: 'API 与集成',
  payment: '在线支付（客户扫码 / 回调）',
  billing: '订阅与计费（平台收取商家费用）',
  workbench: '工作台',
  developer_customer_accounts: '轻单客户账号（跨租户查看/个人管理）',
  developer_tenants: '轻单客户租户（开户/整户状态）',
  developer_business: '开发者业务只读（唯一主账号按已选公司读销售 / 采购 / 库存批次）',
  developer_access: '开发者运维授权（预置子账号可委派权限管理）',
  developer_employee_login: '开发者员工登录状态与记录只读（员工登录与密码状态、最近成功登录）',
  developer_employee_password: '开发者员工临时密码签发与逐人开关（普通员工 24 小时首登强改）',
  developer_overview: '开发者运维工作台只读聚合（总量、服务状态与受限部署摘要）',
  developer_audit: '开发者运维审计只读（平台运维事件脱敏投影列表）',
} as const;

export type DomainKey = keyof typeof DOMAINS;

export const DOMAIN_KEYS = Object.keys(DOMAINS) as DomainKey[];

/**
 * 开发者专属域：只服务开发者后台会话，绝不进入租户员工的授权面
 * （公司/岗位模板/个人覆盖/普通权限设置界面）。新增此类域必须登记在这里。
 */
export const DEVELOPER_ONLY_DOMAIN_KEYS = [
  'developer_customer_accounts',
  'developer_tenants',
  'developer_business',
  'developer_access',
  'developer_employee_login',
  'developer_employee_password',
  'developer_overview',
  'developer_audit',
] as const satisfies readonly DomainKey[];

export function isDeveloperOnlyDomain(domain: DomainKey): boolean {
  return (DEVELOPER_ONLY_DOMAIN_KEYS as readonly DomainKey[]).includes(domain);
}

/**
 * 业务域 = 全局域去掉开发者专属域。租户员工与老板派生权限只能复用这份列表，
 * 不要直接遍历 DOMAIN_KEYS —— 后者含开发者专属域，会让老板“顺带”拿到跨租户能力。
 */
export const BUSINESS_DOMAIN_KEYS = DOMAIN_KEYS.filter((domain) => !isDeveloperOnlyDomain(domain));

/**
 * 11 动作（D4 底层模型 + D90 view_handler + D98 merge + D106 read_all）：
 * 查 / 看全部 / 建 / 编 / 审 / 出（出库/发货）/ 删 / 合并 / 看价 / 看经手人 / 导。
 *
 * 「看全部」为什么单独一个动作、不复用 read：`read` 的语义是「能看单」，
 * 而员工之间默认不该互相看单（负责人看自己经手的）。要跨人看，就得再给一格
 * `<域>.read_all`。这样老板能把「能看自己那几张」和「能看全公司」分开给 ——
 * 推销员需要前者，经理需要后者，两者的风险完全不同。
 *
 * 「合并」为什么单独一个动作、不复用 update：合并会把两条档案揉成一条并停用被合并的那条，
 * 影响范围远超「改一个字段」——单据上的引用会被改写、审核台的待办会被批量收口、错合了要回滚。
 * 单独给权限点，老板才能在不收回「改档案」的前提下把「合档案」这个更重的能力单独收回。
 * 位置放在 delete 之后：破坏性动作聚在一起，勾选表上一眼能看出「这几个是重手段」。
 */
export const ACTIONS = {
  read: '查',
  read_all: '看全部',
  create: '建',
  update: '编',
  approve: '审',
  ship: '出',
  delete: '删',
  merge: '合并主数据',
  view_price: '看价',
  view_handler: '看经手人',
  export: '导',
} as const;

export type Action = keyof typeof ACTIONS;

export const ACTION_KEYS = Object.keys(ACTIONS) as Action[];

export type Scope = `${DomainKey}.${Action}`;

export function scopeOf(domain: DomainKey, action: Action): Scope {
  return `${domain}.${action}`;
}

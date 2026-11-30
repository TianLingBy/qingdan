/**
 * v3.0 图标组件（#443 第 0 步）。
 *
 * 路径全部逐条抄自 `design/v3.0/四态与组件对照-给repo.md` §五（23 枚），
 * **不引任何图标库**（#443 边界：不加依赖）。
 *
 * 规格与稿子一致：`viewBox="0 0 24 24"`、`fill="none"`、`stroke="currentColor"`、
 * `stroke-width="1.6"`、`round` 端点，默认 18px，跟随父级 `font-size` 之外的显式尺寸。
 *
 * 数量为什么是 23 而不是 issue 标题写的 24：
 * §五 表格里有 name + path 的只有 23 枚（分页 4 + 功能 19），「第 24 枚」在 #445 待负责人拍板
 * （梁海俊已在 #443 注明先别按 24 写测试）。若最终取 24，把那一枚的 path 补进 `ICONS`
 * 与 `ICON_NAMES` 即可，`IconName` 会自动扩，调用方无需改。
 */

/** 图标名 → path 的 `d`。新增一枚只改这里 + `ICON_NAMES`。 */
const ICONS = {
  /** 分页：首页 */
  'pg-first': 'M17 6l-6 6 6 6M8 6v12',
  /** 分页：上一页 */
  'pg-prev': 'M15 6l-6 6 6 6',
  /** 分页：下一页 */
  'pg-next': 'M9 6l6 6-6 6',
  /** 分页：末页 */
  'pg-last': 'M7 6l6 6-6 6M16 6v12',
  /** 库龄 */
  clock: 'M12 8v4l3 2M12 21a9 9 0 100-18 9 9 0 000 18z',
  /** 趋势 */
  trend: 'M4 17l6-6 4 4 6-7M20 8h-4M20 8v4',
  /** 删除 / 吊销 */
  trash: 'M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6',
  /** 编辑 */
  pencil: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  /** 密钥 */
  key: 'M9 15a3 3 0 100-6 3 3 0 000 6zM11.1 12.9L20 4M17 7l3 3M15 9l2 2',
  /** 只追加 / 受保护 */
  shield: 'M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6zM9 12l2 2 4-4',
  /** 重试 / 重发 / 加载 */
  refresh: 'M20 11a8 8 0 10-2.3 7M20 5v6h-6',
  /** 统计周期 */
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  /** 筛选无结果 */
  filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  /** 入库 */
  'arrow-in': 'M12 4v13m0 0l-5-5m5 5l5-5',
  /** 出库 */
  'arrow-out': 'M12 20V7m0 0l-5 5m5-5l5 5',
  /** 调整 */
  adjust: 'M4 8h9m4 0h3M4 16h3m4 0h9M15 5v6M9 13v6',
  /** 邀请码 / 入企 */
  ticket: 'M4 8h16v3a2 2 0 000 4v3H4v-3a2 2 0 000-4z',
  /** 允许 / 批准 */
  check: 'M5 13l4 4L19 7',
  /** 驳回 */
  undo: 'M9 14l-4-4 4-4M5 10h9a5 5 0 010 10h-4',
  /** 复制密钥 */
  copy: 'M9 9h11v11H9zM15 5H4v11',
  /** 主对接人 */
  star: 'M12 4l2.4 5 5.6.8-4 4 .9 5.6-4.9-2.7-4.9 2.7.9-5.6-4-4 5.6-.8z',
  /** 锁定 */
  pin: 'M12 3v9m0 0l4 3v-3H8v3zM9 15h6M12 15v6',
  /** 拆分 / 调拨 */
  split: 'M4 5v14M20 5v14M8 9l4 3-4 3M16 12H8',

  /* ------------------------------------------------------------------ *
   * 以下 35 枚逐字抄自 `design/v3.0/index.html:731-762` 的 `IC` 对象。
   *
   * 为什么必须搬：设计稿的侧栏分组图标、页面图标、顶栏（折叠/搜索/主题）、
   * 按钮图标（新建 +、导出 ↓、关闭 ×）、空态图标（inbox / warn / lock）
   * 全部是这 35 枚。repo 之前只有下面那 23 枚（分页/库龄/流水类型/密钥…），
   * 于是任何「按稿子做外壳」的人画到图标就只能自造或用 emoji ——
   * 这是 INC-2026-11-29-01 里「外壳没人做、做了也不像」的一层原因。
   * 名字与稿子的 `#i-<name>` 一一对应，`ic('search')` → `<Icon name="search" />`。
   * ------------------------------------------------------------------ */
  /** 页面图标：工作台 */
  workbench: 'M4 5h7v7H4zM13 5h7v4h-7zM13 11h7v8h-7zM4 14h7v5H4z',
  /** 页面图标：业务全流程图 */
  flow: 'M4 8h13l-3-3M20 16H7l3 3',
  /** 页面图标：采购单 A */
  'purchase-orders': 'M12 4v13m0 0l-5-5m5 5l5-5M5 20h14',
  /** 页面图标：加工单 B */
  'processing-orders': 'M12 3v4M12 17v4M3 12h4M17 12h4M12 8a4 4 0 100 8 4 4 0 000-8z',
  /** 页面图标：销售单 E */
  'sales-orders': 'M12 20V7m0 0l-5 5m5-5l5 5M5 4h14',
  /** 页面图标：内部交易单 N */
  'internal-trades': 'M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7',
  /** 页面图标：结算单 C */
  settlements: 'M7 4l5 8 5-8M12 12v8M8 13h8M8 17h8',
  /** 页面图标：冲正单据 R/S/I */
  reversals: 'M4 9h10a5 5 0 010 10H9M4 9l4-4M4 9l4 4',
  /** 页面图标：商品资料 */
  products: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8',
  /** 页面图标：客户档案 */
  customers: 'M12 12a4 4 0 100-8 4 4 0 000 8zM5 20a7 7 0 0114 0',
  /** 页面图标：供应商档案 */
  suppliers: 'M3 7h11v9H3zM14 10h4l3 3v3h-7M7 19a2 2 0 100-4 2 2 0 000 4zM17 19a2 2 0 100-4 2 2 0 000 4z',
  /** 页面图标：加工厂档案 */
  processors: 'M3 20V10l6 3v-3l6 3V5h6v15z',
  /** 页面图标：库存数量 */
  inventory: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  /** 页面图标：库存流水 */
  'inventory-flows': 'M4 6h16M4 12h16M4 18h10',
  /** 页面图标：盘点 */
  stocktakes: 'M5 5h14v14H5zM9 12l2 2 4-4',
  /** 页面图标：利润报表 */
  'profit-report': 'M5 20V10M12 20V4M19 20v-7',
  /** 页面图标：员工 */
  employees: 'M9 11a3 3 0 100-6 3 3 0 000 6zM3 19a6 6 0 0112 0M17 11a3 3 0 100-6M21 19a6 6 0 00-4-5.6',
  /** 页面图标：权限设置 */
  permissions: 'M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z',
  /** 页面图标：公司管理 */
  companies: 'M5 20V5h9v15M14 10h5v10M3 20h18M8 9h3M8 13h3',
  /** 侧栏公司切换（与 companies 同形，稿子保留两个名） */
  building: 'M5 20V5h9v15M14 10h5v10M3 20h18M8 9h3M8 13h3',
  /** 页面图标：操作日志 */
  'audit-logs': 'M12 7v5l3 2M12 21a9 9 0 100-18 9 9 0 000 18z',
  /** 页面图标：API 与集成 */
  'api-integration': 'M13 3L5 13h6l-1 8 8-10h-6z',
  /** 页面图标：设置中心 */
  settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 9a2 2 0 100-4 2 2 0 000 4zM8 19a2 2 0 100-4 2 2 0 000 4z',
  /** 上下箭头（折叠分组 / 下拉） */
  chev: 'M8 9l4-4 4 4M8 15l4 4 4-4',
  /** 单向右箭头 */
  right: 'M9 6l6 6-6 6',
  /** 顶栏：折叠导航 */
  side: 'M4 5h16v14H4zM9 5v14',
  /** 顶栏 / 移动端：打开导航 */
  list: 'M4 6h16M4 12h16M4 18h16',
  /** 顶栏：搜索 */
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4',
  /** 顶栏：切换亮/暗主题 */
  theme: 'M20 14A8 8 0 0110 4a8 8 0 1010 10z',
  /** 新建 */
  plus: 'M12 5v14M5 12h14',
  /** 导出 CSV */
  dl: 'M12 4v11m0 0l-4-4m4 4l4-4M5 20h14',
  /** 关闭 / 清除 */
  x: 'M6 6l12 12M18 6L6 18',
  /** 无权限锁定 */
  lock: 'M7 11V8a5 5 0 0110 0v3M5 11h14v9H5z',
  /** 空态：收件箱 */
  inbox: 'M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5',
  /** 警告 */
  warn: 'M12 4l9 16H3zM12 10v4M12 17v.5',
} as const;

export type IconName = keyof typeof ICONS;

/**
 * 导出给测试与页面做数量断言 / 下拉枚举用。
 * **当前 23 枚**（§五 里带 path 的全部）；#445 拍板取 24 后这里会变 24。
 */
export const ICON_NAMES = Object.keys(ICONS) as IconName[];

/** 图标名 → path，页面上要自己画 SVG 时可直接取。 */
export function iconPath(name: IconName): string {
  return ICONS[name];
}

export interface IconProps {
  readonly name: IconName;
  /** 边长，默认 18（稿子 `.ic` 的默认尺寸）。 */
  readonly size?: number;
  readonly className?: string;
}

/**
 * 用法：
 * ```tsx
 * <Icon name="pencil" />                 // 18px，跟随 currentColor
 * <Icon name="refresh" size={14} className="spin" />
 * <button aria-label="删除"><Icon name="trash" /></button>
 * ```
 * 图标本身不承载语义（旁边一定有文字或按钮的 aria-label），所以固定 `aria-hidden`。
 */
export function Icon({ name, size = 18, className }: IconProps) {
  return (
    <svg
      // 稿子所有图标都带 `class="ic"`（`design/v3.0/index.html` 的 `.ic{width:18px;height:18px;…}`），
      // 我们此前只挂调用方传的 className → 稿子 `.ic` 的尺寸/描边规则一条都没生效，
      // 结构关也因此在每页报 5 处「期望 ic / 实际空」。固定带上 `ic`，调用方的类照旧追加。
      className={className ? `ic ${className}` : 'ic'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

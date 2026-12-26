# 轻单 · 布局规范 layout-spec（v3.0）

> 交付：#512 · 版本：2026-11-30 · 真源：`design/v3.0/index.html`
> **这不是「再写一份设计说明」，而是一份能被机器断言的规范。** 判断标准：每条都能变成 `ui:structure` / `ui:parity` / `ui:colors` / `ui:tailwind` / `ui:dom` 的断言。写不成断言的形容词（"注意留白""保持统一"）一律不收。
> 数据来源：2026-11-30 用无头浏览器对稿子 22 页逐页实测 DOM 序列 + 逐字读取 `tokens-v30.css` / `app-v30.css`。

## 1. 画布与栅格

### 1.1 尺寸令牌（逐个值，来自 `tokens-v30.css:30-45`）

| 令牌 | 值 | 含义 | 断言关 |
|---|---|---|---|
| `--sb` | `248px` | 侧栏宽 | `ui:dom` computed |
| `--row` | `50px` | 表格行高（紧凑档 `40px`） | `ui:dom` computed |
| `--fs` | `14px` | 根字号 | `ui:dom` computed |
| `--r` | `12px` | 卡片圆角 | `ui:dom` computed |
| 顶栏高 | `60px` | 稿子 `.top`，实现须对齐 | `ui:dom` computed |
| 内容区最大宽 | `1320px` | 稿子 `.page { max-width:1320px; margin:0 auto }`（`index.html:134`） | `ui:dom` computed |
| 内容区左右内边距 | `32px` | 稿子 `.page { padding:32px 32px 64px }`（`≤860px` 为 `22px 16px 56px`） | `ui:dom` computed |
| 卡片间距 | `16px` | `.kpis` / `.g2` 的 `gap` | `ui:dom` computed |

### 1.2 间距阶梯

稿子**未定义 `--sp-*` 变量**（`tokens-v30.css` 里没有），当前以字面值约束，禁止自造变量：

| 场景 | 值 |
|---|---|
| 页面内边距 | `32px 32px 64px`（`≤860px` 为 `22px 16px 56px`） |
| 卡片内边距 | `16px 20px`（`card-h`）/ `20px`（`kpi`） |
| 卡片间距 / 两栏 gap | `16px` |
| 工具栏 gap | `10px`（`.tools`）/ `8px`（`.acts` 按钮）/ `6px`（`.chips`） |
| 表格单元格 padding | `0 16px`（首/末列 `20px`） |
| 页脚 padding | `12px 20px` |

### 1.3 栅格类（`ui:structure` 断言）

| 类 | 含义 | 出现页 |
|---|---|---|
| `kpis` | KPI 四卡 `repeat(auto-fit, minmax(0,1fr))` | workbench |
| `g2` | 两栏 `minmax(0,1.55fr) minmax(0,1fr)` | workbench、flow、profit-report |
| `bars` | 柱状图 flex 横排 | workbench、profit-report |
| `chips` | 状态片横排 | 全部列表页（见 §2.3） |
| `seg` | 分段控件 | 采购/加工/销售/内部交易/权限/利润/日志/设置 |

### 1.4 断点

| 宽度 | 侧栏 | 卡片 | 工具栏 |
|---|---|---|---|
| ≥1280 | 展开 248px | 完整列数 | 单行 |
| 900–1279 | 展开 248px | `.g2` 仍两栏，表格横向滚动 | chips 可换行 |
| <900 | 折叠为图标条（快捷键 `[`） | `.g2` 单列 | tools 换行，chips 优先 |

---

## 2. 区块顺序（22 页逐页 · ui:dom 断言基准）

> 数据来自 2026-11-30 对 `design/v3.0/index.html` 的浏览器实测（每页 `#page` 与 `#dyn` 的 DOM 子节点序列）。
> 每页通用骨架：`面包屑(顶栏) → PageHeader(.ph: h1 + 副说明 p + .acts 按钮组) → #dyn[data-state]`。
> `#dyn` 内按下列块顺序排列；**多一块、少一块、顺序错，ui:dom 判红**。
> 稿子行号 = `design/v3.0/index.html` 中该页的 `PG.*` 定义或 `DOC` meta 所在行（实现改动后行号会漂，以块类名为准）。

| 路由 | 稿子行号 | 块顺序（→ 表示 DOM 兄弟顺序） | 允许省略的条件 |
|---|---|---|---|
| `/workbench` | L1566（PG.workbench） | PageHeader(ph) → KPI行(.kpis，四卡，可整行省略) → 两栏.g2[待办(.card[data-state]) \| 主业务链路(.chain)] → 两栏.g2[近6月毛利柱状图(.bars) \| 最近动态(.feed)] | 无对应 read → 该卡整块不渲染；四卡全无 → 整个 .kpis 不渲染 |
| `/flow` | L1601（PG.flow） | PageHeader(ph) → 流程图(.card.flow，四节点) → 两栏.g2[内部交易N \| 冲正R/S/I] | 无 |
| `/purchase-orders` | L801（DOC meta（单据页共用 renderer）） | PageHeader(ph: 标题+副说明+右上[导出CSV, 新建采购单]) → Toolbar(tools: search + chips + seg) → TableCard(card: card-h + thead + r-row) → TableFooter(tf: 共N条·合计 + pager) | 无导出权限 → 导出 CSV 按钮 disabled（不隐藏） |
| `/processing-orders` | L802（DOC meta） | PageHeader(ph: 右上[新建加工单]) → Toolbar(tools: search + chips + seg) → TableCard → TableFooter(共N条 + 游标分页) | 无 |
| `/sales-orders` | L803（DOC meta） | PageHeader(ph: 右上[导出CSV, 新建销售单]) → Toolbar(tools: search + chips + seg) → TableCard → TableFooter(共N条·合计 + pager) | 无导出权限 → 导出 CSV 按钮 disabled（不隐藏） |
| `/internal-trades` | L804（DOC meta） | PageHeader(ph: 右上[新建内部交易单]) → Toolbar(tools: search + chips + seg) → TableCard → TableFooter | 无 |
| `/settlements` | L805（DOC meta） | PageHeader(ph) → Toolbar(tools: search + chips) → TableCard → TableFooter(共N条·合计) | 无 |
| `/reversals` | L1645（PG.reversals） | PageHeader(ph) → 三栏[客户退货R \| 供应商退货S \| 盘点调整I]（每栏独立 card[data-state] + 表格 + 页脚） | 无 |
| `/products` | L1660（PG.products） | PageHeader(ph) → Toolbar(tools: search) → TableCard → TableFooter | 无 |
| `/customers` | L1663（PG.customers） | PageHeader(ph) → Toolbar(tools: search) → TableCard → TableFooter | 无 |
| `/suppliers` | L1666（PG.suppliers） | PageHeader(ph) → Toolbar(tools: search) → TableCard → TableFooter | 无 |
| `/processors` | L1669（PG.processors） | PageHeader(ph) → Toolbar(tools: search) → TableCard → TableFooter | 无 |
| `/inventory` | L1677（PG.inventory） | PageHeader(ph) → Toolbar(tools: search + chips + 图例) → TableCard(含构成横条 + 低库存预警徽标) → TableFooter(pager) | 无 |
| `/inventory-flows` | L1707（PG.inventory-flows） | PageHeader(ph) → Toolbar(tools: search + chips) → TableCard → TableFooter(只追加说明) | 无 |
| `/stocktakes` | L1730（PG.stocktakes） | PageHeader(ph: 右上[盘盈单, 盘亏单]) → Toolbar(tools: search + chips) → TableCard(含操作列文字按钮) → TableFooter | 无 stocktake.approve → 操作列「批准」按钮 disabled + title |
| `/employees` | L1772（PG.employees） | PageHeader(ph) → TableCard(含操作列) → TableFooter | 无 |
| `/permissions` | L1777（PG.permissions） | PageHeader(ph) → Toolbar(seg: 岗位 + search) → 权限矩阵表(域×11动作，每格三态) → 底部说明 | 无 view_handler → 看经手人列整列不渲染 |
| `/companies` | L1794（PG.companies） | PageHeader(ph) → TableCard → TableFooter | 无 |
| `/profit-report` | L1755（PG.profitReport） | PageHeader(ph) → Toolbar(seg: 近3月/近6月/本年全部) → 三个大数卡 → 柱状图(.bars「近6个月毛利趋势」) → 月度表格 → TableFooter | 无 |
| `/audit-logs` | L1796（PG.auditLogs） | PageHeader(ph) → Toolbar(tools: search + chips + seg) → TableCard → TableFooter | 无 |
| `/api-integration` | L1821（PG.apiIntegration） | PageHeader(ph: 右上[新建密钥]) → Toolbar(tools: search + chips) → TableCard(含操作列) → TableFooter | 无 |
| `/settings` | L1839（PG.settings） | PageHeader(ph) → 三张设置卡(外观 / 列表与导航 / 数据)，各 card[data-state] | 无 |

### 2.1 表头逐字表（anchors.json 真源，逐列核对）

| 路由 | 表头列（顺序固定） |
|---|---|
| `/purchase-orders` | `单号` / `供应商` / `物料` / `数量` / `金额` / `状态` / `负责人` / `日期` |
| `/processing-orders` | `单号` / `加工厂` / `成品` / `数量` / `加工费` / `损耗` / `状态` / `负责人` / `日期` |
| `/sales-orders` | `单号` / `客户` / `商品` / `数量` / `金额` / `毛利率` / `状态` / `负责人` / `日期` |
| `/internal-trades` | `单号` / `对接公司` / `商品` / `数量` / `金额` / `计价` / `状态` / `负责人` / `日期` |
| `/settlements` | `单号` / `对接单位` / `关联单据` / `数量` / `总售价` / `毛利率` / `状态` / `负责人` / `日期` |
| `/products` | `编号` / `名称` / `规格` / `参考价` |
| `/customers` | `编号` / `名称` / `对接人` |
| `/suppliers` | `编号` / `名称` / `对接人` |
| `/processors` | `编号` / `名称` / `对接人` / `报价` |
| `/inventory` | `批次号` / `商品` / `公司 / 保管人` / `入库` / `构成` / `已引用` / `在途` / `占用` / `可用` / `库龄` / `低库存预警` / `锁定单价` |
| `/inventory-flows` | `发生时间` / `批次` / `类型` / `变动量` / `来源单据` / `经手人` |
| `/stocktakes` | `盘点单` / `类型` / `公司` / `商品` / `差异` / `状态` / `说明` / `操作` |
| `/employees` | `工号` / `姓名` / `手机号` / `公司 · 岗位` / `状态` / `操作` |
| `/permissions` | `域 / 动作` / `查read` / `看全部read_all` / `建create` / `编update` / `审approve` / `出ship` / `删delete` / `合并主数据merge` / `看价view_price` / `看经手人view_handler` / `导export` |
| `/companies` | `公司码` / `名称` / `更新时间` |
| `/profit-report` | `期间` / `毛利` / `状态` |
| `/audit-logs` | `时间` / `操作人` / `来源` / `动作` / `对象` / `结果` |
| `/api-integration` | `名称` / `授权范围` / `状态` / `过期时间` / `最后使用` / `操作` |

### 2.2 右上按钮组逐字表（ph .acts）

| 路由 | 按钮（左→右，主次顺序固定） |
|---|---|
| `/workbench` | `查看库存批次` + `进入销售单 E` |
| `/purchase-orders` | `导出 CSV` + `新建采购单` |
| `/processing-orders` | `新建加工单` |
| `/sales-orders` | `导出 CSV` + `新建销售单` |
| `/internal-trades` | `新建内部交易单` |
| `/inventory-flows` | `导出` |
| `/stocktakes` | `盘盈单` + `盘亏单` |
| `/permissions` | `经理` + `销售` + `仓库岗` |
| `/profit-report` | `近 3 个月` + `近 6 个月` + `本年全部` |
| `/api-integration` | `新建密钥` |

### 2.3 工具栏逐字表（tools：顺序固定，不许换）

| 路由 | 状态片 chips | 分段 seg |
|---|---|---|
| `/purchase-orders` | `全部N` `进行中N` `在途N` `已完成N` `已取消N` | `全部单据` `只看我的` |
| `/processing-orders` | `全部N` `进行中N` `在途N` `已完成N` `已取消N` | `全部单据` `只看我的` |
| `/sales-orders` | `全部N` `待审批N` `进行中N` `已发货N` `已完成N` `已取消N` | `全部单据` `只看我的` |
| `/internal-trades` | `全部N` `进行中N` `在途N` `已完成N` | `全部单据` `只看我的` |
| `/settlements` | `全部N` `待确认N` `已结算N` | — |
| `/inventory` | `全部N` `低库存预警N` `有在途N` `有占用N` | — |
| `/inventory-flows` | `全部N` `入库N` `出库N` | — |
| `/stocktakes` | `全部N` `待审批N` `已批准N` `已驳回N` | — |
| `/permissions` | — | `经理` `销售` `仓库岗` |
| `/profit-report` | — | `近 3 个月` `近 6 个月` `本年全部` |
| `/audit-logs` | `全部N` `成功N` `被拒绝N` | `全部来源` `Web` `API` |
| `/api-integration` | `全部N` `生效中N` `已吊销N` | — |
| `/settings` | — | `跟随系统` `亮色` `暗色` `舒适` `紧凑` `小` |

### 2.4 每页空态整句话（st-empty 逐字）

| 路由 | 空态标题 / 说明 |
|---|---|
| `/workbench` | 全部处理完了 / 当前账号权限范围内没有待办。 |
| `/flow` | 暂无单据 / 当前权限范围内没有单据。 |
| `/purchase-orders` | 还没有采购单 / 向供应商下单后，采购单会出现在这里，到货确认时自动建批次并锁价。 |
| `/processing-orders` | 还没有加工单 / 把原料送去外协加工后，加工单会显示在这里，料段与成品段各记一次在途。 |
| `/sales-orders` | 还没有销售单 / 新建第一张销售单后，发货与签收两个动作都会记在这里。 |
| `/internal-trades` | 还没有内部交易单 / 兄弟公司之间调货时，内部交易单会显示在这里，签收后才转司。 |
| `/settlements` | 还没有结算单 / 销售单或内部交易单完成后，结算单会自动生成，无需手工新建。 |
| `/reversals` | 还没有冲正单据 / 客户退货、供应商退货与盘点盈亏都记在这里，只追加冲正，不改原单。 |
| `/products` | 还没有商品 / 先建商品资料与规格，开单时才有东西可选。 |
| `/customers` | 还没有客户 / 把客户档建起来并挂上对接人，才能开销售单。 |
| `/suppliers` | 还没有供应商 / 录入供应商后，采购单才有下单对象（销售岗默认不可见）。 |
| `/processors` | 还没有加工厂 / 登记外协加工厂后，加工单与它的报价记录都会挂在这里。 |
| `/inventory` | 还没有库存批次 / 采购到货确认后会自动生成批次并锁定批次价（D5）。 |
| `/inventory-flows` | 还没有库存流水 / 入库、出库、锁定与调整都会在这里留一条不可修改的记录（D2）。 |
| `/stocktakes` | 还没有盘点单 / 新建盘点单后，盘盈盘亏要经审批才会追加 I 单流水。 |
| `/employees` | 还没有员工 / 员工建档后按岗位分配权限，停用即断权。 |
| `/permissions` | 还没有权限配置 / 权限按岗位 × 域 × 动作分配，由服务端判定（D27）。 |
| `/companies` | 还没有子公司 / 登记子公司与公司码后，数据按公司隔离（D15）。 |
| `/profit-report` | 这个期间没有已结算单据 / 换一个统计周期，或先把待财务确认的结算单确认掉。 |
| `/audit-logs` | 还没有操作日志 / 谁在什么时候从哪来、对谁做了什么、成没成，都会记在这里。 |
| `/api-integration` | 还没有密钥 / 新建一枚密钥用于外部系统对接；密钥只在创建时显示一次。 |
| `/settings` | 这里还没有数据 / 新建第一条记录后会显示在这里。 |

## 3. 对齐与尺寸（数值 + 变量名，ui:dom computed 快照）

> 颜色已由 `ui:colors` 覆盖；本节只列**尺寸**，逐项对照 `design/v3.0/index.html` 内联 `<style>`（行号见括号）。`.btn` 等类名来自 `app-v30.css`（稿子逐字副本），实现必须复用这些类，不许手写内联样式。稿子未定义 `--sp-*`，不虚造变量。

| 元素 | 高 | padding | 圆角 | 字号 | 字重 |
|---|---|---|---|---|---|
| `h1`（ph 标题，L141） | — | — | — | `26px` | `700`（`line-height: 1.25`，字距 `-.01em`） |
| ph 副说明 `p`（L142） | — | — | — | `13.5px` | `400`，`--ink-2` |
| `.btn`（L144） | `36px` | `0 14px` | `10px` | `13px` | `600` |
| `.btn.pri`（L147） | 同上，底色 `--ink` | — | — | — | — |
| `.btn.sm`（L151） | `28px` | `0 10px` | `8px` | `12px` | `600`（继承 `.btn`） |
| `.chip`（L223） | `32px` | `0 12px` | `16px` | `12.5px` | `400`（`.on` 为 `600`） |
| `.seg` / `.seg button`（L227–229） | 容器 `36px`（内按钮 `30px`） | 容器 `3px` / 按钮 `0 12px` | 容器 `10px` / 按钮 `8px` | `12.5px` | `400`（`.on` 为 `600`） |
| `.search`（L126） | `36px` | `0 10px 0 12px` | `10px` | `13px` | `400` |
| `thead th`（L235–236） | `42px` | `0 16px`（首/末列 `20px`） | — | `12px` | `600` |
| `tbody td`（L234, L239–240） | `var(--row)=50px` | `0 16px`（首/末列 `20px`） | — | `13.5px` | `400` |
| `.st`（状态徽标，L161） | `24px` | `0 10px 0 8px` | `12px` | `12px` | `600` |
| `.card-h`（L156–157） | — | `16px 20px` | — | h3 `14px` | `650` |
| `.tf`（页脚，L250） | — | `12px 20px` | — | `12px` | `400`，`--ink-3` |
| `.pager button`（L451） | `28px` | `0 7px`（min-width `28px`） | `8px` | `12px` | `600`（`var(--mono)`） |
| `.modal`（L350, L352） | — | `24px` | `16px` | 继承 `14px`（`h3` `17px`、`> p` `12.5px`） | `400` |
| `.fm` 字段输入框（L355） | `38px` | `0 12px` | `9px` | `13.5px` | `400` |
| `.lg-alert`（L488） | — | `12px 14px` | `10px` | `12.5px` | `400`（`line-height: 1.6`） |

> `.kpi-v` 特殊：`30px / 700 / letter-spacing:-.02em / line-height:1.1 / tabular-nums`（见稿子 L173 `.kpi-v`）。

---

## 4. 四态与空态（anchors + ui:dom data-state）

### 4.1 四态结构（硬要求）

容器带 `data-state="filled|empty|loading|error"`，**四个 `.st-block` 分支常驻 DOM**，切状态只改属性，不重建 DOM：

```html
<div class="card" data-state="empty">
  <div class="st-block st-filled">…正常内容…</div>
  <div class="st-block st-loading">…骨架…</div>
  <div class="st-block st-empty">…空态…</div>
  <div class="st-block st-error">…错误…</div>
</div>
```

### 4.2 各态规格

| 态 | 内容 | 占位 | 按钮 |
|---|---|---|---|
| `filled` | 真实内容（表格 / 卡片） | — | 按页面 |
| `loading` | `.sk` 骨架行 3–4 条，宽 70/92/84/55% | 4 行 | 无 |
| `empty` | `.st-ico`（48–64px 灰图标）+ `.st-title`（逐字）+ `.st-desc`（逐字） | — | 可选主按钮 |
| `error` | 红色感叹图标 + 「数据加载失败」+ 原因 + `重试` | — | 重试 |

### 4.3 每页空态整句话

见 **§2.4** 的「每页空态整句话」表（19 页逐字 + 3 个特殊页兜底）。这些文案来自稿子 `EMPTY` 字典（L1146 起），**逐字，不许改写**。

---

## 5. 权限态（隐藏 / 置灰 / 整块不渲染，逐元素指定）

### 5.1 三条规则

1. **隐藏**：无权限时该元素根本不进 DOM（如 `read_all` 缺失 → `seg`「全部单据/只看我的」不渲染）。
2. **置灰**：元素保留但 `disabled` + `title="需要 <domain>.<action> 权限"`（如导出按钮、审批按钮）。
3. **整块不渲染**：权限域整体无 `read` → 该卡片/列不出现（如 KPI 卡、金额列）。

### 5.2 元素 × 动作 对照表（页面会用到的部分）

| 元素 | 需要的 scope | 无权限时 |
|---|---|---|
| 导出 CSV 按钮 | `purchase.export` / `sales.export` / `inventory_qty.export` | 置灰 + title |
| 新建按钮 | `{domain}.create` | 置灰 + title |
| 全部分段（全部单据/只看我的） | `{domain}.read_all` | 隐藏 |
| 发货 / 出库按钮 | `{domain}.ship` | 置灰 + title |
| 完成 / 到货确认 | `{domain}.approve` | 置灰 + title |
| 编辑按钮 | `{domain}.update` | 置灰 + title |
| 删除 / 吊销 | `{domain}.delete` | 置灰 + title |
| KPI「本月毛利」卡 | `profit_report.read` + `view_price` | 整块不渲染（金额 null 也不渲染） |
| KPI「在途待签收」卡 | `sales.read` | 整块不渲染 |
| KPI「批次可用量」卡 | `inventory_qty.read` | 整块不渲染 |
| KPI「已结算单数」卡 | `profit_report.read` | 整块不渲染 |
| 金额 / 毛利率 / 加工费列 | `{domain}.view_price` | 列保留、单元格显示 `—`（不是 0、不是「已脱敏」） |
| 看经手人列 | `{domain}.view_handler` | 整列不渲染 |
| 待办事项整块 | `workbench.todos.read` | 整块不渲染 |
| 最近动态整块 | `audit.read` | 整块不渲染 |
| 利润报表金额区 | `profit_report.read` + `view_price` | 金额显示 `—`，整块降级 |
| 权限设置矩阵 | `permission.read` | 整页无权限空态 |

> 权限真源：`packages/contracts/src/domains.ts`。**代码里不写角色判断**（无 `if (role==='finance')`），一律 `allows(scope, domain, action)`。

---

## 6. 文案规范（anchors + 正则黑名单）

### 6.1 句式规则

- 页面大标题：`{对象}{ letter }`，如「采购单 A」「销售单 E」「结算单 C」；工作台是问候语「{早安|中午好|下午好|晚上好}，{姓名}」。
- 副说明：**一句话、以句号结尾、不超过 60 字**；可含口径编号（如 D5 / D38 / D94）；必须与稿子逐字一致。
- 表头：名词短语，无标点；逐页逐字见 §2.1，不许同义词替换。
- 按钮动词：`+ 新建{对象}`（如 `+ 新建采购单`）、`导出 CSV`、`只看我的`、`盘盈单`/`盘亏单`、`生成结算单`。**禁止**只写「新建」「导出」。
- 状态徽标：中文状态词（进行中 / 在途 / 已完成 / 已取消 / 待审批 / 待确认 / 已结算 / 已吊销…），**禁止**英文（in_transit / completed / draft）。

### 6.2 正则黑名单（ui:dom 断言，命中即红）

```regex
// 内部 operationId 上屏
\b(platform|purchase|processing|sales|internal_trade|settlement|inventory_qty|audit)\.[a-z_]+(?:\.[a-z_]+)?\b
// 英文状态词
\b(in_transit|completed|pending|draft|cancelled|active|revoked)\b
// 短 id 尾巴
…[0-9a-f]{6}\b
// 旧外壳文案
浏览器基线|你好，
```

> 例外：权限设置页的表头必须出现英文动作名（`read` / `read_all` / `view_price` …），因为它是权限点配置视图；用 `/permissions` 路由白名单排除。

### 6.3 按钮动词表（逐字）

| 场景 | 正确 | 错误 |
|---|---|---|
| 新建 | `+ 新建采购单` | `新建` `添加` |
| 导出 | `导出 CSV` | `导出` `下载` |
| 范围 | `只看我的` | `我的` `仅本人` |
| 盘点 | `盘盈单` `盘亏单` | `新建盘盈` |
| 结算 | `生成结算单` | `新建结算单` |
| 密钥 | `新建密钥` | `新建 Token` |

### 6.4 表头用词表（跨页统一）

单号 / 供应商 / 客户 / 加工厂 / 对接公司 / 对接单位 / 物料 / 商品 / 成品 / 数量 / 金额 / 加工费 / 总售价 / 毛利率 / 损耗 / 计价 / 状态 / 负责人 / 日期 / 工号 / 姓名 / 手机号 / 公司 · 岗位 / 批次号 / 公司 / 保管人 / 入库 / 构成 / 已引用 / 在途 / 占用 / 可用 / 库龄 / 低库存预警 / 锁定单价 / 发生时间 / 变动量 / 来源单据 / 经手人 / 盘点单 / 差异 / 说明 / 操作 / 域 / 动作 / 授权范围 / 过期时间 / 最后使用 / 期间 / 时间 / 操作人 / 来源 / 结果 / 公司码 / 名称 / 更新时间 / 规格 / 参考价 / 对接人 / 报价 / 关联单据 / 提成。

## 7. 响应式与折叠

| 宽度 | 行为 |
|---|---|
| ≥1280 | 侧栏 248px 展开；`.g2` 两栏；表格显示全部列 |
| 900–1279 | 侧栏保持；`.g2` 两栏；宽表格（库存 12 列、权限 12 列）在 `.tw` 内横向滚动 |
| <900 | 侧栏折叠为图标条（约 64px）；`.g2` 单列；`.ph` 的 `.acts` 换行到标题下方；chips 换行 |

稿子折叠规则在 `design/v3.0/index.html:369-378`（`nav.fold` / `body.nav-fold`）。快捷键 `[` 切折叠。

---

## 8. 不合格示例集（15 条，注明拦截关卡）

| # | ❌ 错误 | ✅ 正确 | 拦截关 |
|---|---|---|---|
| 1 | 状态片用红底 `.st.bad` 表示「进行中」 | `.st.now` 蓝 `--now` | `ui:colors` |
| 2 | 主按钮 `.btn.pri` 被通用 `.btn` 压成白底 | `.btn.pri` 特异性更高，`--ink` 底 | `ui:colors` + 单测 |
| 3 | 加工单表头写「损耗率」 | 逐字「损耗」 | `ui:parity` |
| 4 | `导出 CSV` 放在标题左边 / `+ 新建` 左边 | 右上 `.acts`：导出在左、新建在右 | `ui:dom` |
| 5 | 盘点页多一行「当前筛选：xxx」 | 工具栏只有 search + chips | `ui:dom` |
| 6 | 工作台两栏变单列 | `.g2` 两栏 | `ui:structure` |
| 7 | 暗色下 `<h1>` 是 `text-slate-900`（黑底黑字） | `color:var(--ink)`，暗色 =`#f1efe8` | `ui:tailwind` + `ui:colors` |
| 8 | 动态里直出 `platform.audit.read` | 「操作日志 · 查看」人话 | 正则黑名单（§6.2）+ 单测 |
| 9 | 页脚写「第 1 批」 | 试点页 `10 条/页` + 页码器 | `ui:parity` |
| 10 | 金额写 `¥155.00` | `¥155`（整数不带小数） | `ui:dom` + 单测 |
| 11 | 待办做成类别级（「待发货 3 笔」） | 单据级（单号 + 客户 + 「去发货 →」） | `ui:dom` |
| 12 | 公司列显示 `…000002`（uuid 尾号） | 显示公司名 | `ui:dom` + 正则黑名单 |
| 13 | 库存流水显示「金额」列 | 无金额列（6 列） | `ui:parity` |
| 14 | 客户档案显示「价目 / 历史销售」列 | 只有 编号/名称/对接人 | `ui:parity` |
| 15 | 销售状态筛选传 `status=in_transit` | `status=已发货`（中文枚举） | 集成测试 |

---

## 验收标准（对照 #512）

1. ✅ 22 页块顺序清单齐全（§2），每块可在稿子找到行号（§2 表 L 列）。
2. ✅ 第 3 节尺寸表逐个对得上令牌（不手写新数值；颜色由 `ui:colors` 覆盖）。
3. ✅ 第 8 节 ≥12 条（实为 15 条），每条注明拦截关。
4. ✅ 负责人可据 §2 + §4 写出 `ui:dom` 断言（DOM 序列 + data-state 取值均为可比对结构）。

## 实现注意

- 行号来自 2026-11-30 的稿子，实现改动后行号会漂；**以块类名与 DOM 序列为准**，行号仅供定位。
- §2.4 空态文案逐字来自稿子 `EMPTY` 字典，改一个字即破坏文案一致性。
- 本规范与 `design/v3.0/复刻规范.md` 分工：那份给「照着复刻 80%」的完整说明（含组件 CSS、代码骨架），这份给「可被机器断言」的断言基准（块序列、逐字表、黑名单）。**冲突时以 `design/v3.0/index.html` 为真源。**

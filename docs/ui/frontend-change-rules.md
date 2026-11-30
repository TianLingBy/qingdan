# 前端改造规范边界（v3.0 · 2026-11-29 修订：加双截图 + 六问 + 主动询问）

> 负责人裁定（2026-11-24 17:20）：**实现目标改为新 UI v3.0**（`design/v3.0/`），原「逐页套 v0.13」的表述作废。
> 后端仍**完全冻结**（`docs/BACKEND-FROZEN.md` 第七节，CI `backend-frozen` 直接红），前端不改 IA、不新增页面、不要求新后端能力。
> 这份文件是派活与验收的唯一口径，issue 里只引用它，不重复抄。
>
> 设计侧三份必读（都在 `design/v3.0/`）：
> - `index.html` —— 稿子本体（单文件、零构建，22 页 + 登录 + 入企 + 打印客户联 + 亮暗双模）
> - `四态与组件对照-给repo.md` —— 四态 DOM 写法、分页、图标、已知差异
> - `后端对齐清单.md` —— 25 域 × **11** 动作、cap 真名、后端没有的按钮

## 一、你改什么、不改什么

| 路径 | 权限 | 说明 |
| --- | --- | --- |
| `apps/web/src/pages/**` | **可以改** | 本次主体：页面结构、状态、文案、样式 |
| `apps/web/src/components/**` | **可以改** | 公共组件、页面内子组件、图标 |
| `apps/web/src/styles/**`、Tailwind 配置 | **可以改** | 允许新增 `app-v30.css`（把 `design/v3.0/index.html` 的样式成体系搬进来），禁止新建第二套令牌体系 |
| `apps/web/src/lib/**`（除 `api.ts` 的接口签名） | 可以改 | 纯前端工具 |
| `apps/web/**/*.test.tsx` | **必须改** | 改页面就要让测试跟着绿，不许删断言 |
| `apps/api/**`、`packages/contracts/**`、`apps/api/migrations/**`、`docs/api/openapi.yaml`、`apps/cli/**`、`apps/mcp/**` | **不许碰** | 后端已完全冻结，CI `backend-frozen` 直接红 |
| `design/v3.0/**` | 只读 | 稿子是验收基准，不许为了让代码过而改稿 |
| `docs/api/feature-matrix.md` | 不许手改 | 生成物，`node tools/gen-feature-matrix.mjs` 重生成 |
| `docs/**` 其它 | 可以改 | 页面说明、UI 记录随 PR 一起提 |

改页面时**不重写 IA**：`apps/web/src/router/routes.ts` 与 `docs/prototype-v0.md` §2 已锁死 22 页与路径，不新增页面、不改 path、不合并分栏。

## 二、22 页清单（就是 `routes.ts` 那 22 条，不多不少）

| # | 页面 | path | 现状文件 |
| --- | --- | --- | --- |
| 1 | 登录 / 入企 | `/login` | `pages/auth/` |
| 2 | 工作台 | `/workbench` | `pages/workbench/WorkbenchPage.tsx` |
| 3 | 采购单 A | `/purchase-orders` | `pages/purchase/PurchaseOrdersPage.tsx` |
| 4 | 加工单 B | `/processing-orders` | `pages/processing/ProcessingOrdersPage.tsx` |
| 5 | 销售单 E | `/sales-orders` | `pages/sales/SalesOrdersPage.tsx` |
| 6 | 内部交易单 N | `/internal-trades` | `pages/internal-trades/InternalTradeOrdersPage.tsx` |
| 7 | 结算单 C | `/settlements` | `pages/settlements/SettlementsPage.tsx` |
| 8 | 冲正单据 R/S/I | `/reversals` | `pages/reversals/*Panel.tsx` |
| 9–12 | 商品 / 客户 / 供应商 / 加工厂 | `/products` `/customers` `/suppliers` `/processors` | `pages/masterdata/MasterdataPage.tsx` |
| 13 | 库存数量 | `/inventory` | `pages/inventory/` |
| 14 | 库存流水 | `/inventory-flows` | 同上 |
| 15 | 盘点 | `/stocktakes` | `pages/reversals/StocktakesPanel.tsx` |
| 16 | 员工 | `/employees` | `pages/employees/EmployeesPage.tsx` |
| 17 | 权限设置 | `/permissions` | `pages/permissions/PermissionsPage.tsx` |
| 18 | 公司管理 | `/companies` | `pages/companies/CompaniesPage.tsx` |
| 19 | 业务全流程图 | `/flow` | 现有页 |
| 20 | 利润报表 | `/profit-report` | 现有页 |
| 21 | 操作日志 | `/audit-logs` | `pages/audit/AuditLogsPage.tsx` |
| 22 | API 与集成 | `/api-integration` | `pages/api-integration/ApiIntegrationPage.tsx` |

## 三、样式规则（怎么算「照 v3.0 做完了」）

1. **视觉以 `design/v3.0/index.html` 为准**：布局、间距、字号、颜色、圆角、亮暗双模逐页对上。稿子不是参考意见，是验收基准。
2. **样式落地方式**：页面只引类名，样式全部来自两份全局样式表（**已由负责人补齐，页面 PR 里不要再改样式表**）：
   - `apps/web/src/styles/tokens-v30.css`（2026-11-28 用户拍板「一切按视觉稿来」）：把 `design/v3.0/index.html` 的**配色令牌整套**搬进来（米白底 `#f5f4f0` / 纯白卡 / 橙红主色 `#dc4a26` / 在途紫 / 可用绿 / 告警橙 / 危险红），并把 v0.13 的变量名桥接到同一套值 —— 全站配色跟稿子一致，页面里**不许再出现自己的颜色字面量**。
   - `apps/web/src/styles/app-v30.css`：v3.0 组件层。**与 v0.13 同名但形状不同的类已按稿子重写**：`.card`、`.card-h`、`.seg`（浅胶囊底 + 白实心选中）、`.search`、`.note`、`.tag`、`.chips`、`.st`（含 `.now/.transit/.ok/.warn/.bad/.low/.idle`）、`.st-*`（表格内四态块）、`.state`、`.sk`、`.btn` 家族（36px 高、10px 圆角、主按钮纯黑）、`table / thead th / tbody td`（行高 50px、表头 12px 浅底左对齐）、`.pager`、`.r-row`、`tr.click`、侧栏 `.nav`。稿子独有的 `list-card`、`.tf`、`.tw`、`lg-*`、`ent-*` 也在这里。
   - 用类名就对了：**不要再引 `chip` / `pill` / `time-seg` / `wh` 这些 v0.13 专用类**（它们仍是 999px 胶囊 + 玻璃渐变，与稿子不符）。
   - 禁止：行内 `style=`、在页面里新建 CSS 变量、新引 UI 库 / 图标库 / CSS-in-JS。
3. **图标**：稿子里共 **23 枚**图标（`四态与组件对照-给repo.md` §五：`pg-first`/`pg-prev`/`pg-next`/`pg-last`/`clock`/`trend`/`trash`/`pencil`/`key`/`shield`/`refresh`/`calendar`/`filter`/`arrow-in`/`arrow-out`/`adjust`/`ticket`/`check`/`undo`/`copy`/`star`/`pin`/`split`）按现有 `viewBox="0 0 24 24"`、`stroke=currentColor`、`stroke-width=1.6`、默认 18px 的规范进图标组件，不许引图标库。
4. **主题默认值**：`apps/web/src/main.tsx` 已写 `document.documentElement.dataset.mode = 'light'`（令牌层 `:root` 默认是暗色，浅色只在 `html[data-mode="light"]` 下）。**页面里不要再各自设置 `data-mode`**，将来接主题开关时只改这一处；也不要在页面上写暗色专用样式。`tokens-v30.css` 跟随同一开关，两套主题都已在里面配好。

## 四、四态与权限态（硬性）

1. **四态取值 = `filled` / `empty` / `loading` / `error`**（不是 `ok`）。状态从 `apps/web/src/lib/list-state.ts` 的 `resolveListState({ isPending, hasError, isEmpty })` 来，优先级 loading → error → empty → filled。
2. **四分支常驻 DOM，切换只改属性**，不许 JS 条件渲染：
   - 列表页：`data-state` 挂 `<tbody>`，数据行 `className="r-row"`，三个占位行 `className="st-tr st-empty|st-loading|st-error"`（写法见 `design/v3.0/四态与组件对照-给repo.md` §一.1）。好处：表头不消失、列宽不塌。
   - 面板页：`data-state` 挂容器，四个分支 `<div className="st-block st-filled|st-empty|st-loading|st-error">`。
   - 登录表单：`<form data-state="idle|loading|error">`，`.lg-alert` 只在 error 分支显示。
3. **权限三态**用 `allows(scope, domain, action)` 判定（`apps/web/src/lib/access.ts`）：
   - 有权限：可点，`title="执行「X」· 需要 <domain>.<action> 权限"`
   - 无权限：`disabled` + `title="需要 <domain>.<action> 权限"`
   - 状态不允许：`disabled` + 写明原因
   - 不该看的整块：不渲染
4. **绝不按职位判权**（不写 `role === 'finance'`、`isManager`、`isAdmin`）。只有 scope。
5. **cap 名字一律以 `packages/contracts/src/domains.ts` 为准**（25 域 × **11** 动作：`read` `read_all` `create` `update` `approve` `ship` `delete` `merge` `view_price` `view_handler` `export`）。设计稿里沿用的早期写法（`purchase_order.ship`、`apikey.create`、`reversal.create`、`inventory.adjust`…）**一律改成契约真名**（`purchase.ship`、`api_integration.create`、`customer_return.create`、`inventory_qty.update`…）。逐条对照表见 `design/v3.0/后端对齐清单.md` §二。
6. **没看价权限时后端根本不返回 `totalAmount` 键**，界面显示占位「—」，不许用 `0` 顶替。
7. **工作台版式：完全照 v3.0 稿子做，不保留入口卡片区**（2026-11-24 负责人拍板，替代 2026-11-20 的「入口卡片矩阵」写法）：
   - 版式照 `design/v3.0/index.html` 的 `PG.workbench` 五块：顶部 KPI 区（4 张卡）→ 待办事项 → 主业务链路（A→B→E→C 直达）→ 近 6 个月毛利趋势 → 最近动态（审计日志前 5 条）。
   - **KPI 与链路卡片一律按权限「整块不渲染」，不留「—」「已脱敏」这类占位**：无 `sales.read` 不显示「本月销售总额」「在途/待签收」；**无 `view_price` 时销售额卡整块不显示**（不是显示脱敏文案）；无 `inventory_qty.read` 不显示「可用库存」；无 `profit_report.read` 不显示「综合毛利率」与趋势图；无 `audit_log.read` 不显示「最近动态」。四张 KPI 全无权限时，该行整个 `<div class="kpis">` 不渲染。
   - 待办走真接口 `GET /api/v1/todos`（`workbench.todos.read`），空态照稿子「全部处理完了」走 `data-state="empty"`。
   - 老 `apps/web/src/pages/workbench/WorkbenchPage.tsx` 的入口卡片区（`servedEntries()` 渲染那块）在本页删除；`apps/web/src/lib/access.ts` 的 `servedEntries()` 保留（其他地方仍可用），但工作台不再调用。

## 五、能调什么接口

1. 只用 `docs/api/feature-matrix.md` 里的 152 个端点（含每个端点的权限动作与 `If-Match`）。**不许新增后端接口、不许改契约。**
2. 「后端没有、不许画」清单是硬边界：销售单审批环节、任何物理删除单据、批量操作、附件上传、打印 PDF、除 `profit_report` / `commission` 外的统计图表。稿子已按这条改过（盘点删除只在待审批态且属 `stocktake.delete` 真端点；密钥没有「重发」；日志没有「导出」）。
3. 列表/导出的 `?scope=mine|all` 已由后端实现，前端只接线；没有 `read_all` 权限时不显示「看谁的」开关。
4. **写端点带乐观锁**：前端从上次 GET 的响应头取 etag，写请求带 `If-Match`。
5. 分页参数是后端真名 `page` + `pageSize`；「共 N 条 · 合计」按全部筛选结果算，不是当前页；`filled` 之外隐藏分页控件。
6. 那 22 个「后端就绪、前端没接」的端点**不在本次范围**（见 #425）。

## 六、验收口径（每页合并前必须过）

```powershell
pnpm -C apps/web exec tsc --noEmit                      # 类型干净
pnpm -C apps/web exec vitest run <本页测试文件>          # 至少本页测试绿
pnpm -r build                                           # 五包构建过
```

- 一页一个 PR（或一组一个 PR），标题 `feat(web): <页面名> 按 v3.0 实现`。
- PR 正文必带 `Blocked by:` 与 `Blocks:` 两行（CI `fields` 检查），并附**改前 / 改后截图**（亮暗双模至少各一张）。
- 改文案的，同步改测试里的断言字符串；**不许为了让测试过而删断言或放宽 `toBe`**。
- 页面新增的交互只要不是「纯视觉」，就必须留下一个测试断言（要么 vitest，要么在 PR 里说明为什么测不到）。

## 七、禁止清单（踩了要回滚）

- 碰后端冻结清单（CI 会红，且不接受「我只是顺手改一行」）。
- 新增页面、改路由 path、把分栏拆成独立页。
- 引入新依赖 / 新 UI 库 / 图标库 / CSS-in-JS。
- 在页面里硬编码公司 id、员工 id、`preset_key`。
- 用稿子里的自造 cap 名（`purchase_order.*`、`apikey.*`、`reversal.*`）。
- 把 mock 数据、`console.log`、调试用的假按钮留在提交里。
- 改公共组件的默认行为而不检查所有调用方（`components/**` 被 20+ 页面引用）。
- 为配合代码去改 `design/v3.0/**`。

## 八、分批顺序（按这个来，别跳）

**第 0 步（前置，单独一个 PR）——✅ 已完成**：v3.0 样式在 `apps/web/src/styles/app-v30.css`（586 行，`index.css` 已 `@import`），图标在 `apps/web/src/components/icons/Icon.tsx`（**23 枚**，`<Icon name="pg-next" />`），由 #443 / PR #446 于 2026-11-24 合入（`98e351d`）。各批直接引用，不要再各写一套。

1. **单据 5 页 + 冲正页**（`/purchase-orders`、`/processing-orders`、`/sales-orders`、`/internal-trades`、`/settlements`、`/reversals`）—— #431
2. **主数据 4 页 + 员工页**（`/products` `/customers` `/suppliers` `/processors`、`/employees`）—— #432
3. **库存 3 页**（`/inventory`、`/inventory-flows`、`/stocktakes`）—— #433
4. **设置组 6 页**（`/permissions`、`/companies`、`/api-integration`、`/flow`、`/profit-report`、`/audit-logs`）—— #434
5. **登录 / 工作台**（`/login`、`/workbench`）—— #435，最后做，收前面所有组件的成果

## 九、重做验收三道关（2026-11-26 负责人裁定，全部页面退回重做）

**背景**：第一批交付里「骨架像、细节全跑偏」——标题文案自己写、工具栏筛选项自己加、表头少列/换名、行内按钮自己塞。原因是各人「照着样子重写了一遍」，没有照抄稿子。所以从本轮起，任何一页都必须按下面三道关走，缺一关打回。

### 第 1 关：机器验收（自动化，必须绿）

```bash
pnpm ui:parity            # 全量
node tools/ui-parity/check.mjs 采购单   # 只查某一页
```

- 它把 `design/v3.0/index.html` 每页的**标题 + 表头 + 状态筛选项**当锚点（`tools/ui-parity/anchors.json`），逐条到对应 `apps/web/src/pages/**` 里找。找不到就红。
- CI job `ui-parity` 会在 PR 上跑同一份脚本；红了不许合。
- **改页面，不要改脚本或 anchors**；确属稿子改了，先找负责人重导锚点。

### 第 2 关：代码一致性自查（自己看，别靠别人）

对照 `design/v3.0/index.html` 的那一页，逐块核对 JSX 与稿子的 DOM：

- 标题区块（大标题 + 一行说明，文案一字不改）
- 右上按钮（顺序、主次、文案）
- 工具栏（搜索框 → 状态统计片 → 右侧分段控件 + 下拉，顺序不许换）
- 表头列（数量、顺序、名称与稿子完全一致，不许自己加列、改名）
- 行内交互（稿子里点行进详情就点行，不许自己塞「编辑/取消」小按钮）
- 页脚（合计文案 + 分页器）
- 四态（`data-state`）、权限态（`disabled` + `title="需要 <domain>.<action> 权限"`）

### 第 3 关：人工双页对比（PR 里必须贴图）

**必须把稿子和自己做的页面同时调出来，逐块对照，两张截图都贴进 PR 正文**：

1. **稿子那张**：浏览器打开 `design/v3.0/index.html`（单文件自包含，双击即可），切到对应页面截图
2. **实现那张**：`pnpm -C apps/web dev` 或部署地址，登录后切到同一页截图
3. **两张图必须同宽、同身份、同分段**：视口宽度一律 **1440**；用同一岗位身份登录（老板或该页实际使用者）；页面比一屏长就**各截两屏**并标「第 1 屏 / 第 2 屏」。不许一张全页长图、一张只截可见区，那样没法逐块对位。
4. PR 正文写「**设计稿 / 实现**」两张（或四张）图 + 逐条回答第十一节那 6 问；有意的差异必须点名，并写清「为什么」与「谁放行」。

> 只贴自己页面的截图 = 不算验收；没有稿子那张图，一律打回。
> 图不是装饰，是**证据**：图里能看出来的位置、栏数、颜色，比任何文字说明都硬。稿子是本仓库里的 `design/v3.0/index.html`，跑一遍就能截，没有"打不开"这种理由。

三道关都过了才请求 review。负责人 review 时会照着这三条复验，对不上直接退回。

## 十、审核链路（2026-11-26 负责人裁定：设计稿一致性由设计 owner 先审）

提交顺序是**固定的两步**，不许跳：

1. **第 1 步 — 设计稿一致性审核（先审）**：PR 开好后在描述里 `@Meow-Yay` 并写「请审核与 `design/v3.0/index.html` 的差异」。由设计规范 owner 何永上（`Meow-Yay`）逐页验收：结构、文案、间距、交互是否与稿子一致；**允许他现场判断「这是部分小改动」并放行**（例如某个筛选在演示库无数据、少一个不影响结构的演示按钮），但放行必须在 PR 评论里写清楚放行了哪一条、为什么。
2. **第 2 步 — 负责人终验**：何永上在他那条评论里给「设计一致性：通过」后，才轮到负责人终验（复跑三道关 + 合并）。没有他那条「通过」，负责人不进入终验。

配套规则：

- 何永上审的是**稿子一致性**，不是后端正确性、不是测试覆盖率——那两项仍由负责人把关。
- 一页一 PR 仍然适用；一个 PR 里混了多页会让他的验收没法逐页勾，直接退回拆分。
- 他要求改的地方，改完在本页 PR 里追加一条评论说明改了什么，不要静默 force-push 后就说「改好了」。
- 何永上自己负责的页面（第五批登录 / 工作台）不适用本链路的第一步，直接进负责人终验。

## 十一、双截图 + 六问 + 主动询问（2026-11-29 负责人裁定，全体成员无例外）

**为什么加这一节**：2026-11-29 负责人自己调出任一页（工作台）与稿子同宽对比，发现「机器验收 PASS、PR 里也贴了图」，但**整页版式、四卡名称、右栏位置、动态文案全不对**，颜色与稿子也不是一套。根因不是没人贴图，而是：① 贴的图是"自己改前 / 自己改后 / 稿子"三张，稿子那张常被裁成一角，位置和栏数根本对不上；② 没有人**当面问过作者**「你跟稿子一模一样吗」，作者答"贴了图"就算交差。

### 11.1 两张图（硬性，缺一即退）

- **图 A**：`design/v3.0/index.html` 对应页，1440 宽。
- **图 B**：实现页，1440 宽，同岗位身份。
- 长页各截两屏，标注「第 1 屏 / 第 2 屏」，A、B 分段位置要一致。
- 图放 PR 正文（或提交进 `docs/ui/parity/<页面>/`），**不接受"我本地看过"**。

### 11.2 六问（作者在 PR 正文逐条答，一条不许空）

对着 A、B 两张图回答，每条只写「一致」或「不一致 + 差在哪 + 为什么 + 谁放行」：

1. **标题与副标题**：文字是否逐字一致（多一个字也算不一致）？
2. **四卡 / 表头 / 列**：数量、顺序、名称、括注（如「E 单」「D94」）是否一致？
3. **右上按钮组**：有哪些按钮、左右顺序、主次色是否一致？
4. **工具栏**：搜索框 → 状态片 → 右侧分段控件 / 下拉，顺序与内容是否一致？
5. **整页版式**：单列还是「主列 + 右栏」？区块上下顺序是否一致？
6. **颜色与字号**：是否只用 `apps/web/src/styles/tokens-v30.css` 的语义变量（`--surface`/`--line`/`--ink`/`--accent`/`--now`/`--transit`/`--ok`/`--warn`/`--bad`），有没有自造色、行内 style、把 v0.13 的苔绿带进来？

### 11.3 审核者必须主动问（固定话术）

PR 到手后，审核者（何永上做设计一致性时、负责人终验时）**必须**在 PR 里发这一句，不许省略：

> 你贴的两张图我看过了。**除了你在六问里标出的例外，实现页跟设计稿是一模一样吗？** 请逐条回答六问，一条都不许空着。

- 作者不回答 → 视为未交付，直接打回。
- 作者答「一致」但图里明显不一致 → 按「虚假交付」处理，整批退回，并在 #444 记录。
- 「例外」只能由何永上在评论里明确放行并写原因；负责人不得自行放行视觉差异。

### 11.4 已知会被打回的典型（2026-11-29 工作台实测）

- 四卡名称自己起（「待我处理 / 待签收 / 本月已结算 / 本月毛利」≠ 稿子「本月销售总额 / 在途、待签收 / 可用库存 / 综合毛利率」）。
- 稿子是「主列 + 右栏」，实现堆成单列。
- 稿子有柱状图，实现写成六行文字。
- 稿子「最近动态」是人话（`ERP 同步 · inventory_qty.read`、`王倩 · sales.approve`），实现裸显示 `platform.audit.read`。
- 外壳（侧栏图标 / 公司切换 / 面包屑 / `Ctrl K` 搜索 / 明暗切换 / 底部用户卡）没做，却以为"页面做完了"。

### 11.5 机器关卡怎么跑（八关）

前六关在 CI 里自动跑，第 7、8 关需要一份可访问的部署与登录态（CI 未配置时打印 SKIP 并 exit 0，**SKIP 不等于 PASS**）。

- `pnpm ui:parity`：文字锚点（标题 / 表头 / 筛选项 / 分段控件）——只保证"该有的字都有"。
- `pnpm ui:structure`：结构签名（该页在稿子里实际用到的类名）——保证"该有的块都在"，`baseline` 是已知缺口棘轮，只许降不许升。
- `pnpm ui:colors`：颜色断言——亮/暗两模式下 `--bg`/`--surface`/`--ink`/`--accent` 等令牌**真正生效**的值必须等于稿子（防"值写对了但被别人特异性压掉"）。
- `pnpm ui:tailwind`：Tailwind 死色——`apps/web/src/**` 里不许出现 `text-slate-900` / `bg-white` 这类调色板工具类。外壳（`AppLayout.tsx`、`SidebarNav.tsx`）与已验收页是 `enforce`（必须 0 处），其余文件记 `baseline` 棘轮。**暗色下文字看不见就是这条被漏掉的后果**。
- `pnpm ui:verbatim`：`app-v30.css` 必须仍是稿子 `<style>` 的逐字副本（手改一个数值就红）。
- `pnpm ui:component-only`：页面/外壳里不许出现设计稿原语类名（`chip`/`card`/`btn`/…）与行内颜色，必须改用组件；存量记棘轮。**组件库 `apps/web/src/ui/` 落地前（#510）只告警不拦截** —— 那段时间照稿子搬 DOM 必然要写这些类名，硬拦会挡住唯一正确的做法；`ui/` 目录一出现，本关自动转硬拦。
- `pnpm ui:dom`：**DOM 结构序列**，容差 0——比标签、class 集合、角色、文字叶子，专抓"多一行、少一块、顺序错"。
- `pnpm ui:pixel`：**像素**，基线只从设计稿生成（应用截图永不生成基线），阈值 0.1%；噪声 >0.03% 的页面给动效区加 `data-ui-mask`，不许抬阈值。

本地跑第 7、8 关：

```powershell
python -m http.server 8781 --directory design/v3.0     # 稿子静态服务
node tools/ui-parity/login.mjs --phone 10000000001 --code 000000
pnpm ui:dom --only stocktakes
pnpm ui:pixel --only stocktakes
```

每轮的全站实测汇总在 `docs/ui/parity-reports/<日期>.md`（逐场景明细 `docs/ui/parity-reports/dom/`，用 `node tools/ui-parity/summarize.mjs` 生成）。

八关都过只代表"机器能证明的一样"，第 10 关（两张图 + 六问 + 何永上首审）仍然必须做。事故记录见 `docs/postmortem-2026-11-29-ui-parity.md`，方案见 `docs/ui/parity-plan.md`，决策见 `docs/decisions.md` D107。

---

## 十二、照搬设计稿的代码（2026-11-29 负责人裁定，取代一切"参考一下"的写法）

> 负责人原话：「现在要他们直接照搬设计稿代码来」。

稿子是**单文件自包含**的（`design/v3.0/index.html`，无外链 CSS/JS，双击就能开），
所以"照搬"是**确定的动作**，不是理解后再创作：

1. **打开稿子，按 `docs/ui/v3.0-copy-index.md` 的行号定位你这一页**，整段复制 DOM 与类名。
2. **只允许改三处**：数据源（稿子的内存数组 → 接口数据）、事件（`data-go`/`data-open`/`data-act`
   → React handler）、图标（`<svg><use href="#i-x"/></svg>` → `<Icon name="x" />`，
   58 枚已全量在 `apps/web/src/components/icons/Icon.tsx`）。
3. **逐字保留**：`class` 名、嵌套层级、`style="--c:var(--warn)"` 这类设计变量、
   全部文案（含 `·`、全角括号、`D5`/`D94` 这类口径编号）、`data-*` 属性。
4. **禁止**：自造类名（`wb-*`、`*-box`）、Tailwind 调色板/间距类、行内 `style="color:#333"`、
   改版式顺序、以"更好看"为由的微调。要改设计先提 issue，由何永上裁定并**同步改稿子**。
5. **必现类名是硬指标**：`tools/ui-parity/structure.json` 里每页的 `required` 就是"照搬后自然带上"的类名，
   `pnpm ui:structure` 少一个就红（第 2 关）。自己发明类名 → 必红。
6. 稿子里确实没有、但后端有数据必须显示的新块：先把样式加进 `apps/web/src/styles/app-v30.css`，
   在 PR 里写明「稿子 Lxxxx 无此块，补偿原因 + 参照稿子哪一块的类名」，由何永上确认后才能用。

**判据只有一条**：这段结构/类名/文案，稿子里是什么？复制过来，改数据。
不是"参考一下"，不是"按理解实现"。历史事故 INC-2026-11-29-01 的根源就是"按理解重写"。

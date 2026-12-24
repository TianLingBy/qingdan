# 员工端权限专项独立审计（2026-12-24，pilot-business-fixes-1224 批次）

范围：`packages/contracts/src/domains.ts` 的 11 个动作（`read/read_all/create/update/approve/ship/delete/merge/view_price/view_handler/export`）在员工端业务模块的契约、API 用例与页面展示/执行一致性。仅审计合成租户/员工与只读源码；未修改真实权限、未按岗位名判定、未新增权限点。

## 1. 结论与发现

- 契约动作 ↔ API 路由闸门：`apps/api/src/platform/http/route-scope.test.ts` 4/4 通过；`apps/api/src/platform/authz/service.test.ts` 11/11 通过。
- 合成 API 场景：`apps/api/src/modules/platform/permission-synthetic.test.ts` 12/12 通过（PGlite + 真实 `buildApp` HTTP；1 owner + 6 员工、两公司、另一租户；个人/岗位/撤销/跨公司/独立动作）。
- 发现并修复 **本批次权限审计缺陷**：后端 D106（`requireScopeOrHandler`）对采购 A / 加工 B / 销售 E 的经手人本人也放行 `update/delete/approve/ship`，但前端详情面板只按显式 scope 置灰，且 `handler-mask.ts` 在没有 `view_handler` 时把 `handlerId` 一起置 null，导致经手人本人在页面上无法识别自己的单、按钮永远点不动。
  - 修复：`apps/api/src/platform/authz/handler-mask.ts` 对经手人本人保留自己的 `handlerId`（不暴露他人 id，不改变任何授权闸门）；`PurchaseOrdersPage`、`SalesOrdersPage`、`ProcessingOrdersPage` 详情面板按动作各自计算 `scope || isOwnOrder`，与后端逐动作 D106 对齐。
  - 边界：销售单「追加收款/退款」后端 `sales-receipts` 只认显式 `sales.update`，前端保持 `canAdd={canUpdate}`（不跟随经手人例外放大）；销售单扫码收款仍只认 `payment.create`；加工单编辑仍需 `processing.view_price`（隐藏费用不可改单）。
  - 内部交易 N 单（本批次 ⑦）：`DetailPanel` 每个动作各自 `canX || isOwnOrder`；`ship` 与撤销发货只归 `internal_trade.ship`，不借 `update`。
- 未发现需要放宽服务端规则的其他展示/执行不一致。

## 2. 业务模块动作覆盖矩阵

| 模块 / 页面 | 契约动作（domain.action） | API 闸门（用例/测试覆盖） | 前端展示与执行 | 结果 |
| --- | --- | --- | --- | --- |
| 采购单 A `purchase-orders` | `read/read_all/create/update/approve/ship/delete/export` + `view_price/view_handler` | `purchase-orders.ts` 逐动作 `requireScope` / `requireScopeOrHandler`；导出 `view_handler` 列；`route-scope.test.ts`、`permission-synthetic`、`export-http.test.ts` | 列表范围按 `read_all`；新建 `create`；编辑 `update||own`；发货/撤销 `ship||own`；到货/完成 `approve||own`；取消 `delete||own`；导出 `export`；金额 `view_price`；经手人 `handlerId` 仅 `view_handler` 或本人 | 一致（本次补 D106 本人） |
| 加工单 B `processing-orders` | `read/read_all/create/update/approve/ship/delete` + `view_price/view_handler` | `processing-orders.ts` `requireScopeOrHandler`；无导出端点；`route-scope.test.ts`、`permission-synthetic` | 逐动作同后端；无 `export` 假按钮；隐藏加工费时 `view_price` 遮罩，编辑也按现有 `editBlockedText` 要求 `view_price`；打印 `read` | 一致（本次补 D106 本人） |
| 销售单 E `sales-orders` | `read/read_all/create/update/approve/ship/delete/export` + `view_price/view_handler`；`payment.create` | `sales-orders.ts`、`sales-receipts.ts`、`payment`；`sales-orders-http.test.ts`、`permission-synthetic` | 逐动作 `scope||own`（收据追加例外保持显式 `sales.update`）；扫描收款 `payment.create`；导出 `export`；金额 `view_price`；经手人 `view_handler` 或本人 | 一致（本次补 D106 本人） |
| 内部交易 N `internal-trades` | `read/read_all/create/update/approve/ship/delete` + `view_price/view_handler` | `internal-trade-orders.ts` 每动作 `requireScopeOrHandler`；`read_all` 列表与详情；`route-scope.test.ts` | `DetailPanel` `canX||isOwnOrder`；`ship`/撤销只认 `ship`（不借 `update`）；`approve` 到货确认；公司/状态边界由页面过滤与后端校验 | 一致（⑦ 已修；本次补本人 id 可见） |
| 结算单 C `settlements` | `read/approve` + `read_all/view_price`；提成 `commission.read/create/delete` | `settlement-orders.ts`；`route-scope.test.ts` | 页面 `settlement` / `commission` 分域；确认/反确认 `approve`；提成新建/删除 `commission.create/delete`；金额 `view_price` | 一致 |
| 冲正 R/S/I `reversals` | `customer_return.create/approve/read`；`supplier_return.create/approve/delete/read`；`stocktake.create/delete/approve/read` | 各自 usecase `requireScope`；`route-scope.test.ts` | 三分栏按域显隐；客户退货完成 `approve`、供应商退货取消 `delete`、盘点增减 `create/delete`、审批 `approve`；金额 `view_price` 遮罩；含 ⑩ 搜索分页 | 一致 |
| 主数据（商品/客户/供应商/加工厂/去重） | `read/create/update/delete/merge`；商品/客户等 `view_price`（按契约） | `masterdata/usecases/*`、`contacts.ts` 动态 kind；去重 `read/merge` | 页面按 `allows(scope, domain, action)` 控制新建/编辑/删除/合并；去重按 pair.kind 判 `merge`；金额/报价按 `view_price`/`create` | 一致 |
| 库存数量 `inventory` | `inventory_qty.read/update/approve/export` + `view_price` | `inventory/usecases/*`；`permission-synthetic`（`view_price` / `export` 独立） | 列表 `read`；导出 `export`；成本调整按 `update`/`approve`；价格 `view_price`；告警查询复用同页权限 | 一致 |
| 库存流水 `inventory-flows` | `inventory_flow.read/export` + 来源域 `read` | `inventory-flows` usecase / `route-scope.test.ts` | 页面按 `inventory_flow.read`；导出 `export`；来源单据筛选按各自域 `read` | 一致 |
| 盘点页 `stocktakes` | `stocktake.create/delete/approve/read`；`stocktake_page` 入口 | `stocktakes` / `reversals` usecase | 入口 `stocktake_page` 或 `stocktake.read`；增减/审批动作按域 | 一致 |
| 员工 / 权限设置 | `employee.read/create/update/delete`；`permission.read/create/update/delete` | 权限 API 用例与 `permission-synthetic` / `permission-night-pg` | 员工页只读按 `employee.read`；权限面板读 `permission.read`、写 `permission.update`；只读/无读/危险写分别处理；不改岗位名 | 一致 |
| 公司 / 利润报表 / 操作日志 / API 与集成 / 工作台 | `company.read/create/update`；`profit_report.read`；`audit.read`；`api_integration.read/create/update/delete`；`workbench.read` | 对应 usecase；`route-scope.test.ts` | 页面入口按域 `read`；利润/工作台金额 `view_price`；权限入口按 scope 显隐 | 一致 |
| 业务全流程图 / 登录 / 设置中心 | 公共页不额外要求业务 scope；个人自助按本人 | `route-scope.test.ts` EXEMPT 列表注明本人/认证端点 | 入口按各自作用域；不替代后端校验 | 一致 |

## 3. 合成场景覆盖（1 owner + 6 员工）

- 合成 fixture：租户 T1 1 位 owner + E1–E6 六位零授权员工（两公司、三岗位模板），另建 T2 员工用于跨租户；全部姓名、手机号、公司、商品、批次为合成占位数据。
- 初始：owner 仅业务域全权且不含开发者域；六个员工 scope 为空、只见各自公司、入口按 scope；员工不可读/写权限覆盖（403）。
- 自己/他人：`permission-synthetic` 中 E5 作为某采购单经手人、E6 为他人；E6 仅 `purchase.update` 时 ship 403，改为仅 `purchase.ship` 时 ship 200；本次 `handler-mask.test.ts` 校验无 `view_handler` 时本人 id 可见、他人 id 为 null。
- 多公司：员工列表按 `companyIds` 收窄；owner 可按公司筛选；跨公司写操作被拒；页面公司切换重置由本批次 ⑧ 测试覆盖。
- 按人 / 按岗变更：个人覆盖 `granted=true/false`、岗位模板授权/改名不波及他人；岗位模板变更后同一会话 `/auth/me` 即时重算。
- 同会话授予/撤销：`permission-night-pg.mjs` 的同一 Cookie 会话在授权后立即可读、撤销后立即清空；本次已在真实 PG18 专用库 `qingdan_perm_night` 通过 104 项检查（见 §4）。
- 看价 / 经手人 / 导出 / 发货区分：`view_price` 不放大为 `read`、`export` 不放大为 `read/view_price`、`purchase.view_handler` 仅控制经办人列（导出空列）、`purchase.ship` 不是 `update`；本次 D106 UI 测试覆盖采购/销售/加工经手人本人无显式权限仍可按动作推进，且销售收据不随本人例外放大。

## 4. 自动化证据

| 命令 | 结果 |
| --- | --- |
| `pnpm -C apps/api exec vitest run src/platform/http/route-scope.test.ts src/platform/authz/service.test.ts` | 15 passed（2 files） |
| `pnpm -C apps/api exec vitest run src/modules/platform/permission-synthetic.test.ts` | 12 passed |
| `pnpm -C apps/api exec vitest run src/platform/authz/handler-mask.test.ts` | 2 passed |
| `pnpm -C apps/web exec vitest run src/pages/purchase/PurchaseOrdersPage.test.tsx src/pages/sales/SalesOrdersPage.test.tsx src/pages/processing/ProcessingOrdersPage.test.tsx src/pages/internal-trades/InternalTradeOrdersPage.test.tsx` | 164 passed（4 files；含新增 D106 本人/非本人用例） |
| `node tests/permission-access.e2e.mjs`（`CHROMIUM_PATH=msedge`） | `{"ok":true,...}` |
| `node tests/permission-override.e2e.mjs` / `permissions-matrix.e2e.mjs` / `permissions-default-draft.e2e.mjs` / `permissions-view-price.e2e.mjs` | 全部 `{"ok":true,...}` |
| `tests/permission-night-pg.mjs`（真实 PG18 低权角色 + 真实浏览器，合成库 `qingdan_perm_night`） | 104/104 checks passed，输出 `PERMISSION_NIGHT_PG_PASS`（含同会话授予/撤销、只读/无读、两窗口并发冲突、岗位模板看价/空模板、默认首行） |
| `tests/customer-return-concurrency-pg.mjs`（真实 PG18 低权 `qingdan_app` + 管理员仅造数） | `CUSTOMER_RETURN_CONCURRENCY_PG_PASS`：并发两笔各退 5 仅 1 笔 201、另 1 笔 422 `VALIDATION_FAILED`；1 条有效退货明细、无额外出库流水 |
| `e2e-business-flow.integration.ts`（真实 PG18） | 10 passed / 0 failed（含 R 客户退货回补与红冲） |
| `db-concurrency.integration.ts`（真实 PG18） | 6 passed / 0 failed |

## 5. 待决策（不自行修改）

- **#619 分批拆分/展示设计**：保持原草稿不动，不在本批次自行修改；作为待新展示设计决策项记录，等待协调者/负责人裁定。

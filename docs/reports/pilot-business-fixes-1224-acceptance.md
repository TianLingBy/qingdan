# 内测版 12 项业务修复 + 权限专项审计 验收记录（pilot-business-fixes-1224）

分支：`fix/pilot-business-fixes-1224`（基于 `main@c7c60d9`）。仅使用当前选定的 `apikey-fun-responses/deepseek-flash`；未回退官方 DeepSeek 或其他模型。未改真实权限、未操作真实账号/密码/授权，未清库/seed；未改 origin/Gitee/网络/隧道。

## 12 项修复

| # | 项目 | 修复与证据 |
| --- | --- | --- |
| ① | 利润报表无结算月份 | `ProfitReportPage.tsx`：无结算但有损失/遮罩数据的月份纳入合计与空态判断；0 结算行显示「无结算 / —」，纯损失毛利率 —，合计覆盖 0 结算损失月。100 毛利 + 次月损失 30 → 100/30/70；24 tests 通过。 |
| ② | 客户退货按原单商品/批次校验 | `apps/api/src/modules/sales/repo.ts`：按原销售单实际出库流水（`inventory_flow` E 行）与 D72 均分规则校验每批次累计可退量，取消释放、仅退款不写库存流水；异常请求整单回滚；不自动改历史账；原单行 `FOR UPDATE` 串行化并发。18 tests 通过；`tests/customer-return-concurrency-pg.mjs` 在真实 PG18 低权库通过（并发 [201,422]）；真实 PG 业务流 10 passed；冻结区已按 §七 走 issue/guard 流程。 |
| ③ | 销售单费用金额与后端统一 | `sales-api.ts` `feeAmountOf = qty × unitPrice` 忽略手填 amount；`SalesOrdersPage.tsx` 金额只读实时重算，2×10 即使旧值 15 也显示/提交 20，数量 3 → 30；61 tests 通过。 |
| ④ | 内部交易 N 单经手人 | 编辑不把 `handlerId` 默认成修改人；创建/显式变更按契约；原经手人与结算归属不漂移；52 tests 通过（含 API 用例）。 |
| ⑤ | 五类单据版本冲突 | `write-error.ts` 不再静默采用新版本；`StaleConflictNotice` 明确展示「草稿保留、未采用最新版」；保存禁用/拦截，重新读取替换或明确保留草稿基于新版继续，不自动提交。采购弹层内提示与焦点/双击防护保留；采购弹层真实浏览器两窗口 E2E 通过 `{"ok":true,"createCalls":3,"updateCalls":6}`；相关单测 62 passed + 各页测试通过。 |
| ⑥ | 加工单无看价费用为空不崩 | `ProcessingOrdersPage.tsx` 明细/列表/打印按 nullable 合计与遮罩，不计算隐藏金额也不填 0；打印服务端已脱敏；43 tests 通过。 |
| ⑦ | N 单动作对齐 D106 | 详情逐动作按 `scope || 本人经手人` 判断；`ship`/撤销只认 `internal_trade.ship`，不借 `update`；服务端规则未放宽；测试通过并补充 ④。 |
| ⑧ | 结算单切公司重置 | `SettlementsPage.tsx` 首次切公司立即重置游标/页码/详情/动作对象/旧错误/冲突态；异步结果按当前公司守卫；43 tests 通过。 |
| ⑨ | 确认/反确认刷新相关缓存 | `settlements-api.ts` 统一失效 `settlements/report/workbench` 查询；确认/反确认与冲突重读路径均接入；测试通过。 |
| ⑩ | 候选不截断 200 | `reversals-api.ts`/`reversals-candidates.tsx`/三个面板：原单、商品、批次全部后端关键字 + 游标分页（每页 50），保留已选与限制条件，加载/空/无结果/失败区分；单测 55 passed；真实浏览器 `tests/reversals-candidates.e2e.mjs` 通过：R/S/I 的 201 条可翻到并选中、无结果提示和请求参数均验证。 |
| ⑪ | 主数据默认公司与末页总数 | `MasterdataPage.tsx`：按当前筛选公司新建默认该公司，编辑既有归属/全部公司不被覆盖；末页/翻页页脚不冒充总条数；18 tests 通过。 |
| ⑫ | 库存预警加载/失败/部分失败/真 0 | `InventoryPage.tsx`：按公司聚合查询状态，区分加载、全失败、部分失败、真实 0；失败展示重试并同时重发批次与预警查询；32 tests 通过。 |

## 独立权限专项审计

- 覆盖矩阵、逐模块契约动作/API 闸门/前端展示、合成 1 owner + 6 员工及真实 PG18 104 项浏览器验收见 `docs/reports/permission-audit-2026-12-24.md`。
- 本批次发现并修复：采购 A / 销售 E / 加工 B 的 D106 经手人本人页面按钮与后端 `requireScopeOrHandler` 不一致，以及无 `view_handler` 时本人 `handlerId` 被置空导致无法识别自己的单。`handler-mask.ts` 仅保留本人 id，不放宽服务端授权；三页详情逐动作 `scope || isOwnOrder`；销售收据追加仍显式要求 `sales.update`，不被本人例外放大。
- 证据：`handler-mask.test.ts` 2、route-scope + authz 15、permission-synthetic 12、D106 页面测试 164、权限浏览器回归 5 个脚本、真实 PG18 权限夜班 104/104、真实 PG 并发/业务流 6 + 10。

## 全量门禁（本地）

- `pnpm -C apps/api test`：140 files，1044 passed，1 skipped。
- `pnpm -C packages/contracts test`：32 files，318 passed。
- `pnpm -C apps/web test`：91 files，1062 passed。
- `pnpm -r build`：全部成功（含 `apps/web` 产物；仅既有 CSS 注释/体积警告）。
- `pnpm ui:parity`：全部通过；`pnpm openapi`：144 paths / 187 operations / 52 schemas，生成的 `docs/api/openapi.yaml` 无差异。
- `git diff --check`：无输出。
- 真实 PG18 隔离库 `qingdan_perm_night`（独立容器，未触碰既有容器/业务库）：权限夜班 104/104、权限访问/矩阵/默认草稿/看价 4 个浏览器脚本通过、客户退货并发通过、业务流 10/10、并发/RLS 6/6。
- 真实浏览器回归：库存高亮、开发者登录/密码、采购弹层冲突等全部通过（Edge via `CHROMIUM_PATH`）。

## 待决策与未完成项

- **#619 分批拆分来源展示**：原草稿未改，批次来源/拆批追溯属新展示设计，留作待协调者裁定。
- 部署：等待候选 PR 与冻结守卫 PR 独立审核合并后，部署合入后的 `main` 精确版本到既有内测机；当前尚未变更生产/内测环境与真实数据。

# #605 开发者主账号：首批业务只读范围与验收

产品范围已由负责人确认（[决策记录](https://github.com/TianLingBy/qingdan/issues/605#issuecomment-7527903682)）。这是实施边界，不是已上线功能，也不是冻结文件放行。

## 一、允许的六种读取

唯一受控指定的平台开发者主账号必须先选客户，再选该客户内**一家已有授权的公司**；只能查看下列三类业务的列表与详情。禁止价格、金额、成本、毛利、经手人和联系方式；打印、任何形式的导出和全部业务写操作均不开放。普通开发者不会因此得到业务权限。下表是所对应的现有业务资源，不把原员工接口或一个域的其他 GET 一并开放。

| operationId | 契约 | scope | 当前实现要点 |
| --- | --- | --- | --- |
| `sales.order.list.read` | `packages/contracts/src/sales-orders.ts:271` | `sales.read` | 列表按可见公司 + 经手范围收口 |
| `sales.order.detail.read` | `sales-orders.ts:296` | `sales.read` | 详情要求 `read_all` 或“本人经手” |
| `purchase.order.list.read` | `packages/contracts/src/purchase-orders.ts:327` | `purchase.read` | 同上，公司过滤 |
| `purchase.order.detail.read` | `purchase-orders.ts:352` | `purchase.read` | 详情要求 `read_all` 或“本人经手” |
| `inventory.batch.list.read` | `packages/contracts/src/inventory.ts:201` | `inventory_qty.read` | 只有公司过滤，无经手限制 |
| `inventory.batch.detail.read` | `inventory.ts:213` | `inventory_qty.read` | 跨公司/不存在统一 404 |

## 二、现有员工读路径：可参考但不直接授权

### 销售
1. 金额：`totalAmount`、`lines[].unitPrice|amount`、`fees[].unitPrice|amount`、`receiptBalance` 在无 `sales.view_price` 时返回 **null**，字段保留、不出 0、不 403（`packages/contracts/src/sales-orders.ts:21-24,113-141`；`apps/api/src/modules/sales/usecases/sales-orders.ts:352,517-527`）。经手人 `handlerId` 另由 `view_handler` 置 null（`apps/api/src/platform/authz/handler-mask.ts:17-21`，挂载见 `modules/sales/routes.ts:88,120`）。
2. 范围：列表 `scope` 不传时按权限折成 `handlerId`，无 `read_all` 传 `all` 直接 403（`modules/sales/usecases/sales-orders.ts:165-175`）；详情还要求 `read_all` 或“单是本人经手”（同文件 `:494-501`）。**不能照搬**：开发者不是员工，`actorId` 对不上任何经手人；若为省事默认赋 `read_all` 即等于放开全公司，详情只能新增“本人 + 已选户 + 已授权公司 + 端点”门，或维持拒绝。
3. 隐含信息：`keyword` 同时匹配单号与客户名（`modules/sales/repo.ts:352-357`），传 `customerId/customerContactId/status` 后看命中数即可探测客户、对接人是否存在；公司过滤是 `company_id = ANY($3::uuid[])`（`repo.ts:331`），传未授权 `companyId` 只得空集、与“确实没数据”不可区分，属静默失败，验收需单独断言拒绝而非空列表。

### 采购
1. 字段：`goodsAmount`、`feeAmount`、`totalAmount` 受 `purchase.view_price`（`purchase-orders.ts:167-196`；脱敏 `modules/purchase/services/masking.ts`），`handlerId` 受 `view_handler`，`supplierName/supplierContactName` 原样回显。
2. 过滤与不能照搬：`keyword` 匹配单号或供应商名、按 `company_id = ANY(...)` 收口（`modules/purchase/repo.ts:343,366`）；详情同样要求 `read_all` 或本人经手（`modules/purchase/usecases/purchase-orders.ts:403-408`），开发者不能复用。采购金额就是成本分子，本批**无毛利字段**（毛利只在 `profit_report`，不在白名单）。

### 库存
1. 成本：`lockedUnitCost` 受 `inventory_qty.view_price` 脱敏（`packages/contracts/src/inventory.ts:48-59`；`modules/inventory/usecases/batches.ts:103-112,126,143`）；详情追加 `productName/productNo` 与 `pendingOccupancies`（来源单据类型+id，`inventory.ts:93-97`），会透出单据存在性。
2. 范围与泄露：列表无经手限制，仅 `company_id = ANY(...)`（`modules/inventory/repo.ts:226,554`）；`custodianId` 原样返回（`repo.ts:180`），不属 `view_handler` 脱敏；`keyword` 匹配批次号或商品名（`repo.ts:236-241`），可当名称探针。
3. 敏感字段总表：单价/金额→`sales|purchase.view_price`；成本→`inventory_qty.view_price`；毛利→无端点；经手人→任一单据域 `view_handler`；电话→**这 6 条响应本身不含电话**，开发者名册里的手机已是 `139****0981` 掩码（`modules/developer/accounts.ts:40`），不得把该字段带进业务响应。
## 三、选户、选公司与返回字段

- 将开发者身份、当前有效会话、目标客户、获准公司及本次选择绑定在服务端。切换客户即清除原公司；清除、切换、登出或撤权后，旧标签页的选择标识不再有效。选择列表必须来自授权记录，不能从全库枚举，客户端提交 ID 本身不是授权。
- 不将开发者变成员工，不分配 `read_all`、`view_price`、`view_handler`。新读取应使用显式的开发者只读输出模型，而非把员工详情原样序列化再隐藏前端列。每条数据、关联行与分页游标都须限定同一 tenant/company。
- 用允许字段构造响应；嵌套明细、费用、结余、保管/经手人标识、电话地址、联系人、备注、附件、派生统计同样不透出。不得按敏感字段查询、排序或分组来间接推断；域外端点、未知筛选、打印/导出表示格式均不放行。
- 选择状态和平台审计的必要持久化不等于业务写入。审计记录实际开发者、目标客户和公司、资源操作及结果，不记录业务正文、搜索词、手机号、令牌。审计失败不返回业务数据；不增加审计查询权限。

## 四、验收

| 场景 | 应观察到的结果 |
|---|---|
| 唯一主账号先选户再选一家获准公司 | 六项分别有正向 HTTP 用例；在同户另一公司及他户布置对照数据，列表只回所选公司、详情也不能越界 |
| 数据中植入敏感值 | 列表、详情、嵌套对象、响应头和错误体均不含禁止字段的值；禁止筛选不返回命中信息 |
| 普通开发者或没有有效目标 | 绝不返回业务数据；普通会话的正常开发者目录请求仍成功 |
| 切户、切公司、返回、双标签页或撤权 | 旧选择与迟到响应不能展示旧公司数据，按旧选择发出的请求也不可被当作新公司请求 |
| 打印、GET 导出、写操作 | 请求被服务端拒绝，无打印正文/CSV/附件，业务表与版本不变 |
| 审计 | 成功/拒绝均可按真实开发者和目标追溯；成功审计无法落库则不返回数据 |

`tests/developer-read-605.test.ts` 用独立开发者 Cookie 走实际 HTTP 路由，覆盖普通会话拒绝、主账号六项正向返回、切户、撤权和禁止导出等边界。`tests/developer-business-read-pg.mjs` 在独立 PG18 库用 app/writer/运维三个身份验证跨公司与跨户、并发撤权阻塞、旧选择不复活、审计故障不返回结果。六项读取的实际 HTTP 用例、PG 并发与合成浏览器交互已由总管验证；草稿实现和测试不等于已合入或部署。

## 五、交付与授权边界

不复用 #603/#606 的冻结例外。运行时变更须单列候选迁移、开发者会话和授权、读模型、契约与 OpenAPI 的路径；最终以实际 PR 差异及逐文件版本接受独立审批。正式账号不上线、不指定真实人选。选择期限/重验、首次指定及移交、谁可维护公司授权另行履行现有受控运维流程；本期不开放自助授予、主账号转移或客户查看平台审计。

当前 `/developer/business` 是独立草稿页：先选客户、再选该客户内已授权公司，只读销售单 / 采购单 / 库存批次的列表与详情，含 401/403、切换范围清屏与跨标签页失效处理；尚未上线。浏览器侧已由总管用合成响应验证草稿页交互，但合成响应不代表请求经过真实后端；定向 UI 检查（`pnpm ui:component-only`）只覆盖页面是否手写设计稿零件类名。两者均不代表真实 API / 数据库 / 授权链路通过，实际 HTTP 用例与合成浏览器各自覆盖不同层面、互不替代。独立运维 CLI 从标准输入读取 `designate-read-primary`（只准首次指定，不支持替换）和 `business-company-grant`（字段是 `id`，不是 `accountId`，另加 `tenantId`、`companyId`、`granted`）；必须使用受控的 `ADMIN_OPS_DATABASE_URL`。正式账号与授权行默认均为空。本期沿用开发者会话有效期，切换显式轮换 selectionId。业务响应禁缓存，调用方仍须丢弃切换前已在途的响应。

以下 stdin 示例只用占位 UUID，不含真实数据：

```json
{"op":"designate-read-primary","id":"00000000-0000-4000-8000-000000000001"}
```

```json
{"op":"business-company-grant","id":"00000000-0000-4000-8000-000000000001","tenantId":"00000000-0000-4000-8000-000000000002","companyId":"00000000-0000-4000-8000-000000000003","granted":true}
```

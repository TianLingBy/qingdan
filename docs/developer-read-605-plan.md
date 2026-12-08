# #605 开发者只读首批：白名单与回归计划（待批，未授权）

- 基线 `e84501f`；本文件只做计划，不改 `apps/api/**`、`packages/contracts/**`、迁移与 `docs/api/openapi.yaml`（`docs/BACKEND-FROZEN.md:6-16`）。
- 已定边界：**业务写与一切导出（包括 GET 导出）不开放**；下列 6 个 operationId 只是首批候选，逐条批准后才实施，未列端点一律拒绝。

## 一、候选白名单（6 条，均为普通读、契约 `audit.kind = none`；开发者访问审计属新增要求，另加）

| operationId | 契约 | scope | 当前实现要点 |
| --- | --- | --- | --- |
| `sales.order.list.read` | `packages/contracts/src/sales-orders.ts:271` | `sales.read` | 列表按可见公司 + 经手范围收口 |
| `sales.order.detail.read` | `sales-orders.ts:296` | `sales.read` | 详情要求 `read_all` 或“本人经手” |
| `purchase.order.list.read` | `packages/contracts/src/purchase-orders.ts:327` | `purchase.read` | 同上，公司过滤 |
| `purchase.order.detail.read` | `purchase-orders.ts:352` | `purchase.read` | 详情要求 `read_all` 或“本人经手” |
| `inventory.batch.list.read` | `packages/contracts/src/inventory.ts:201` | `inventory_qty.read` | 只有公司过滤，无经手限制 |
| `inventory.batch.detail.read` | `inventory.ts:213` | `inventory_qty.read` | 跨公司/不存在统一 404 |

明确排除：`sales.order.export`、`purchase.order.export`、`inventory.batch.export`（`packages/contracts/src/exports.ts:116/129/145`，**method 均为 GET**）；以及所有非 GET 写端点（POST/PATCH/DELETE：create/update/ship/complete…）。

## 二、逐域证据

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

## 三、主体与范围（不默认授权）

- 开发者主账号是独立主体（`admin_account`），业务 principal 目前只认员工会话/Bearer（`apps/api/src/platform/auth/principal.ts:33,199-205`），不得把 `admin_session` 直接当员工会话，也不合成员工身份。
- 公司集合必须 = “本次选户授权 ∩ 显式公司授权”，**不默认 `read_all`、不默认全公司**；未选户/未授权公司一律显式 403，不得用 200 空列表冒充成功，也不回退到租户全公司。
- 选户绑定开发者会话与版本：业务请求带预期 `tenantId`+版本，服务端同时核对；旧标签页、迟到响应、已退出的上下文拒绝，A 的请求不得落 B。

## 四、正/负验收（合成身份、测试库，不开真实账号）

正：1) 已选户 + 已授权公司 + 获批主账号：列表 200 且只含该户该公司行；金额/经手人按无 `view_price/view_handler` 脱敏为 null（不 403、不出 0）。2) 每次读取落审计：`actor_type=platform`、开发者本人 id、目标 tenant/company、operationId、`result=success`；不冒用员工。

负：3) 普通开发者（仅 `developer_customer_accounts.*`）→ 403，且鉴权前不执行 SQL。4) 未选户 / 选户过期 / 错户 UUID / 未授权 `companyId` → 403（不以空列表冒充成功），绝不返回他户他公司行；详情跨公司按契约 404（`modules/inventory/usecases/batches.ts:137-149`）。5) 旧标签页/迟到版本 → 403，不回退上一户。6) 三条导出 GET → 403（即使带列表同款筛选），写端点 → 403。7) 审计写失败（模拟事务失败）→ 请求失败、不返回数据（不吞异常，语义见 `platform/audit/sensitive-read.ts` 的 `recordAudit`）；撤权/停用后旧会话下一次请求 401/403。

## 五、待决（不自行授权）

- 6 条逐条批不批；`detail` 的“本人经手”检查如何替换（按公司、逐单，还是保持拒绝）。
- 公司范围由谁授予、可否多公司；开发者是否**永不**获得 `read_all`。
- `view_price`/`view_handler` 是否随端点授予，还是统一脱敏；`custodianId`、客户/供应商名算不算敏感。
- 选户时限与重认证时机；指定/转移主账号的审批人；客户能否查看开发者操作审计。
- 会话选户、审计落库属必要平台状态写（只写 session/selection/audit_log），**不是业务写**；若需新表/新列，走 `[unfreeze]` 新迁移与版本，不复用 #606 放行。

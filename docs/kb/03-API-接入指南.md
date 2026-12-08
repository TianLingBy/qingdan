# 轻单 API 接入指南（外部开发者 / 大模型）

> **这份文档解决什么**：让你从零把轻单后端接起来——登录拿会话、按公司取数、翻页、改单不打架、认出脱敏字段、导出 CSV、看懂错误体、用 AI Token 时知道哪些动作被禁。
>
> **真源优先级**：`packages/contracts/src/*.ts`（契约）→ `docs/api/openapi.yaml`（生成物）→ 用例实现 `apps/api/src/modules/**/usecases/*.ts`。本文每个结论都标了 `file:line`；标「待补」的地方是仓库里查不到的，没有编造。
>
> **端点清单**：见 [`docs/kb/04-端点索引.md`](04-端点索引.md)。数量与逐条 scope 以生成物 [`docs/api/openapi.yaml`](../api/openapi.yaml) 为准，本文不复写会漂移的计数。

## 0. 读前须知

| 项 | 口径 | 真源 |
| --- | --- | --- |
| 基址 | 所有端点以 `/api/v1` 开头 | `packages/contracts/src/routes.ts`、各模块 routes |
| 本机部署 | **https + Host 解析**（证书自签时 curl 要加 `-k`），不是 `http://localhost:3000` 直连 IP | `docs/deploy.md`、`docs/DEV-SETUP.md` |
| 认证 | Cookie `qingdan_session`（浏览器/会话）或 `Authorization: Bearer <API Token>`（程序） | `apps/api/src/platform/auth/principal.ts:22-26` |
| 金额与数量 | **字符串 decimal**（如 `"12.50"`、`"10"`），不是 number | `packages/contracts/src/envelope.ts` 的 `MoneySchema` / `Money2Schema` |
| 路径参数 | 契约写 `{id}`，实际 HTTP `/api/v1/x/<uuid>` | `apps/api/src/platform/http/route-mount.ts` 的 `fastifyPath()` |
| 版本 | `CONTRACT_VERSION = 1.0.0` | `packages/contracts/src/openapi.ts` |

占位符约定：`[BASE]` = 站点地址（如 `qingdan.example.com`），`COMPANY_ID` / `CUSTOMER_ID` / `PRODUCT_ID` / `ORDER_ID` / `TOKEN` 都要换成你环境里的真实值。

## 1. 认证

### 1.1 验证码登录四步

| 步骤 | 请求 | 返回 | 真源 |
| --- | --- | --- | --- |
| ① 签验证码 | `POST /api/v1/auth/code`，body `{"phone":"13800000000"}` | 200，无业务体 | `packages/contracts/src/routes.ts:129-140` |
| ② 登录 | `POST /api/v1/auth/login`，body `{"phone":"...","code":"..."}` | 200 `{employeeId, tenantId, displayName}` + `Set-Cookie` | `apps/api/src/modules/platform/usecases/login.ts:149-158` |
| ③ 我是谁 | `GET /api/v1/auth/me` | `{employeeId, tenantId, displayName, isOwner, companyIds, scope, entries}` | `apps/api/src/modules/platform/usecases/me.ts:18-26` |
| ④ 登出 | `POST /api/v1/auth/logout` | 200，只失效**当前**会话 | `routes.ts` 的 `platform.auth.logout` |

细节与坑：

- 手机号 6–32 字符、验证码 1–16 字符，越界 422（`login.ts:56-68`，契约同款限制）。
- 验证码发送频率：同号 **60 秒一条**、**每天最多 10 条**，超限 `429 RATE_LIMITED`「验证码发送过于频繁，请 60 秒后再试」/「该手机号今日验证码发送次数已达上限」（`apps/api/src/modules/platform/usecases/send-code.ts:84,95`）。
- **非生产环境有固定码直通**：`nodeEnv !== 'production'` 且 `code === config.loginDevCode` 时不查库直接放行（`login.ts:104`）。生产环境必须走真实验证码。
- 登录失败**不区分原因**：手机号不存在 / 员工停用 / 租户停用，统统 `401 UNAUTHENTICATED`（`login.ts:118-124`）。所以别拿登录错误码探测账号是否存在。
- `/auth/me` 的 `entries` 是**后端按 scope 现算**的工作台入口（20 条里筛出你有 `read` 的那些，`apps/api/src/modules/platform/workbench-entries.ts:65-69`）。前端不要再自己推导一遍。
- `scope` 是**权限点矩阵**（`[{domain, actions:[...]}]`），不是角色名。判断有没有某个动作只看 `<域>.<动作>` 在不在这个矩阵里（D50：权限 = 岗位基线 ⊕ 个人覆盖 ∩ token scope）。

### 1.2 Cookie 的 `Secure` 生产/开发差异

| 环境 | Cookie 属性 | 真源 |
| --- | --- | --- |
| 生产（`NODE_ENV=production`） | `Path=/; Max-Age=<秒>; HttpOnly; SameSite=Lax; Secure` | `apps/api/src/platform/auth/cookie.ts:24-33` |
| 开发/测试 | 同上但**没有 `Secure`** | 同上，`Secure` 只在 production 追加 |

判定点在 `apps/api/src/modules/platform/usecases/login.ts:46-48`：`isProduction(config) => config.nodeEnv === 'production'`，登录时 `setSessionCookie(..., { secure: isProduction(ctx.config) })`（`login.ts:149-152`）。会话续期重发 Cookie 时用的是同一个判据（`apps/api/src/platform/auth/plugin.ts:165-172`）。

后果：开发环境是 http 也能带上 Cookie；生产环境浏览器只在 https 下回传。**程序直连生产时不要自己拼 Cookie 头去试探 http 端口**，用 https。

### 1.3 Cookie 认证的 CSRF 约束（写操作必须带 Origin）

Cookie 认证的**非安全方法**（`POST`/`PUT`/`PATCH`/`DELETE`）必须携带与站点同源的 `Origin`（没有就退回 `Referer`），否则：

- 两个头都没有 → `403 FORBIDDEN`「Cookie 认证的非安全请求必须携带同源 Origin 或 Referer」
- 有但不同源 → `403 FORBIDDEN`「Cookie 认证的非安全请求来源与本站不同源」

真源：`apps/api/src/platform/auth/plugin.ts:93-114`。配置了 `PUBLIC_BASE_URL` 时**只认它**，没配才按请求 Host 推断（`plugin.ts:102-109`）。

**所以用 curl + Cookie 调写接口必须加 `-H 'Origin: https://[BASE]'`**，这不是可选项。Bearer 请求不受此约束（浏览器不会自动带 `Authorization`，`plugin.ts:18`）。

### 1.4 Bearer / API Token

| 项 | 口径 | 真源 |
| --- | --- | --- |
| 头格式 | `Authorization: Bearer <secret>` | `apps/api/src/platform/auth/principal.ts:22` |
| 创建 | `POST /api/v1/api-tokens`，scope `api_integration.create` | `packages/contracts/src/routes.ts`、`apps/api/src/modules/platform/usecases/api-tokens.ts` |
| 明文 secret | **只在 201 响应体里回一次**（字段名 `secret`，64 位 hex），库里只存 `sha256` 与 8 位前缀 | `api-tokens.ts:275-276,303,335,344-360` |
| scope 越权 | 申请的 scope 必须是**创建人当前生效权限的子集**，超出直接 `403`，不静默裁剪 | `api-tokens.ts:23-30`（D52.1①） |
| 撤销 | `DELETE /api/v1/api-tokens/{id}`，强 ETag：缺 `If-Match` → 428，不匹配 → 409，**重复撤销幂等成功** | `api-tokens.ts:23-30` |
| 列表 | `GET /api/v1/api-tokens` 是**敏感读，必记审计**，响应不含 hash 与明文 | `api-tokens.ts:363-372` |

**关键语义**：`Authorization: Bearer` 命中的主体 `actorType` 一律是 `ai`（`principal.ts:22-26`）。也就是说**每个 API Token 都被当成 AI 凭证**，要受第 9 节的全部 AI 限制。想以人类身份做危险动作（开单、审批、导出、删档），只能用 Cookie 会话，且必须是人操作。

Token 的 `status` / 过期 / IP 白名单都在每次请求校验，停用后下一请求立即失效（D52.1②）。

### 1.5 通用请求头

| 头 | 用途 | 真源 |
| --- | --- | --- |
| `X-Request-Id` | 透传请求 id；缺省服务端生成 UUIDv7，回写同名响应头 | `apps/api/src/platform/http/request-id.ts:19-23` |
| `X-Client` | 审计来源：`web`/`cli`/`api`/`mcp`/`job`；缺省或未知一律记 `api` | `packages/contracts/src/http.ts:7-30` |
| `X-Reason` | 变更原因；**AI 写操作必填**，缺 → 422 | `packages/contracts/src/http.ts:33-36`、`apps/api/src/platform/http/audit-context.ts:82-95` |
| `If-Match` | 乐观锁强 ETag，见第 5 节 | `http.ts:12`、`envelope.ts:31-35` |
| `Idempotency-Key` | 契约里登记了（`http.ts:11`），但**服务端当前没有任何代码读取它**——幂等靠业务键实现，见第 8 节 | 全仓 `idempotency-key` 命中 0 处 |

`X-Reason` 里的中文可以直接发原文，也可以 percent-encode（浏览器 `Headers.set()` 只收 ByteString，服务端两种都认：`apps/api/src/app.test.ts:167-185`）。

## 2. 公司隔离

- 一个租户（`tenantId`）下有多家公司；`/auth/me` 的 **`companyIds` 就是你的可见公司集合**（`me.ts:18-26`）。
- **几乎所有列表/单据查询都必填 `companyId`**（如 `GET /api/v1/sales-orders`、`/api/v1/inventory/batches`、`/api/v1/inventory/alerts`，见 04 表的 query 参数）。不传或传非法值 → 422。
- 传了**不在 `companyIds` 里**的公司 → `403 FORBIDDEN`，报文带 `details.companyId`：

| 场景 | 报错 | 真源 |
| --- | --- | --- |
| 单据所属公司不可见（开单/改单路径） | `403`「调用者对该销售单所属公司无权限」 | `apps/api/src/modules/sales/usecases/sales-orders.ts:177-183` |
| 库存预警传不可见公司 | `403`「无权查看该公司的库存预警」 | `apps/api/src/modules/inventory/usecases/alerts.ts:78-81` |
| 客户归属公司不可见 | `403`「调用者对该客户所属公司无权限」 | `apps/api/src/modules/masterdata/usecases/customers.ts:87-90` |

- **按 id 取详情时，跨公司等同「不存在」→ `404 NOT_FOUND`**，不返回 403（不泄露存在性）：批次详情 `apps/api/src/modules/inventory/usecases/batches.ts:131`（「库存批次不存在」）、盘点详情 `apps/api/src/modules/inventory/repo-stocktakes.ts:187`、成本更正 `apps/api/src/modules/inventory/usecases/cost-adjustments.ts:290`（「批次不存在或不属于可见公司」）与 `:408`（「成本更正不存在」，跨公司同口径见 `repo-cost-adjustments.ts:261` 注释）。

判定口诀：**参数里的公司不可见 = 403（你传错了范围）；按 id 命中的资源跨公司 = 404（这东西对你不存在）**。

- D106 的「只看自己的单」：列表/导出的 `scope=mine|all`。默认值按权限给——有 `<域>.read_all` 默认 `all`，没有默认 `mine`；显式传 `all` 但没 `read_all` → `403`「缺少 sales.read_all 权限，不能看全部单据」（`sales-orders.ts:165-175`）。

## 3. 分页

两套模式并存，**同一请求里不能混用**。

### 3.1 参数与上限

| 参数 | 含义 | 约束 | 真源 |
| --- | --- | --- | --- |
| `page` | 第几页，从 1 起 | 正整数，与 `cursor` 互斥 | `packages/contracts/src/pagination.ts:72-79` |
| `pageSize` | 每页条数 | 正整数，**上限 200** | `pagination.ts:76`（`.max(MAX_PAGE_LIMIT)`） |
| `limit` | 游标模式的条数（页码模式下与 `pageSize` 同义，**同时给时 `pageSize` 优先**） | 正整数，上限 200 | `pagination.ts:65`、`:115` |
| `order` | 排序方向 | `asc` / `desc`，默认 `desc` | `pagination.ts:78` |
| `sort` | 排序字段 | 白名单因表而异，越界 422 | `pagination.ts:70` 注释 |

- 常数：`MAX_PAGE_LIMIT = 200`；页码模式默认 `DEFAULT_PAGE_SIZE = 20`；游标模式默认 `DEFAULT_PAGE_LIMIT = 50`（`pagination.ts` 顶部与 `:115`）。
- 超上限（如 `pageSize=500`）由契约的 `.max(200)` 拦成 **422**；用例层 `clampLimit` 只是兜底，不要指望它把你的大页悄悄改小（`pagination.ts:34-39`）。

### 3.2 模式选择（`resolvePaging`，`pagination.ts:100-118`）

| 你传的参数 | 实际模式 |
| --- | --- |
| 只有 `cursor`（可带 `limit`） | 游标模式 |
| 只有 `limit` | 游标模式（老前端兼容：先 `?limit=N` 拿 `nextCursor` 再带 `cursor` 翻页） |
| 有 `page` 或 `pageSize` | 页码模式 |
| 什么都不带 | 页码模式第 1 页，`pageSize=20` |
| **`page` + `cursor` 同时给** | `422 VALIDATION_FAILED`「page 与 cursor 不能同时使用」，`details.field='page'`（`pagination.ts:106-108`） |

### 3.3 响应形状

```json
{ "items": [], "total": 0, "page": 1, "pageSize": 20, "nextCursor": null }
```

- 页码模式：`total` 是筛选条件下的总条数，`page`/`pageSize` 回显实际生效值（越界页返回 200 + 空 `items` + 真实 `total`，D95）。
- 游标模式：**`total`/`page`/`pageSize` 一律为 `null`**，只有 `items` 与 `nextCursor`（`pagination.ts:121-127`）。
- `nextCursor` 是不透明字符串（base64url 的 `{createdAt, id}`），解码失败 → `422`「cursor 无法解码」/「cursor 内容不合法」，`details.field='cursor'`（`pagination.ts` 的 `decodeCursor`）。

### 3.4 `keyword` 语义

主数据（商品/客户/供应商/加工厂）的 `keyword` **只匹配名称、联系人、电话，不按编号检索**（D49，`docs/decisions.md:53`；`keyword` 长度 1–64，`packages/contracts/src/routes.ts:100-105` 同款约束）。

所以拿 `customer_no` 去 `GET /api/v1/customers?keyword=` 是搜不到的——这是设计，不是 bug。单据列表（销售/采购/加工/N 单）的 `keyword` 才是「单号或对方名称」。

## 4. 脱敏

### 4.1 金额：无 `<域>.view_price` 时**键保留、值为 `null`**

不是删键，不是 0，不是 403。真源注释原文：「没有 `sales.view_price` 时**记录照常可见，只是金额字段返回 `null`** —— 不下发 0、不删字段、不 403」（`apps/api/src/modules/sales/services/masking.ts:10-11`，实现在 `:47-58`）。

涉及字段清单（`masking.ts:23-30`）：`totalAmount`、`lines[].unitPrice`、`lines[].amount`、`fees[].unitPrice`、`fees[].amount`、`receipts[].amount`；收款块另有 `receiptBalance`。

对照示例（同一张单，两种凭证）：

```json
// 有 sales.view_price
{ "orderNo": "E20261129001", "totalAmount": "1234.500000",
  "lines": [{ "productName": "白卡纸", "qty": "10", "unitPrice": "123.450000", "amount": "1234.500000" }],
  "receipts": [{ "amount": "500.000000" }] }

// 无 sales.view_price（键都在，值是 null；qty 照常可见）
{ "orderNo": "E20261129001", "totalAmount": null,
  "lines": [{ "productName": "白卡纸", "qty": "10", "unitPrice": null, "amount": null }],
  "receipts": [{ "amount": null }] }
```

决策依据：D4.1 / D27 / D78 / D79（`docs/decisions.md:17,34,76,77`）。C 单（结算）走 `apps/api/src/modules/settlement/services/masking.ts`，同口径；利润报表出 `null`（04 表 profitability 行 summary 已写明）。

### 4.2 经手人：无 `<域>.view_handler` 时 `handlerId: null`

`apps/api/src/platform/authz/handler-mask.ts`：`maskHandlerId(value, principal)` 无权时 `{...value, handlerId: null}`，列表走 `maskHandlerIdInPage` 逐条置 null。判定依据是 principal 的 `canViewHandler`（按 sales/purchase/processing/internal_trade 的 `view_handler` 现算），`presetKey` 不参与运行时判断（D90，`docs/decisions.md:88`）。

### 4.3 其它脱敏

- 对接人手机号只回**后 4 位掩码**（`customer.contact.list` / `supplier.contact.list` / `processor.contact.list` 的 summary 原文：「手机号只回后 4 位掩码」）。
- 会话列表不回 token 与 UA 原文（`platform.settings.sessions` summary：「只回设备标识与时间，不回 token / UA 原文」）。
- 导出 CSV 的金额列处理见第 6 节。

## 5. 乐观锁（If-Match 强 ETag）

标了 `x-requires-if-match: true` 的写操作必须带 `If-Match`（逐条名单看 04 表「If-Match」列；数量以 [`docs/api/openapi.yaml`](../api/openapi.yaml) 为准，当前 56 条）。

### 5.1 规则

| 你的行为 | 结果 | 真源 |
| --- | --- | --- |
| 不带 `If-Match` | `428 PRECONDITION_REQUIRED`，报文「该操作必须携带 If-Match（强 ETag \"<version>\"）」 | `apps/api/src/modules/sales/usecases/sales-orders.ts:288-294` |
| 带 `If-Match: "3"` 且版本一致 | 成功，响应回**新** `ETag` | `sales-orders.ts:714,789,1117,1230` |
| 带 `If-Match: "3"` 但库里已是 4 | `409 VERSION_CONFLICT`「销售单版本与 If-Match 不一致，请重新读取后重试」，`details` 里带版本信息 | `apps/api/src/modules/sales/repo.ts:894-897` |
| 格式不对（如 `If-Match: 3` 缺引号） | `409 VERSION_CONFLICT`「If-Match 格式不合法，应为强 ETag \"<version>\"」 | `sales-orders.ts:295-302` |

**强 ETag 必须带双引号**：`If-Match: "1"`。实现里的正则是 `/^"([0-9]+)"$/`（`sales-orders.ts:295`）——虽然契约里的 `parseIfMatch` 允许无引号（`envelope.ts:31-35`），但用例层比契约更严，按带引号写就没错。

### 5.2 标准调用顺序

1. `GET /api/v1/sales-orders/ORDER_ID` → 读响应头 **`ETag: "7"`**（`apps/api/src/modules/sales/routes.ts:115`）与 body 里的 `version`。
2. `PATCH /api/v1/sales-orders/ORDER_ID`，带 `If-Match: "7"`。
3. 成功 → 用响应头里的新 `ETag` 做下一次写。

### 5.3 重试策略

- **`409 VERSION_CONFLICT` 不要原样重放**：D60 明确「版本冲突 409 不自动重提」（`docs/decisions.md:64`）。正确做法是重新 GET → 让人或策略确认新内容 → 再带新 ETag 重写。
- **`409 STATE_CONFLICT` 重试也没用**：它表示「资源在、版本也对，但当前状态不允许」（`packages/contracts/src/errors.ts:16-21`）。例如「只有进行中的销售单可以发货」（同型文案见 `apps/api/src/modules/processing/usecases/processing-orders.ts:780`）。这类要改变业务状态，不是刷新能解决的。
- `428` 是调用方漏了头，属于代码 bug，修客户端而不是重试。
- `429` 可以退避重试（验证码发送、相似档案提示会用到，`send-code.ts:84`、`apps/api/src/modules/masterdata/usecases/suggest.ts:92`）。

## 6. 导出 CSV（全量、不分页）

三个端点（详见 04 的附录①）：

| 端点 | scope | 真源 |
| --- | --- | --- |
| `GET /api/v1/sales-orders/export` | `sales.export` | `apps/api/src/modules/sales/usecases/sales-orders.ts:407-470` |
| `GET /api/v1/purchase-orders/export` | `purchase.export` | `apps/api/src/modules/purchase/usecases/export-purchase-orders.ts` |
| `GET /api/v1/inventory/batches/export` | `inventory_qty.export` | `apps/api/src/modules/inventory/usecases/export-inventory-batches.ts` |

- **不接受分页参数**：`cursor`/`limit`/`page`/`pageSize`/`order`/`sort` 任一出现 → `422 VALIDATION_FAILED`「导出取的是当前筛选条件下的全量，不接受分页/排序参数（cursor/limit/page/pageSize/order/sort）」（`packages/contracts/src/exports.ts:86-97`，调用点 `sales-orders.ts:414`、`export-purchase-orders.ts:158`、`export-inventory-batches.ts:129`）。
- 行数上限 `EXPORT_MAX_ROWS = 50000`，超限 `422`「导出结果超过 50000 行，请缩小筛选条件」，**绝不静默截断**（`exports.ts:48`、`sales-orders.ts:431-437`）。
- 响应头：`content-type: text/csv; charset=utf-8`；`content-disposition: attachment; filename*=UTF-8''<percent-encoded 中文名>`（`exports.ts:51,58-60`，即 RFC 5987）。
- 响应体：裸 CSV 文本，**UTF-8 BOM + CRLF**，`toCsv` 统一做公式注入防护（`=`/`+`/`-`/`@`/Tab/CR 开头会前置单引号）。
- 无看价权限时：**金额列留空**，并在 BOM 之后、表头之前插一行注释 `# 当前账号无看价权限，金额列已留空`（`sales-orders.ts:439-453`；采购同口径 `export-purchase-orders.ts:193-199`）。所以解析 CSV 时要能跳过以 `#` 开头的注释行。
- 审计：`sensitive-read` 必记，审计里只记筛选条件摘要与行数，不记行数据（`sales-orders.ts:405`）。
- **AI 凭证一律 `403 AI_ACTION_FORBIDDEN`**：导出用例里 `assertHumanCredential(principal, '导出销售单列表')`（`sales-orders.ts:413`）。

## 7. 错误响应形状

统一信封（`packages/contracts/src/errors.ts:54-59`）：

```json
{
  "code": "VALIDATION_FAILED",
  "message": "查询参数不合法",
  "details": { "issues": [{ "path": "pageSize", "message": "Number must be less than or equal to 200" }] },
  "requestId": "01930b1c-...."
}
```

- `code` 是**封闭枚举**（`ERROR_CODES`，`errors.ts:9-28`），不要按 `message` 分支。
- `details` 可选，字段级错误在 `details.issues[]`（Fastify/zod 校验）或 `details.field`（业务层指明哪个参数错）。
- `requestId` 与响应头 `X-Request-Id` 一致（`request-id.ts:6-11`），报障时给这个。

| HTTP | code | 什么时候 | 真源 |
| --- | --- | --- | --- |
| 401 | `UNAUTHENTICATED` | 没登录 / 会话过期 / Cookie 或 Bearer 无效（失败原因不外泄） | `errors.ts:10` |
| 403 | `FORBIDDEN` | 缺 `<域>.<动作>` scope；传了不可见公司；Cookie 请示非安全请求缺同源 Origin | `errors.ts:11`、`plugin.ts:93-114` |
| 403 | `AI_ACTION_FORBIDDEN` | **AI 凭证**（Bearer）调了 `x-ai-policy: forbid` 的动作 | `errors.ts:12` |
| 404 | `NOT_FOUND` | 资源不存在、跨公司不可见、路由不存在（`路由不存在：METHOD URL`，`apps/api/src/platform/http/errors.ts:51`） | `errors.ts:13` |
| 409 | `VERSION_CONFLICT` | `If-Match` 与当前版本不符，或 ETag 格式非法 | `errors.ts:15` |
| 409 | `STATE_CONFLICT` | 版本对但当前状态不允许（重复 complete、有下游未取消、岗位还被占用……） | `errors.ts:21` |
| 409 | `IDEMPOTENCY_CONFLICT` | 同一幂等键携带不同请求体（枚举已定义，当前无端点读 `Idempotency-Key`） | `errors.ts:22` |
| 422 | `VALIDATION_FAILED` | 参数/body 校验失败、导出传了分页参数、导出超上限、cursor 解不开、AI 写操作缺 `X-Reason` | `errors.ts:14`、`http/errors.ts:69` |
| 428 | `PRECONDITION_REQUIRED` | 该带 `If-Match` 没带 | `errors.ts:23` |
| 429 | `RATE_LIMITED` | 验证码/相似提示频率超限 | `errors.ts:24` |
| 500 | `INTERNAL_ERROR` | 未预期异常（**不回栈**）；审计写失败也走这里 | `errors.ts:25`、`apps/api/src/platform/http/errors.ts:93`、D51 |
| 501 | `NOT_IMPLEMENTED` | 注册表已登记但 handler 还没实现 | `errors.ts:27` |

**系统里没有 400**：`apps/api/src/platform/http/errors.ts:74-79` 把任何 4xx 的 `statusCode` 一律重映射成 **422**。所以客户端不要按 400 写分支，校验类错误统一按 422 处理。

## 8. 幂等与重试

| 类别 | 行为 | 客户端应该怎么做 |
| --- | --- | --- |
| `GET` 全部 | 天然幂等（**例外**：`GET /api/v1/audit-logs`、`/api-tokens`、`/inventory/batches/export` 等敏感读会**写审计**，但业务数据不变） | 可放心重试；注意敏感读会留下审计记录 |
| 支付回调 / mock 确认 | 幂等键 = `(companyId, channel, outTradeNo)`；重复投递直接回 `{received:true, duplicate:true, receiptId}`，不二次入账 | 第三方平台重复通知直接 200 回去，不用去重 |
| Token 撤销 | 重复撤销**幂等成功**（已撤销再撤销不报错） | 可以无条件重试 |
| 单据 `complete` / `confirm` / `receive` | **不幂等**：第二次调用 `409 STATE_CONFLICT`。例如重复签收 → 「只有「进行中」或「已发货」的销售单可签收完成，已完成/已取消不可再次完成」（`apps/api/src/modules/sales/usecases/sales-orders.ts:1166-1173`）；重复发货 → 「只有「进行中」的销售单可出库，已发货/已完成/已取消不可再次出库」（`sales-orders.ts:1076-1081`） | 收到 409 先 GET 看状态，别当失败无限重试 |
| 开单 / 收货 / 收款（`POST` 新建） | 每次调用都新建一条；没有 `Idempotency-Key` 保护 | 用超时/网络错误重试前，先按业务键（单号、`outTradeNo`）查一次是否已创建 |
| 写操作整体 | 无自动重试机制 | 只在 `429`、网络层失败时重试；`409`/`428`/`422` 不重试 |

## 9. AI 接入约束

### 9.1 两条硬边界

1. **Bearer（API Token）== AI 凭证**：`principal.actorType = 'ai'`（`apps/api/src/platform/auth/principal.ts:22-26`）。
2. **`x-ai-policy: forbid` 的端点，AI 调用直接 `403 AI_ACTION_FORBIDDEN`**「AI 不得直接<动作>，需人类审批」（`errors.ts:12`，用法例 `apps/api/src/modules/sales/usecases/sales-orders.ts:186-193`）。

另外：AI 的每次**写**请求还必须带 `X-Reason`，缺 → `422 VALIDATION_FAILED`（`apps/api/src/platform/http/audit-context.ts:82-92`、`packages/contracts/src/http.ts:33-36`）。

### 9.2 169 个操作里，87 个对 AI 关闭

按域统计：employee 8、permission 4、company 1、api_integration 9、product 1、customer 5、supplier 2、processor 2、stocktake 4、inventory_qty 4、sales 7、customer_return 2、purchase 7、supplier_return 3、processing 7、internal_trade 5、settlement 2、commission 2、payment 2、developer_customer_accounts 7、developer_tenants 3。其中 17 条是开发者控制台接口（`module: 'developer'`）：2 条发码/登录为 `security: []`，其余 15 条声明 `adminCookieAuth`；这 17 条都拒绝 `Authorization`，不能复用员工 Cookie / AI Bearer，也不能拿来给员工或 AI 补「全权」。明细（`(reasonRequired)` 表示该动作还要求 `X-Reason`）：

| 域 | AI 禁止的操作 |
| --- | --- |
| employee | `POST /api/v1/auth/code`、`POST /api/v1/auth/login`、`POST /api/v1/auth/logout`、`POST /api/v1/employees`、`DELETE /api/v1/employees/{id}`(reasonRequired)、`POST /api/v1/employees/me/phone/request`(reasonRequired)、`POST /api/v1/employees/me/phone/confirm`(reasonRequired)、`DELETE /api/v1/employees/me/sessions/{id}`(reasonRequired) |
| permission | `POST /api/v1/positions`、`PATCH /api/v1/positions/{id}`、`DELETE /api/v1/positions/{id}`、`PATCH /api/v1/employees/{employeeId}/permissions`（均 reasonRequired） |
| company | `POST /api/v1/companies` |
| api_integration | `POST /api/v1/api-tokens`、`DELETE /api/v1/api-tokens/{id}`(reasonRequired)、`POST /api/v1/developer/auth/code`、`POST /api/v1/developer/auth/login`、`GET /api/v1/developer/auth/me`、`POST /api/v1/developer/auth/logout`、`GET /api/v1/admin-accounts`、`POST /api/v1/admin-accounts`、`PATCH /api/v1/admin-accounts/{id}` |
| product | `DELETE /api/v1/products/{id}`(reasonRequired) |
| customer | `DELETE /api/v1/customers/{id}`、`DELETE /api/v1/customer-contacts/{contactId}`、`POST /api/v1/masterdata/dedupe/{id}/keep-separate`、`POST /api/v1/masterdata/dedupe/{id}/reopen`、`POST /api/v1/masterdata/dedupe/{id}/merge`（均 reasonRequired） |
| supplier | `DELETE /api/v1/suppliers/{id}`、`DELETE /api/v1/supplier-contacts/{contactId}`（reasonRequired） |
| processor | `DELETE /api/v1/processors/{id}`、`DELETE /api/v1/processor-contacts/{contactId}`（reasonRequired） |
| stocktake | `POST /api/v1/stocktakes/increases`、`POST /api/v1/stocktakes/decreases`、`POST /api/v1/stocktakes/{id}/approve`(reasonRequired)、`POST /api/v1/stocktakes/{id}/reject`(reasonRequired) |
| inventory_qty | `POST /api/v1/inventory/batches/{batchId}/cost-adjustments`、`POST /api/v1/inventory/cost-adjustments/{id}/approve`(reasonRequired)、`POST /api/v1/inventory/cost-adjustments/{id}/reject`(reasonRequired)、`GET /api/v1/inventory/batches/export`(reasonRequired) |
| sales | `POST /api/v1/sales-orders`、`POST /api/v1/sales-orders/{id}/ship`、`POST /api/v1/sales-orders/{id}/complete`、`POST /api/v1/sales-orders/{id}/cancel`、`POST /api/v1/sales-orders/{id}/receipts`、`GET /api/v1/sales-orders/{id}/print`、`GET /api/v1/sales-orders/export`（除开单外均 reasonRequired） |
| customer_return | `POST /api/v1/customer-returns`、`POST /api/v1/customer-returns/{id}/complete`（reasonRequired） |
| purchase | `POST /api/v1/purchase-orders`、`POST /api/v1/purchase-orders/{id}/ship`、`.../ship/revoke`、`.../receive`、`.../complete`、`.../cancel`、`GET /api/v1/purchase-orders/export`（除开单外均 reasonRequired） |
| supplier_return | `POST /api/v1/supplier-returns`、`POST /api/v1/supplier-returns/{id}/complete`、`POST /api/v1/supplier-returns/{id}/cancel`（reasonRequired） |
| processing | `POST /api/v1/processing-orders`、`PATCH /api/v1/processing-orders/{id}`、`.../cancel`、`.../ship`、`.../ship/revoke`、`.../receive`、`.../complete` |
| internal_trade | `POST /api/v1/internal-trade-orders`、`.../cancel`、`.../dispatch`、`.../dispatch-revoke`、`.../receive` |
| settlement | `POST /api/v1/settlement-orders/{id}/confirm`、`POST /api/v1/settlement-orders/{id}/unsettle`（reasonRequired） |
| commission | `POST /api/v1/commission-rates`、`DELETE /api/v1/commission-rates/{id}`（reasonRequired） |
| payment | `POST /api/v1/sales-orders/{orderId}/payment-requests`、`POST /api/v1/payments/mock/{providerOrderNo}/confirm`（reasonRequired） |
| developer_customer_accounts | `GET /api/v1/developer/customers`、`GET /api/v1/developer/customers/{tenantId}/employees`、`POST /api/v1/developer/customers/{tenantId}/employees`、`PATCH /api/v1/developer/customers/{tenantId}/employees/{employeeId}/status`、`GET /api/v1/developer/customers/{tenantId}/status-summary`、`PATCH /api/v1/developer/customers/{tenantId}/employees/{employeeId}/name`、`GET /api/v1/developer/customers/{tenantId}/employee-options`（仅控制台会话） |
| developer_tenants | `POST /api/v1/developer/customers`、`PATCH /api/v1/developer/customers/{tenantId}/status`、`PATCH /api/v1/developer/customers/{tenantId}/name`（仅控制台会话） |

（完整字段见 [`docs/api/openapi.yaml`](../api/openapi.yaml) 每个 operation 的 `x-ai-policy.policy` / `.reasonRequired`；统计口径 `allow` 82 / `forbid` 87。开发者接口 17 条中，2 条发码/登录是 `security: []`，其余 15 条只认 `qingdan_admin_session`；17 条均拒绝 `Authorization`，员工 Cookie / AI Bearer 不能复用，见 `apps/api/src/platform/auth/plugin.ts:146-151`。）

### 9.3 为什么是这些动作

被禁的都是**不可逆或改权限边界的动作**（D52①、D52.1）：

| 类别 | 例子 | 理由 |
| --- | --- | --- |
| 删除/停用 | 删商品、删客户、停用员工、删提成比例 | 物理删除与软删除都会打断别人正在用的数据；AI 无法承担「谁在用」的判断 |
| 审批 / 冲正 | 盘点审批、成本更正审批、结算确认/撤销、退货完成 | 审批是**人类责任**的落点；AI 审批自己发起的动作更是自证（D52.1③） |
| 合并主数据 | `masterdata/dedupe/{id}/merge` | 合并会改写全库引用并停用被合并方，错合要回滚（`domains.ts:49-52`） |
| 钱账 | 追加收款、发起扫码收款、导出 | 收款行与导出都是钱账证据，导出还是批量外带数据（`exports.ts:19`） |
| 身份与凭证 | 建/停员工、改权限覆盖、建/撤销 API Token、换手机号 | 等于改权限边界，AI 不该给自己或别人扩权（`api-tokens.ts:116-121` 明确「AI 不得直接创建或撤销 API Token」） |
| 登录本身 | `/auth/code`、`/auth/login`、`/auth/logout` | 会话归属人必须是人 |

反过来说，**AI 能干的是读 + 部分低风险写**（如 `PATCH /api/v1/sales-orders/{id}` 改单、主数据新建、库存查询），因为那些有 `If-Match` 兜底且可回滚。

## 10. 可跑通的 curl 示例

> 本机部署是 **https + Host 解析**：把 `[BASE]` 换成实际域名，自签证书加 `-k`。
> Cookie 认证的**写**请求必须带同源 `Origin`（第 1.3 节），下面的例子都带了。

```bash
BASE=https://[BASE]

# ① 发验证码
curl -sS "$BASE/api/v1/auth/code" \
  -H 'content-type: application/json' -H 'X-Client: api' \
  -d '{"phone":"13800000000"}'

# ② 登录（把会话写进 cookie.jar）
curl -sS -c cookie.jar "$BASE/api/v1/auth/login" \
  -H 'content-type: application/json' -H 'X-Client: api' \
  -d '{"phone":"13800000000","code":"123456"}'
# → {"employeeId":"...","tenantId":"...","displayName":"张三"}
#   响应头 Set-Cookie: qingdan_session=...; Path=/; HttpOnly; SameSite=Lax

# ③ 我是谁（拿 companyIds / scope / entries）
curl -sS -b cookie.jar "$BASE/api/v1/auth/me"

# ④ 列表：页码模式（GET 是安全方法，不需要 Origin）
curl -sS -b cookie.jar \
  "$BASE/api/v1/sales-orders?companyId=COMPANY_ID&page=1&pageSize=20&order=desc&sort=createdAt"

# ⑤ 开单（写操作 → 必须 Origin；金额/数量是字符串）
curl -sS -b cookie.jar -X POST "$BASE/api/v1/sales-orders" \
  -H 'content-type: application/json' -H 'X-Client: api' -H 'Origin: https://[BASE]' \
  -d '{
        "companyId":"COMPANY_ID",
        "customerId":"CUSTOMER_ID",
        "handlerId":"EMPLOYEE_ID",
        "lines":[{"productId":"PRODUCT_ID","batchIds":["BATCH_ID"],"qty":"10","unitPrice":"123.450000"}]
      }'
# → 201，响应头 ETag: "1"

# ⑥ 发货（带强 ETag；body 为空）
curl -sS -b cookie.jar -X POST "$BASE/api/v1/sales-orders/ORDER_ID/ship" \
  -H 'X-Client: api' -H 'Origin: https://[BASE]' -H 'If-Match: "1"'

# ⑦ 导出 CSV（不带任何分页参数；用 -D 看响应头）
curl -sS -b cookie.jar -D headers.txt \
  "$BASE/api/v1/sales-orders/export?companyId=COMPANY_ID&status=已完成" \
  -o 销售单.csv

# ⑧ 改用 API Token（actorType = ai，受第 9 节限制）
#    token 的创建必须用 Cookie 会话（人类）：POST /api/v1/api-tokens
curl -sS "$BASE/api/v1/products?companyId=COMPANY_ID&page=1&pageSize=20" \
  -H "Authorization: Bearer $TOKEN" -H 'X-Client: api'
```

排错对照：

| 现象 | 大概率原因 |
| --- | --- |
| `403`「必须携带同源 Origin 或 Referer」 | Cookie + 写方法漏了 `-H 'Origin: https://[BASE]'`（第 1.3 节） |
| `401` | `cookie.jar` 过期；或 `PUBLIC_BASE_URL` 与请求 Host 不一致导致 Cookie 域不匹配 |
| `403`「缺少 xxx.yyy 权限」 | `/auth/me` 的 `scope` 里没有这个 `<域>.<动作>` |
| `403 AI_ACTION_FORBIDDEN` | 你在用 Bearer（= AI 凭证）调被禁动作，换成人类 Cookie 会话 |
| `428` | 写接口漏 `If-Match` |
| `422`「不接受分页/排序参数」 | 导出端点带了 `limit`/`page` 等 |
| `422`「该操作必须提供 X-Reason（AI 写操作原因必填）」 | AI 写请求漏了 `X-Reason: <原因>`（`apps/api/src/platform/http/audit-context.ts:94`） |

## 11. 文档与代码不一致的已知项

写作过程中对照契约与实现，发现以下几处，接入时以「实际行为」为准：

| # | 说法 | 实际 | 依据 |
| --- | --- | --- | --- |
| 1 | 「版本不符 → 412」 | 实际是 **409 `VERSION_CONFLICT`**；缺 If-Match 是 **428**。全仓 `packages/contracts/src`、`apps/api/src` 里 `412` 零命中 | `packages/contracts/src/errors.ts:15,23`、`errors.test.ts:16-19` |
| 2 | 「无 view_price 时金额键不存在」 | 实际是**键保留、值为 `null`** | `apps/api/src/modules/sales/services/masking.ts:10-11`、`docs/decisions.md:17` |
| 3 | 「400 校验错误」 | 系统**没有 400**，4xx 一律重映射 422 | `apps/api/src/platform/http/errors.ts:74-79` |
| 4 | 「`x-scope` 为空表示无需额外 scope」 | 169 个操作**全部**有非空 `x-scope`；匿名端点靠 `publicAccess` | `packages/contracts/src/openapi.ts:104` |
| 5 | OpenAPI 里 `GET /sales-orders/export` 声明了 `cursor`/`limit` | 运行时传了就 422（`SalesExportQuerySchema` 继承了 `PageQuerySchema`） | `packages/contracts/src/exports.ts:99`、`:86-97` |
| 6 | 契约 `HEADERS.idempotencyKey` 存在 | **服务端没有代码读 `Idempotency-Key`**；`IDEMPOTENCY_CONFLICT` 枚举已定义但未使用 | `packages/contracts/src/http.ts:11`、全仓 0 命中 |
| 7 | `parseIfMatch` 接受 `3` 与 `"3"` 两种 | 用例层正则 `/^"([0-9]+)"$/` **只认带引号** | `packages/contracts/src/envelope.ts:31-35` vs `apps/api/src/modules/sales/usecases/sales-orders.ts:295` |
| 8 | `x-ai-policy` 未声明的写接口 | `defineRoute` 默认 `allow, reasonRequired=false`，所以「没写」= 放开，不是漏字段 | `packages/contracts/src/registry.ts:62` |

待补（原因）：

- 各域 `sort` 白名单的具体字段清单——散在各模块 routes 的 `z.enum([...])` 里，未逐表抄录（见 `docs/api/openapi.yaml` 对应 operation 的 query schema）。
- 第三方支付渠道的验签报文格式（`apps/api/src/modules/payment/services/wechat-signature.ts` / `alipay-signature.ts`）——属渠道文档范畴，未在本指南展开。

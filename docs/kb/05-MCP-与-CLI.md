# 05 · MCP 与 CLI 接入

> 面向：要把外部大模型（Claude / GPT / 自研 Agent）或脚本接到轻单的人。
> 一句话：**MCP = 给模型的工具清单**（stdio 进程，一次一个工具调用），**CLI = 给人和脚本的命令行**（`qingdan <domain> <action>`）。两者都不是独立后端，最终都打到同一套 REST `/api/v1`。

本节的每个结论后面都写了 `路径:行号`；与代码不一致时以代码为准（与本目录 [`README.md`](README.md) 的「结论可追溯」口径一致）。

---

## 0. 先说三件容易踩错的事

| 你可能以为 | 实际 | 依据 |
| --- | --- | --- |
| MCP 在 `apps/mcp`、CLI 在 `apps/cli` | **`packages/mcp`、`packages/cli`**；`apps/` 下只有 `api` 与 `web` | 仓库目录实测（`apps/` 只有 `api`、`web` 两个子目录） |
| 有 `qingdan auth login` 这组命令 | **没有 `auth` 域**；登录是 `qingdan employee login`，当前身份是 `qingdan employee me` | `packages/cli/src/cli.ts:69-101`（命令树按 `route.domain` 生成）、`packages/contracts/src/routes.ts:141-172` |
| MCP 也是"API 客户端"，可以直接写库 | 只走 HTTP，代码里写死「禁止直连 DB」 | `packages/mcp/src/http.ts:25` |

---

## 1. 两个包的定位与构建

| 包 | 名字 | 入口 | 构建 | 运行 |
| --- | --- | --- | --- | --- |
| MCP server | `@qingdan/mcp` | `packages/mcp/src/bin.ts`（4 行，只调 `runStdioServer()`） | `pnpm -C packages/mcp build`（`tsc -p tsconfig.json`） | `pnpm -C packages/mcp dev`（`tsx src/bin.ts`）或 `node packages/mcp/dist/bin.js` |
| CLI | `@qingdan/cli` | `packages/cli/src/bin.ts` | `pnpm -C packages/cli build` | `node packages/cli/dist/bin.js <domain> <action>` |

- 包名与脚本：`packages/mcp/package.json:2`（`@qingdan/mcp`）、`:19`（`build`）、`:22`（`dev`）；`packages/cli/package.json:2`（`@qingdan/cli`）、`:8-9`（`bin.qingdan → ./dist/bin.js`）、`:22`（`build`）。
- 依赖：MCP 只依赖官方 SDK `@modelcontextprotocol/sdk ^1.32.2`（`packages/mcp/package.json:15`）；CLI 只依赖 `commander ^15.0.0`（`packages/cli/package.json:19`）。两者都**不依赖数据库驱动**。
- 两个包都 import `@qingdan/contracts` 的注册表（`packages/contracts/src/registry.ts`），所以**新 worktree 第一次跑必须先 `pnpm -r build`**，否则报 `Cannot find module '@qingdan/contracts'`（见 `06-错误码与排障手册.md` 第 12 条）。

---

## 2. MCP server

### 2.1 启动与环境变量

```bash
# 开发态（tsx 直跑源码，stdio 上跑 JSON-RPC）
QINGDAN_BASE_URL=http://127.0.0.1:3000 \
QINGDAN_TOKEN=<明文 token 或会话 cookie 都行，见下> \
pnpm -C packages/mcp dev
```

| 环境变量 | 默认 | 作用 | 依据 |
| --- | --- | --- | --- |
| `QINGDAN_BASE_URL` | `http://127.0.0.1:3000` | 后端地址，MCP 拼 `/api/v1/...` | `packages/mcp/src/server.ts:12`、`:29-32` |
| `QINGDAN_TOKEN` | 空 | 作为 `Authorization: Bearer` 发出去 | `packages/mcp/src/server.ts:30`、`packages/mcp/src/http.ts:42-43` |
| `QINGDAN_TENANT_ALLOWS_APPROVAL` | 非 `true` | 是否把 AI 禁用动作改判成「需人工审批」（`require-approval`）；仅改判，不会直接放行 | `packages/mcp/src/server.ts:31-32`、`packages/contracts/src/mcp-map.ts:32-35` |

- 服务名与版本：`new Server({name:'qingdan-mcp', version:'0.0.0'}, {capabilities:{tools:{}}})`（`packages/mcp/src/server.ts:36-39`）——**没有 resources / prompts 能力**，只有 tools。
- 诊断输出只写 stderr，stdout 留给 JSON-RPC（`packages/mcp/src/server.ts:78-79`）。自己包一层 wrapper 时不要把日志打到 stdout，否则协议直接坏掉。

### 2.2 工具清单从哪来

工具清单**不是手写的**，是注册表 169 条路由编译出来的（`packages/mcp/src/server.ts:33,41`）：

```
ROUTES（169 条，26 个实际使用域；27 个声明域 = 25 业务 + 2 开发者）
   └─ buildToolDefinitions(ROUTES, {tenantAllowsApproval})   packages/mcp/src/tools.ts:96-111
        ├─ name        = mcpToolName(route)                  packages/contracts/src/mcp-map.ts
        ├─ description = "METHOD PATH · scope=…" + 提示      packages/mcp/src/tools.ts:80-93
        ├─ inputSchema = 路径参数 + body + query 三块摊平     packages/mcp/src/tools.ts:63-78
        └─ annotations = readOnlyHint / destructiveHint / idempotentHint
```

`inputSchema` 的摊平规则（`packages/mcp/src/tools.ts:49-61`）：`path` 参数、`body` 字段、`query` 字段被合并进同一个 `properties` 对象，**路径参数一律声明成 `string` 且 required**（同文件 `:63-78`）。所以工具的入参不是「一个 body 对象」，而是「body 的字段散在顶层 + 路径参数也在顶层」。写 prompt 时要按扁平结构给参数。

### 2.3 工具名 ↔ operationId 映射

规则只有一条（`packages/contracts/src/mcp-map.ts`）：

- `mcpToolName(route) = 'qingdan_' + operationId.replace(/\./g, '_')`
- **唯一 override**：`workbench.todos.read` → `qingdan_todos_read`（`packages/contracts/src/mcp-map.ts:11`，产品口径 D89/#289，不要按规则硬算成 `qingdan_workbench_todos_read`）。
- openapi 里每个 operation 都带同一个值：`x-mcp-tool`（`packages/contracts/src/openapi.ts:107-111`）。

常见对照（其余 150 条按同一规则可推，或查 `pnpm openapi` 后的 `packages/contracts/openapi.json`）：

| operationId | MCP 工具名 | scope | 备注 |
| --- | --- | --- | --- |
| `sales.order.list.read` | `qingdan_sales_order_list_read` | `sales.read` | 只读，AI 允许 |
| `sales.order.ship` | `qingdan_sales_order_ship` | `sales.ship` | `ai.policy='forbid'`，MCP 默认拒 |
| `purchase.order.receive` | `qingdan_purchase_order_receive` | `purchase.approve` | 到货确认走 `approve`（D94） |
| `settlement.order.confirm` | `qingdan_settlement_order_confirm` | `settlement.approve` | `ai.policy='forbid'`，MCP 默认拒 |
| `product.create` | `qingdan_product_create` | `product.create` | AI 允许的写 |
| `platform.permission.update` | `qingdan_platform_permission_update` | `permission.update` | 唯一支持 `dryRun` 的写（见 §5.4） |
| `workbench.todos.read` | `qingdan_todos_read` | `workbench.read` | 唯一 override |

> 注意 operationId 的分段数**不统一**：列表是 `sales.order.list.read`（四段），写是 `sales.order.ship`（三段）。所以 `qingdan_sales_order_list_read` 与 `qingdan_sales_order_ship` 长的样子不一样——这不是笔误，工具名一律按 operationId 点转下划线来（`packages/contracts/src/mcp-map.ts`）。

> 完整 169 条的名单：构建后从注册表直接 dump——`pnpm -C packages/contracts build` 之后 `node -e "import('./packages/contracts/dist/registry.js').then(m=>console.log(m.ROUTES.length))"`；或看 `04-端点索引.md`（按 operationId 列全量；该表**没有** `x-mcp-tool` 列，工具名请从 `packages/contracts/openapi.json` 每个 operation 的 `x-mcp-tool` 字段取）。

### 2.4 MCP 拦截看的是 `ai.policy`，不是危险后缀

`CallToolRequestSchema` 的拦截只有一处（`packages/mcp/src/server.ts:47-53`）：

1. `mcpPolicy(route, allowApproval) !== 'allow'` → 立刻返回 `isError` 文本：「… 是危险动作，需人类审批后由人在 Web/CLI 执行（MCP 不代为审批）。」（`:48-53`）；
2. 否则 `callApi` 转发到 REST（`:58-64`）。

`mcpPolicy` 的判定（`packages/contracts/src/mcp-map.ts:32-35`）只读 `route.ai.policy` 与 `tenantAllowsApproval`：

- `route.ai.policy === 'allow'` → `allow`；
- 否则 `tenantAllowsApproval ? 'require-approval' : 'forbid'`。

所以 MCP **默认实际放行 82 条、拦截 87 条**，不是按危险后缀拦 22 条。`isDangerousOperation()`（`mcp-map.ts:22-26`，后缀词表 + `.permission.`）只用于工具的 `destructiveHint` 标注（`packages/mcp/src/tools.ts:113-116`），是**命名启发式**，不是授权依据，也不是 MCP 的拦截条件。

打开 `QINGDAN_TENANT_ALLOWS_APPROVAL=true` 只是把 87 条从 `forbid` 改判成 `require-approval`；`server.ts` 仍只放行 `allow`，**打开选项不等于可执行**，仍必须由人审批后在 Web/CLI 执行。

### 2.5 用 JSON-RPC 手动试一次

MCP 是 stdio 上的 JSON-RPC，最省事的验证是拿官方 inspector 或直接喂两条消息：

```jsonc
// 1) 列工具
{"jsonrpc":"2.0","id":1,"method":"tools/list"}
// 2) 调一个只读工具
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{
  "name":"qingdan_sales_order_list_read",
  "arguments":{"companyId":"<uuid>","page":1,"pageSize":20}
}}
```

`arguments` 是扁平对象：路径参数（如 `id`）、body 字段、query 字段平铺在同一层（`packages/mcp/src/tools.ts:49-61`）。

---

## 3. CLI

### 3.1 安装与登录

```bash
pnpm -C packages/cli build          # 产物 dist/bin.js
node packages/cli/dist/bin.js --help
# 或本地 link 成全局命令 qingdan
pnpm -C packages/cli link --global
```

**没有 `qingdan auth login`**。登录两步（都是 `platform` 域的路由，CLI 里落在 `employee` 组，因为路由的 `domain` 是 `employee`，见 `packages/contracts/src/routes.ts:129-172`）：

```bash
# 1) 发验证码（同号 60 秒一条、每天最多 10 条）
qingdan employee send --data '{"phone":"13800000000"}'

# 2) 登录（非生产环境固定码直通）
qingdan employee login --data '{"phone":"13800000000","code":"123456"}'

# 3) 确认身份与生效 scope
qingdan employee me
```

> 注意 CLI 目前**不保存 cookie**：`login` 的响应里若靠 Set-Cookie 下发会话，命令行下一次调用不会自动带上。脚本/CI 请先建 API Token，再用 `--token` 或 `$QINGDAN_TOKEN`（`packages/cli/src/cli.ts:81-87`）。
> 建 Token：`qingdan api_integration token-create --data '{"name":"ai-agent","scope":["sales.read"]}'`，明文只回一次（契约 `packages/contracts/src/routes.ts:201-212`）。

### 3.2 全局选项（`packages/cli/src/cli.ts:81-87`）

| 选项 | 说明 |
| --- | --- |
| `--base-url <url>` | 默认 `http://127.0.0.1:3000` |
| `--token <t>` | 缺省读 `$QINGDAN_TOKEN` |
| `--json` | 输出原始 JSON（脚本用） |
| `--dry-run` | **只对声明了 `dryRun` 的路由生效**（当前仅 `platform.permission.update`），其余路由忽略 |
| `--reason <r>` | 写进 `X-Reason`；`ai.reasonRequired` 的路由必填 |
| `--if-match <v>` | 写操作必带（缺失 → 428；不符 → 409） |
| `--idempotency-key <k>` | 幂等键，重试安全 |

请求头由 `packages/cli/src/http.ts:51-55` 统一加：`X-Client: cli`、`If-Match`、`Idempotency-Key`、`X-Reason`。

### 3.3 命令树怎么长出来的（读源码，不猜）

- 第一级 = `route.domain` 原值（26 个实际使用域：`sales` / `purchase` / `processing` / `internal_trade` / `settlement` / `commission` / `payment` / `billing` / `inventory_qty` / `inventory_flow` / `stocktake` / `product` / `customer` / `supplier` / `processor` / `employee` / `permission` / `company` / `audit` / `api_integration` / `workbench` / `profit_report`，以及 2 个开发者控制台域 `developer_customer_accounts` / `developer_tenants`；`stocktake_page` 只声明、无端点）。
- 第二级 = `buildActionNames()` 生成（`packages/cli/src/cli.ts:26-40`）：
  - 默认取 operationId 的**最后一段**（`sales.order.list` → `list`）；
  - **同一 domain 内末段撞名时，整个 domain 改用末两段 + `-` 连接**。

撞名的后果（真实、反直觉，必须记住）：

| domain | 真实 action 名（实测 dump） | 是否撞名 |
| --- | --- | --- |
| `sales`（11） | `list-read`、`order-create`、`detail-read`、`order-update`、`order-ship`、`order-complete`、`order-cancel`、`receipt-read`、`receipt-create`、`order-print`、`order-export` | 撞（`list.read` / `detail.read`），整组两段 |
| `purchase`（10） | `list-read`、`order-create`、`detail-read`、`order-update`、`order-ship`、`ship-revoke`、`order-receive`、`order-complete`、`order-cancel`、`order-export` | 撞，整组两段 |
| `product`（6） | `list-read`、`product-suggest`、`product-create`、`detail-read`、`product-update`、`product-delete` | 撞，整组两段 |
| `customer`（15） | `list-read`、`customer-create`、`detail-read`、`contact-list`、`summary-read`、`dedupe-list`、`dedupe-keep_separate`、`dedupe-reopen`、`dedupe-merge` … | 撞，整组两段 |
| `employee`（13） | `send`、`login`、`logout`、`me`、`read`、`create`、`update`、`disable`、`update_profile`、`sessions`、`revoke_session` | 不撞，单段 |
| `settlement`（4） | `list-read`、`detail-read`、`order-confirm`、`order-unsettle` | 撞，整组两段 |
| `workbench`（1） | `read` | 不撞，单段 |

（169 条全表见 `04-端点索引.md`；本表只列命名形态的代表。）

- 位置参数 = 路径参数，如 `qingdan sales detail-read <id>`（`packages/cli/src/cli.ts:96-116`）。
- 请求体走 `--data '<json>'`，查询串走 `--query '<json>'`（同段）。
- 子命令失败时按**错误码优先、HTTP 状态兜底**设置退出码（`packages/cli/src/cli.ts:137`、`packages/cli/src/exit.ts:20-23`）。

### 3.4 CLI 退出码（脚本判据）

| 退出码 | 含义 | 触发 |
| --- | --- | --- |
| 0 | 成功 | — |
| 1 | 其它错误 | 429 / 500 / 501、网络失败 |
| 2 | 用法错误 | 命令不存在、参数缺失（commander 自己抛） |
| 3 | 权限/身份 | 401 `UNAUTHENTICATED`、403 `FORBIDDEN`/`AI_ACTION_FORBIDDEN` |
| 4 | 入参/找不到 | 404 `NOT_FOUND`、422 `VALIDATION_FAILED`、428 `PRECONDITION_REQUIRED` |
| 5 | 冲突 | 409 `VERSION_CONFLICT`/`STATE_CONFLICT`/`IDEMPOTENCY_CONFLICT` |

真源：`packages/contracts/src/errors.ts:34-41`（`CLI_EXIT`）与 `packages/cli/src/exit.ts:11-23`。

---

## 4. MCP / CLI / REST 的分工

| 维度 | REST `/api/v1` | CLI `qingdan` | MCP `qingdan_*` |
| --- | --- | --- | --- |
| 面向 | 任何客户端 | 人 + 脚本 + CI | 大模型（工具调用） |
| 认证 | cookie `qingdan_session` 或 `Bearer` token | `--token` / `$QINGDAN_TOKEN` | `QINGDAN_TOKEN` → `Authorization: Bearer` |
| 能力面 | 169 条全量 | 169 条全量 | 169 条全量；默认 `ai.policy` 82 条 allow、87 条 forbid（MCP 默认只放行 82 条） |
| 危险动作 | 人类凭证可做 | 人类可做（等同 REST） | 非 `allow` 直接 `isError`；开审批选项也只到 `require-approval`，不等于可执行 |
| 版本校验 | 手写 `If-Match` | `--if-match` | 工具入参里传 `ifMatch` 或用 `If-Match` 语义字段（`packages/mcp/src/http.ts` 透传头） |
| 适合 | 集成、批处理 | 排障、运维、CI 断言 | 让模型「看数据、做低风险写入」 |

> 169 条里有 17 条是**开发者控制台接口**（`module: 'developer'`）：`openapi.json` 里 2 条发码/登录是 `security: []`，其余 15 条只声明 `adminCookieAuth`（生成源 `packages/contracts/src/openapi.ts:104`）。这 17 条都走独立分支并拒绝 `Authorization`；除 2 个公开发码/登录外，其余 15 条只认 `qingdan_admin_session`。员工 Cookie 与 AI `Authorization: Bearer` 都不能复用（`apps/api/src/platform/auth/plugin.ts:146-151`）。**不能拿控制台接口给员工/AI 补默认全权**；老板的 25 个业务域也不含它们（`apps/api/src/platform/authz/service.ts:116-128`）。

一句话选择：**给模型装 MCP；给人装 CLI；两者都不满足时（要流式、要事务、要自定义头）直接写 REST。**

---

## 5. AI 策略：`x-ai-policy`

### 5.1 三个取值

| 值 | 含义 | 谁执行 |
| --- | --- | --- |
| `allow` | AI 可执行 | 无额外拦截 |
| `require-approval` | 需要人类审批后才能执行 | MCP 侧：仅当 `QINGDAN_TENANT_ALLOWS_APPROVAL=true` 时降级成此值（`packages/contracts/src/mcp-map.ts:32-35`）；`server.ts` 仍只放行 `allow`，**不等于模型可执行** |
| `forbid` | AI 一律禁止 | MCP 默认拒绝；后端也 `assertHumanCredential()` → 403 `AI_ACTION_FORBIDDEN` |

> 注意：MCP 的 `mcpPolicy` 只看 `ai.policy`（allow 82 / forbid 87），不读 `isDangerousOperation`。打开审批选项只是让 87 条改判 `require-approval`，仍由 `server.ts` 的 `!== 'allow'` 分支拒绝。

契约字段：`ai: {policy, reasonRequired}`（`packages/contracts/src/registry.ts:11-43`），默认值是 **`policy='allow'`、`reasonRequired=false`**（`packages/contracts/src/registry.ts:55-68`）——也就是说「默认允许 AI」，禁止是逐条显式声明的。openapi 里每个 operation 都发射 `x-ai-policy`（`packages/contracts/src/openapi.ts:107-111`）。

### 5.2 现状统计（169 条路由实测）

| 指标 | 数量 |
| --- | --- |
| `ai.policy='forbid'` | **87 条**（其中 17 条是开发者控制台接口） |
| `ai.reasonRequired=true` | **57 条** |
| `requiresIfMatch=true` | **56 条** |
| `dryRun=true` | **1 条**（`platform.permission.update`） |
| `publicAccess=true` | 6 条（`platform.health.read`、`platform.openapi.read`、`payment.callback.receive`、`payment.mock.confirm`、`api_integration.admin_auth.code`、`api_integration.admin_auth.login`） |
| `isDangerousOperation=true` | 22 条（命名启发式，仅用于 `destructiveHint` 标注，**不是授权/MCP 拦截依据**） |

### 5.3 AI 默认被禁止的动作（D52 / D54）

被禁的**远不止**「危险动作」。按类别：

| 类别 | 代表 operationId | 依据 |
| --- | --- | --- |
| 认证 | `platform.code.send`、`platform.auth.login`、`platform.auth.logout` | `packages/contracts/src/routes.ts:129-162`（三条都 `ai:{policy:'forbid'}`） |
| 凭证 | `platform.token.create`、`platform.token.revoke` | `packages/contracts/src/routes.ts:201-234` |
| 授权 | `platform.permission.update`、`permission.position.*` | `packages/contracts/src/routes.ts:235-244` |
| 主数据删除/合并 | `*.delete`、`*.dedupe.merge` | D98/D102/D103（`docs/decisions.md:95,99,100`） |
| 单据流转 | 三张单据的 `create` / `ship` / `complete` / `cancel` | D85/D86/D94（`docs/decisions.md:83,84,91`） |
| 钱 | `settlement.order.confirm` / `.unsettle`、`commission.rate.create|delete`、`payment.request.create` | D82/D88/D101（`docs/decisions.md:80,86,99`） |
| 导出 | `sales.order.export`、`purchase.order.export`、`inventory.batch.export` | D96（`docs/decisions.md:93`）；用例断言 `assertHumanCredential`（`apps/api/src/modules/sales/usecases/sales-orders.ts:413`） |
| 本人敏感设置 | `platform.settings.request_phone_change|confirm_phone_change|revoke_session` | D97（`docs/decisions.md:94`） |

AI **可以**做的写，目前只有主数据与少量档案类：`product.create/update`、`customer.create/update`、`supplier.create/update`、`processor.create/update`、`platform.employee.update`、`platform.company.update`、`internal_trade.order.update`。

### 5.4 想给某个动作放开 AI？

不是改白名单文件，是**改护栏本身**（改契约 + 跑测试 + 走评审）：

1. 改 `packages/contracts/src/registry.ts` 里那条路由的 `ai` 字段（或删掉 `policy:'forbid'`，注意默认值是 `allow`，见 `packages/contracts/src/registry.ts:55-68`）；
2. 如果它属于 §5.3 的某一类（钱、单据流转、删除、导出、凭证、授权），**同时**要处理该类别在用例层的 `assertHumanCredential()`（例：`apps/api/src/modules/sales/usecases/sales-orders.ts:413`）——只改契约不改用例 = 声明允许、实际 403；
3. 后端已冻结：改这类东西按 `docs/BACKEND-FROZEN.md` 的流程走，不是发个 PR 就能合；
4. `dryRun` 的存在意义：允许「先演练」。当前只有 `platform.permission.update` 支持（`packages/contracts/src/registry.ts` 里 `dryRun: true` 的唯一一条），CLI 的 `--dry-run` 对它才有效（`packages/cli/src/cli.ts:113-114`）。

---

## 6. 给外部大模型的接入建议（工程口径）

1. **最小 scope**：Token 的 `scope` 只能是创建人已有权限的子集（`platform.token.create` 契约描述：「scope ⊆ 创建人授权，超出拒绝」，`packages/contracts/src/routes.ts:207`）。给模型一张只读 token，别复用管理员 token。
2. **只读优先**：先给 `<domain>.read`，只有确有必要才加 `<domain>.create/update`。注意 `read` 与 `read_all` 是两个动作：`read` 只能看自己可见范围，`?scope=all` 需要 `read_all`（否则 403，见 `06` 第 3 条）。
3. **写前先 GET 拿 version**：标 `x-requires-if-match: true` 的写路由（当前 56 条）要求 `If-Match`。正确姿势是 `GET 详情 → 取响应里的 `version` → `PATCH/PUT` 带 `If-Match: "<version>"``。**不要**让模型"猜"或复用上一轮的 version：不符就是 409 `VERSION_CONFLICT`，且 D60 明确「不自动重提」（`docs/decisions.md:64`）。
4. **危险动作不要交给模型自动决定**：`delete` / `approve` / `merge` / `ship` / `confirm` / `unsettle` / 导出——MCP 默认只放行 `ai.policy='allow'` 的 82 条，其余 87 条直接拒；打开审批选项也只是改判 `require-approval`，仍需人批，不等于可执行。后端同时对 AI 凭证返回 403 `AI_ACTION_FORBIDDEN`。设计交互时让模型只**提议**，由人在 Web/CLI 执行。
5. **重试要带幂等键**：所有带 `idempotent` 的路由，同键同体重放安全；同键不同体 → 409 `IDEMPOTENCY_CONFLICT`（`packages/contracts/src/errors.ts`）。
6. **写清 `X-Reason`**：57 条路由 `reasonRequired=true`，缺 reason 会被拒。模型生成的 reason 要能追溯到任务，不要写「用户要求」四个字。
7. **金额字段可能为 `null`**：没有 `view_price` 时金额是 `null`（D78/D79，`docs/decisions.md:76-77`），不是 0、也不报错。模型不要把 `null` 解释成"免费"。

---

## 7. 最小可复制流程

### 7.1 REST（curl，5 步跑通一次读 + 一次写）

```bash
BASE=http://127.0.0.1:3000/api/v1

# 1) 发码（非生产环境固定码直通）
curl -sS -X POST $BASE/auth/code -H 'Content-Type: application/json' \
  -d '{"phone":"13800000000"}'

# 2) 登录，存 cookie
curl -sS -c cookies.txt -X POST $BASE/auth/login -H 'Content-Type: application/json' \
  -d '{"phone":"13800000000","code":"123456"}'

# 3) 看身份与生效 scope（确认你有 sales.read / sales.update）
curl -sS -b cookies.txt $BASE/auth/me

# 4) 建一张只读+改单的 token（明文只回一次，记下来）
curl -sS -b cookies.txt -X POST $BASE/api-tokens -H 'Content-Type: application/json' \
  -d '{"name":"ai-agent","scope":["sales.read","sales.update"]}'

# 5) 列表 → 详情拿 version → 写
TOKEN=<上一步的明文>
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/sales-orders?companyId=<uuid>&page=1&pageSize=20"
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/sales-orders/<id>"
curl -sS -X PATCH -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'If-Match: "<详情里的 version>"' -H 'X-Idempotency-Key: <uuid>' \
  -d '{"remark":"AI 建议改备注"}' "$BASE/sales-orders/<id>"
```

### 7.2 CLI（同样的事）

```bash
qingdan --token $QINGDAN_TOKEN sales list-read --query '{"companyId":"<uuid>","page":1,"pageSize":20}'
qingdan --token $QINGDAN_TOKEN sales detail-read <id>
qingdan --token $QINGDAN_TOKEN sales order-update <id> \
  --if-match '<version>' --idempotency-key <uuid> --data '{"remark":"AI 建议改备注"}'
```

### 7.3 MCP 客户端配置（以支持 stdio 的客户端为例）

```jsonc
{
  "mcpServers": {
    "qingdan": {
      "command": "node",
      "args": ["D:/path/to/Qingdan/packages/mcp/dist/bin.js"],
      "env": {
        "QINGDAN_BASE_URL": "http://127.0.0.1:3000",
        "QINGDAN_TOKEN": "<只读 token>",
        "QINGDAN_TENANT_ALLOWS_APPROVAL": "false"
      }
    }
  }
}
```

---

## 8. 已知不一致（文档 vs 代码）

| 位置 | 写了什么 | 实际 | 处理 |
| --- | --- | --- | --- |
| `docs/api/cli.md`（272 行） | `qingdan auth login` / `--api-url` / `--file` / `--yes`、23 个动作 | 无 `auth` 组（用 `employee login`）、`--base-url`、`--data`、无 `--yes`、169 条命令 | **以本文与源码为准**，该文档待重写 |
| 本任务初始描述 | MCP 在 `apps/mcp`、CLI 在 `apps/cli` | `packages/mcp`、`packages/cli` | 已在本节 §0 更正 |
| `docs/decisions.md:56`（D52） | 「危险动作默认禁止 AI」 | 实际禁止面 87 条（allow 82）；「危险」22 条只是命名启发式，不是拦截集合 | 用 §5.3 的类别表，不要用「危险」二字反推 |
| `AGENTS.md`（项目根） | 「24 域 × 8 动作」 | 27 个声明域（25 业务 + 2 开发者）× 11 动作；员工/老板只有 25 个业务域（`packages/contracts/src/domains.ts:8-36`、`:75-91`、`:40-59`） | 以代码为准 |

---

## 9. 下一步读什么

- 权限为什么 403、scope 怎么给：`02-权限与身份模型.md`
- 报错怎么排：`06-错误码与排障手册.md`
- 哪些设计是刻意的（AI 禁止、脱敏、结算成本）：`07-踩坑与设计决策.md`

# 开发者控制台 · 管理员账号（前端先行）

> 状态：**原型**。2026-12-08 用户拍板前端先行 + mock；后端端点未实现，页面不能上生产。

## 1. 范围

- 页面：`/developer`（`apps/web/src/pages/developer/DeveloperConsolePage.tsx`），**只能直接访问 URL，暂无侧栏入口**（本轮用户未要求）。
- 功能：管理员账号列表、新建（姓名 + 手机号）、启用 / 停用。
- 不在本轮：登录页的开发者入口、侧栏入口、删除账号、改资料、重置凭据。

## 2. 权限口径（2026-12-08 用户拍板：复用 `api_integration`）

不新增 domain，不写职位判断（`apps/web/src/lib/developer-access.ts`）：

| 动作 | scope |
|---|---|
| 进控制台、看列表 | `api_integration.read` |
| 新建账号 | `api_integration.create` |
| 启用 / 停用 | `api_integration.update` |

已知代价：「API 与集成」和「管理员账号」共用一组授权，以后想拆开需要新增 domain（同时改 `packages/contracts/src/domains.ts` 与 `docs/decisions.md`）。

## 3. 后端已提供 / 待补

**后端已提供**：无。contracts、`apps/api`、migrations 里都没有管理员账号端点（2026-12-08 核实）。

**后端待补**（前端 `apps/web/src/api/admin-accounts.ts` 已按此形状预留，落地后只换实现）：

| 方法 | 路径 | action | 说明 |
|---|---|---|---|
| GET | `/api/v1/admin-accounts` | `api_integration.read` | 分页 `{ items, nextCursor }` |
| POST | `/api/v1/admin-accounts` | `api_integration.create` | body `{ name, phone }`；手机号重复 409 |
| PATCH | `/api/v1/admin-accounts/{id}` | `api_integration.update` | body `{ status }`，**If-Match** 版本号，不匹配 409 |

账号 / 权限域归 `docs/TEAM-PLAN.md` 中「账号 + 权限」负责人，后端实现请走 issue 派给对方，别越界代做。

**后端没有，所以前端不许画**：删除账号、改姓名 / 手机号、重置密码、账号级权限分配。

## 4. 前端文件

- `apps/web/src/api/admin-accounts.ts` —— 类型与接口；当前导出 mock 实现。
- `apps/web/src/api/admin-accounts.mock.ts` —— 内存 mock，错误语义对齐后端（409 / 404）。
- `apps/web/src/pages/developer/account-rules.ts`（+ `.test.ts`）—— 表单校验、手机号打码。
- `apps/web/src/lib/developer-access.ts` —— scope 判断。
- `apps/web/src/router/routes.ts`（`DEVELOPER_ROUTE`）、`router.tsx`（注册）、`layouts/AppLayout.tsx`（面包屑）。

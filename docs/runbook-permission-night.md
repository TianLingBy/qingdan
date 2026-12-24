# 权限链路修复验收（#562 / #566，2026-12-24 夜班）

## 口径
- **企业所有者**：免配业务全权、不可下调；只取 `BUSINESS_DOMAIN_KEYS`，不包含 `DEVELOPER_ONLY_DOMAIN_KEYS`（三个开发者专属域）。个人覆盖对老板不生效，前端不提供编辑入口。
- **覆盖边界**：只认岗位 `preset_key`（`manager` / `finance`）；自定义岗位（`preset_key IS NULL`）不按名称兜底，改名不改变边界。
- **契约校验**：`platform.permission.read`（`GET /api/v1/employees/{employeeId}/permissions`，`permission.read`）返回已落库差异项 `{ items: [{ domain, action, granted }] }`；无覆盖 `items: []`，401/403/跨租户或不存在 404；契约 `response.headers.ETag` 与 OpenAPI 均声明强版本 `ETag: "<employee.version>"`，响应体不变，旧的 `PATCH` 仍兼容缺省 If-Match。
- **读写独立**：员工页入口与面板按 `permission.read` / `permission.update` 分开判定；只有 read 可查看不可写，只有 update 保留独立写入语义但明确提示无法读取现有覆盖，无 read 不会把失败误报成「暂无覆盖」；身份加载中/失败不放行入口、不显示上一人数据。
- **写入语义不变**：`PATCH` 保留 dryRun、强 ETag/If-Match、版本冲突与审计；面板初次读取取得的 ETag（同事务一致快照）会用于首次提交，读后被他人修改会识别 409 并重读最新；有读权限者在首次读取 pending/失败/缺有效 ETag 或冲突重读失败时禁止保存/预览（不发无版本请求），只有 `permission.update` 无 `permission.read` 的独立写语义保持；冲突后重读失败/没有新 ETag 时禁止继续提交，避免悄悄变成无版本覆盖。
- **写成功后读取区分**：仅写无读用户 PATCH 成功后不发无权 GET，明确提示“已保存并立即生效，但缺少 permission.read 无法读回当前覆盖”，不把旧/空状态伪装成当前覆盖（计数显示 —），清已提交草稿并采用 PATCH 响应新 ETag；有读写用户 PATCH 成功但重读失败时区分“已写入/未能确认”（`saved-unverified`），清草稿、清过期覆盖展示与旧 ETag、禁止保存/预览，关闭重开重读拿到有效强版本 ETag 后才可再保存；真正 PATCH 失败/409 则保留待核对草稿与旧版本（409 重读成功更新 ETag，失败禁重试）。
- **ETag 强版本统一判定**：`api/platform.ts` 与面板统一要求双引号数字强版本（`"<数字>"`）；缺失、空字符串、空白、弱 ETag（`W/"..."`）、无引号或格式错误一律视为不可用。初读、冲突重读、保存重读均走同一判定；无效 If-Match 不发送；仅写无读仍可独立保存（响应 ETag 无效时只不采用版本，不阻断写入）；有读写者遇无效 ETag 禁止无版本 PATCH。
- **岗位模板与看价（D4）**：写入口仍禁空模板与 `view_price`；读响应可表达新开户空模板与历史/预设既有 `view_price`。更新其它动作时后端保留既有 `view_price`、不误删；前端看价列只读并提示到员工个人覆盖设置加减；删光可写动作时提交前明确提示并禁用保存；`seed` 与写校验未放宽。
- **默认首行与草稿绑定**：进入权限页不点标签直接编辑默认首行并保存，成功清草稿且只写一次；草稿首次编辑即绑定目标 `positionId` 与当时 `version`，后台刷新重排/推进版本不用新 `version` 搭旧草稿、不写到新首行；409 明确提示并重读最新、清旧草稿，核对后重编重试；两窗口同版冲突首次保存 409 不覆盖、重读后重试合并。

## 自动化测试入口
- 契约词表交叉断言：`pnpm -C packages/contracts exec vitest run src/domains.test.ts src/registry.test.ts`
- 动作敏感 route-scope 对账：`pnpm -C apps/api exec vitest run src/platform/http/route-scope.test.ts`
  - 覆盖全部 177 条非 `publicAccess` 路由，要求 handler 可达闸门同时匹配 `route.domain` + `route.action`；`ship` 不能由 `update`/`view_price` 等相邻动作替代。
  - 合法例外（`EXEMPT_ROUTES`）、动态派发（`HANDLER_OVERRIDES` / `DYNAMIC_SCOPE_DOMAIN`）均在测试源码逐项写明理由。
- 覆盖边界与读端点 API：`pnpm -C apps/api exec vitest run src/modules/platform/permission-overrides.test.ts src/platform/authz/service.test.ts`
- 合成 1 主账号 + 6 零授权员工全链路（个人/岗位/空岗位个人授权、看价/经手人/导出/发货分别授权、跨户、developer 422、dryRun/ETag/审计）：`pnpm -C apps/api exec vitest run src/modules/platform/permission-synthetic.test.ts`
- 同岗位六人零授权隔离（只给一人个人授权不影响另五人）：`pnpm -C apps/api exec vitest run src/modules/platform/permission-same-position.test.ts`
- 读写独立（只写无读的调用者 PATCH 可写、GET 仍 403）：`pnpm -C apps/api exec vitest run src/modules/platform/permission-write-only.test.ts`
- 岗位模板看价与空模板契约/接口：`pnpm -C packages/contracts exec vitest run src/positions.test.ts`；`pnpm -C apps/api exec vitest run src/modules/platform/positions.test.ts`
- Web 面板与读回：`pnpm -C apps/web exec vitest run src/api/platform.test.ts src/pages/employees/PermissionOverridePanel.test.tsx src/pages/employees/EmployeesPage.test.tsx src/pages/permissions/PermissionsPage.test.tsx`
- 浏览器静态回归（需先 `pnpm -C apps/web build`）：
  - `node tests/permission-override.e2e.mjs`
  - `node tests/permission-access.e2e.mjs`（只读入口、无 read 独立写且保存后零无权 GET/采用响应新 ETag/零重复 PATCH、GET 失败不误报为空、初读 pending/失败/ETag 缺失/空字符串/空白/弱/格式错误禁止无版本写入且零 PATCH、有效强 ETag 头可保存、初读 ETag 首次提交 409 并保留草稿、冲突重读失败或弱 ETag 保留草稿且禁重试零重复 PATCH、保存重读弱 ETag 不采用无效头而回退 PATCH 强版本、两窗口先读同版→A 保存→B 首次 409 不覆盖→刷新重提、有读写 PATCH 成功重读失败清草稿/清旧 ETag/禁重复 PATCH 重开读有效版本后按新版本保存、真正 PATCH 失败保留草稿与旧版本重试、身份失败）
  - `node tests/permissions-matrix.e2e.mjs`（默认首行不点标签直接编辑；岗位模板编辑切换目标不把草稿写到别的岗位；保存进行中切目标、释放 A 慢响应并等待刷新完成后 B 草稿仍在且可正确保存；列表刷新缺失所选岗位不落到第一个岗位）
  - `node tests/permissions-default-draft.e2e.mjs`（默认首行直接编辑保存成功清草稿只写一次；后台刷新重排/推进版本后草稿仍绑定原目标和原版本、409 明确重读重试；两窗口冲突不覆盖、重读后重试合并）
  - `node tests/permissions-view-price.e2e.mjs`（既有看价只读展示/保存保留、空模板不凭空加看价、删光可写动作前提示且零 PATCH）
  - `node tests/inventory-shell-highlight.e2e.mjs`
- 真实隔离 PG18 低权 + 实际 API + Vite + Chrome（脚本强制库名 `qingdan_perm_night`，只用合成数据）：
  - 准备：独立 PostgreSQL 18 临时库 `qingdan_perm_night`，执行迁移；创建登录低权角色 `qingdan_app`（需 `GRANT SELECT ON schema_migrations`，保留迁移默认 grants）与 `qingdan_writer_login`（成员 `qingdan_tenant_writer`）；不连接任何真实业务库。
  - 环境变量：`QINGDAN_PERMISSION_ADMIN_DB` / `QINGDAN_PERMISSION_APP_DB` / `QINGDAN_PERMISSION_WRITER_DB`（指向 `qingdan_perm_night`）；可选 `CHROMIUM_PATH`、端口变量。
  - 命令：`node tests/permission-night-pg.mjs` → `PERMISSION_NIGHT_PG_PASS`（104 项检查，含只读员工查看面板/不能写、初读 pending 时保存禁用零 PATCH 且释放后按 GET ETag 保存、浏览器初读 ETag 首次提交 409 重读最新、两窗口同版读取→A 保存→B 首次 409 不覆盖→刷新重提合并、岗位既有看价保留/空模板读回/删光可写动作阻止提交、默认首行直接编辑遇外部并发冲突不覆盖并重读重试合并）。
- 真实 PG 并发/双身份回归（同一隔离库）：
  - `QINGDAN_TEST_DB=<专用库 URL> pnpm -C apps/api exec tsx src/platform/db/db-concurrency.integration.ts` → 6 passed。
- 双身份与库存回归：`pnpm -C apps/api exec vitest run src/modules/developer/dual-identity.test.ts src/modules/developer/developer-password.test.ts src/modules/platform/employee-password-ops.test.ts src/modules/platform/password-login.test.ts`；浏览器 `node tests/developer-login.e2e.mjs`、`node tests/developer-password.e2e.mjs`、`node tests/inventory-shell-highlight.e2e.mjs`。

## 已知非目标 / 事实说明
- `/auth/me` 契约本就不下发 `canViewHandler` 字段（仅 Principal 内部有）；「看经手人」由具体单据/导出接口按 `view_handler` 权限点决定字段可见性，权限判定仍只认 scope，不按岗位名。
- 岗位模板 API 按既有 D4 契约不接受 `view_price`（看价单独走个人覆盖/数据可见性权限点）；未放宽该限制。
- 本轮未改业务口径、冻结守卫、基线，不提交/推送/合并，不部署、不连真实库。

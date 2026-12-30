# 开发者后台账号（#597）

本功能的授权来源是 #597；不随 #596 的前端原型部署。平台名册不是员工目录，管理员不属于任何业务公司。即使某员工持有 `api_integration.*`，员工凭证也不是控制台凭证；控制台凭证同样不能请求公司的业务或数据。

> 现状说明（历史边界与现行批准方案）：本文保留 #597 的账号名册与历史决策记录（如“独立短信入口为默认”“开发者内测密码登录默认关闭、仅本地候选”“开发者后台绝不开放公网”）；这些历史限制不再作为当前上线依据。现行 #659 批准方案为：经员工站点现有公网 HTTPS 443 同源 `/developer/login` 在**通过全部上线门禁后**开放，**当前部署尚未执行、公网运维入口仍关闭**；生产关闭运维短信发送与短信登录；登录须独立运维密码 + 第二因素（受控初始化、首次强制改密、绑定/确认 10 个一次性恢复码、后续动态码；单码恢复只允许重新绑定不直接进后台；人工核验重置仅走受控 CLI）；受控预置 1+7 中 7 个子账号建立即停用、无密码/会话/额外授权，逐人授权与启用；密钥独立受限文件、独立备份、轮换保留旧版本；来源与账号限流、脱敏审计；专用最小权限写通道与员工密码开关独立；失败先封闭公网入口再回退。详见 `docs/runbook-developer-password-dual-identity.md` 与 `docs/superpowers/{specs/2026-12-30-developer-public-mfa-design,plans/2026-12-30-developer-public-mfa}.md`。

## 对接约定

- 管理员现行登录（部署尚未执行）：在 `/developer/login` 输入手机号与独立运维密码，通过第一步后仅建立 5 分钟服务端挑战；受控初始化账号须在截止内完成首次强制改密并绑定验证器、确认一次性恢复码，已绑定账号须输入动态码；生产关闭运维短信发送与短信登录，旧密码登录及首次改密均不得直接签发运维会话。历史内测密码开关 `DEVELOPER_PASSWORD_LOGIN_ENABLED` 与 `EMPLOYEE_PASSWORD_LOGIN_ENABLED` 独立且默认 `false`，不代替现行第二因素要求；均不使用员工登录凭证。普通用户沿用现有登录及公司范围：租户所有者看本租户公司，其他员工看绑定公司。
- 平台名册使用 `GET/POST /api/v1/admin-accounts` 和 `PATCH /api/v1/admin-accounts/{id}`。读取、创建和启停分别检查 `api_integration.read/create/update`。创建时传姓名和手机号；响应只展示打码手机号。修改状态要带版本号 If-Match。
- 平台与员工手机号默认互斥（含并发写入）；仅在受控运维核实本人并显式写入双身份授权后，同一手机号才可同时对应一个员工账号和一个开发者账号，且授权绑定两侧具体账号 id，换号/删除/号码复用不继承。后建账号默认只读；没有公开注册、在线自助提权或按同号自动绑定/同步密码/授予权限。首个账号开通和后续明确授予维护权限走受控运维流程。停用管理员时撤销其控制台会话；重新启用不恢复原会话。
- 系统必须保留至少一个启用且能维护名册状态的管理员。只要一方身份不匹配、权限不足或账号已停用，都不能靠改页面地址绕过。
- 受控预置 1+7：上线前复核唯一企业、1 名在职企业主账号、7 名普通员工和空运维名册，差异即停；7 个子账号建立即停用、无密码/会话/额外授权，须逐人受控授权、单独启用并签发初始凭据后才能登录。员工密码与现有业务权限不变；主账号真实首次绑定由本人完成。
- 密钥与备份边界：`DEVELOPER_MFA_KEY_FILE` 为独立版本化受限文件（普通文件、非空且 ≤16KiB、严格 schema、最多 16 个版本、32 字节密钥且 `activeVersion` 存在；非 Windows 要求 POSIX 权限仅运行用户可读，`mode & 077 == 0`），不进数据库/源码/镜像/仓库；独立备份并验证可恢复，轮换时新增版本、提高 `activeVersion` 并**保留旧版本**以解密旧密文。
- 限流与审计边界：账号密码失败限流之外另按可信来源与账号限流；单挑战连续失败 5 次失效，重开挑战不清零账号级计数；对失败聚集、新设备、恢复/重绑仅在运维后台显示脱敏提醒，不接外部短信/邮件；审计仅留动作/时间/结果/内部关联/固定原因码，不记验证材料、二维码、完整手机号、Cookie 或请求体，响应 `no-store`。
- 写通道与失败回退：普通请求走 `DATABASE_URL`（应用角色）；专用最小权限 `DEVELOPER_TENANT_WRITE_DATABASE_URL`（`qingdan_tenant_writer` 角色，只执行固定 SECURITY DEFINER 函数）只用于 `apps/api/src/modules/developer/routes.ts` 中的固定写入：运维子账号可委派 7 项权限修改、独立员工临时密码签发开关设置、整户开户、整户停用/恢复、客户改名、员工改名。员工临时密码签发（`POST /api/v1/developer/customers/{tenantId}/employees/{employeeId}/temporary-password`）、员工创建、员工启停、管理员名册/认证/MFA 等其他写入均走普通应用连接，不使用该写连接；它不是通用员工权限或业务写连接，也不是 `ADMIN_OPS_DATABASE_URL` 高权运维连接，未配置时上述固定写入不可用且不回退普通连接。该写通道与 `EMPLOYEE_PASSWORD_LOGIN_ENABLED`/`DEVELOPER_PASSWORD_LOGIN_ENABLED` 等开关相互独立；敏感写需再次验证新的动态码并保留 scope、强 `If-Match` 与事务内复核（读取、退出与 D111 只读上下文不额外要动态码）。发布失败先关闭公网运维页面与 API，再回退兼容版本；绝不向公网恢复旧单因素登录，不自动回滚数据库。

## 前端与运维交接

- 现行认证接口（开发者模块同源校验、独立 Secure/HttpOnly/SameSite=Strict/无 Domain Cookie、响应 `no-store`）：受控登录 `POST /api/v1/developer/auth/password/login`；挑战/绑定/确认 `POST mfa/setup`、`mfa/verify`、`mfa/recover`、`mfa/ack`、`mfa/cancel`；已绑定换批 `POST mfa/regenerate`；退出 `POST logout`、`POST logout-all`；当前身份 `GET me`；安全提醒 `GET security-events`（同一 `/api/v1/developer/auth` 前缀）。未完成验证前不得读取身份、工作台或账号数据；密码与首次改密只返回下一步状态，不直接签发会话。旧 `POST /api/v1/developer/auth/code`、`POST login` 仅保留非生产合成测试兼容，生产及显式配置 MFA 的环境停用（403）。不要从员工的 `/auth/me` 推断开发者身份。前端已按真实接口接入（不再用 mock）；敏感写携带 `X-Developer-TOTP`，手动 D111 选户/选公司/清除可带 `X-Developer-Interaction: manual`，自动重读不带且任何读取/自动重读均不带动态码；目录 409 继续按强版本/重号语义处理。
- 构建后由授权运维人员执行 `node apps/api/dist/modules/developer/accounts-ops.js`，提供单独的 `ADMIN_OPS_DATABASE_URL`，通过标准输入传入一条 JSON。首次开通的字段是 `op: bootstrap`、`name`、`phone`；修改授权有旧版 `op: grant`（`id`、`action: create 或 update`、`granted`）与独立域 `op: grant-scope`（`id`、`scope`、`granted`，白名单固定 11 项，见下）。没有公开注册或授予管理权限的 HTTP 端点，不要把运维连接传给应用容器。
- 现行公网方案停用生产运维短信与短信登录，不接入外部短信/邮件提醒；上线仍需独立批准并通过隔离 PostgreSQL 18 验收、构建/契约/完整门禁/CI/冻结路径审查、备份可恢复、密钥独立保管及外部 HTTPS/匿名隔离/员工端回归等门槛；本文不是上线记录。
- 同号双身份、现行公网 MFA 方案、历史内测密码边界、受控初始化/人工核验重置、密钥备份轮换与失败回退见 `docs/runbook-developer-password-dual-identity.md`。

## 客户账号目录（#600）：部署前检查

这里的「客户」是使用轻单的单位，不是客户自己的往来单位，也不是上面的后台人员名册。在 `/developer/customers` 开户时只填**客户姓名、公司名称、手机号**；同一个姓名用于目录名称和首位主账号。开户表单不承担改写既有客户；改名走独立的两个 PATCH（都要求强 `If-Match`，成功 200 + 新 ETag）：

- `PATCH /api/v1/developer/customers/{tenantId}/name`，body `{ "name": "…" }`，权限 `developer_tenants.update`（与整户暂停/恢复同一授权）。**客户名与首位 owner 姓名在同一事务同步改**，公司名/手机号/状态/授权/其他员工不动；响应 `{ tenantId, name, version }`。
- `PATCH /api/v1/developer/customers/{tenantId}/employees/{employeeId}/name`，body `{ "name": "…" }`，权限 `developer_customer_accounts.update`（与个人停用同一授权）。**只允许非 owner**，跨户 id 一律 404，owner（含首位/其他 owner）不能走这条；响应复用目录员工实体。
- 两项授权不互授、不新增 scope：能停整户才改客户名，能停员工才改普通员工名。姓名 trim 后 1..64；缺 If-Match 428、旧版本 409、无权 403、无可信首位 owner 证据 409 并整笔回滚。

- 应用仍通过 `DATABASE_URL` 处理普通请求。`DEVELOPER_TENANT_WRITE_DATABASE_URL` 是单独的最小权限连接身份（仅 `qingdan_tenant_writer` 角色，只执行固定 SECURITY DEFINER 函数），用于 `apps/api/src/modules/developer/routes.ts` 中：运维子账号可委派 7 项权限修改（`PATCH /api/v1/admin-accounts/{id}/permissions`）、独立员工临时密码签发开关（`PATCH /api/v1/admin-accounts/{id}/employee-password-grant`）、整户开户（`POST /api/v1/developer/customers`）、整户停用/恢复（`PATCH /api/v1/developer/customers/{tenantId}/status`）、客户改名（`PATCH /api/v1/developer/customers/{tenantId}/name`）、员工改名（`PATCH /api/v1/developer/customers/{tenantId}/employees/{employeeId}/name`）。员工临时密码签发（`POST /api/v1/developer/customers/{tenantId}/employees/{employeeId}/temporary-password`）、员工创建（`POST /api/v1/developer/customers/{tenantId}/employees`）、员工启停（`PATCH /api/v1/developer/customers/{tenantId}/employees/{employeeId}/status`）等不使用该写连接，而走普通应用连接。它不是迁移账号、不是 `ADMIN_OPS_DATABASE_URL` 高权运维连接，也不是给员工授予权限或业务写权限的通用连接；不要使用 `ADMIN_OPS_DATABASE_URL` 或让普通应用连接继承该角色。未配置专用连接时上述固定写入不可用，不会回退到普通连接。
- 数据库身份不代替开发者本人授权；管理 CLI 授权、界面逐人可委派权限、独立员工临时密码签发开关和 D111 只读上下文边界彼此分离，不能混用：
  - **受控运维 CLI（`grant-scope`）固定 11 项**：`developer_customer_accounts.read|create|update`、`developer_tenants.create|update`、`developer_access.read|update`、`developer_employee_login.read`、`developer_employee_password.update`、`developer_overview.read`、`developer_audit.read`（`apps/api/src/modules/developer/accounts-ops.ts` 的 `OPERATOR_SCOPE_COLUMNS`）。CLI 只映射固定列，不接受列名/SQL 片段，未知 scope 或多余字段直接拒绝。旧 `op: grant` + `action: create|update` 仍然兼容，但它只改 `api_integration.create/update` 名册授权，不属于上述 11 项，也不会被上述 11 项隐式改动。
  - **界面逐人可委派权限固定 7 项**：`api_integration.create`、`api_integration.update`、`developer_customer_accounts.read|create|update`、`developer_tenants.create|update`。`GET/PATCH /api/v1/admin-accounts/{id}/permissions` 只管理受控预置子账号（读取允许启用中/停用快照，PATCH 仅限已停用子账号），PATCH 为固定完整集、强 `If-Match`、不自动启用、不得转授自己未拥有的权限；不包含 `developer_access.*`、`developer_business.read`、`api_integration.read`、CLI 专属的其余授权或任何员工权限。不能用七项接口授予/撤销 CLI 专属项，也不能用 CLI 11 项代替七项完整集。
  - **独立签发开关不属于可委派 7 项**：`canIssueEmployeePassword` 由唯一预置主账号本人经独立接口 `PATCH /api/v1/admin-accounts/{id}/employee-password-grant`（强 `If-Match`、目标为停用预置子账号）设置，七项权限 PATCH 不读写也不改变它；对应授权 `developer_employee_password.update` 只能由受控 CLI 在 11 项内预置授予主账号，二者不能混用。员工临时密码签发本身走普通应用连接，不使用该专用写连接。
  - **D111 只读上下文独立**：`developer_business.read` 仅通过受控运维指定唯一主账号并逐公司显式授权启用，不属于 CLI 11 项或界面 7 项，不授予任何员工业务写权限；D111 的选户/选公司/清除只改变只读业务上下文，不重复要求动态码，且清除/切户/登出/撤权后旧选择不得再生效，保持只读上下文边界。

  ```sh
  # 授予（撤销时把 granted 改成 false）
  echo '{"op":"grant-scope","id":"<admin_account id>","scope":"developer_customer_accounts.read","granted":true}' \
    | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/accounts-ops.js
  ```

- 授权/状态实际变化的会话影响：权限虽每请求现算，但任何 `admin_account` 权限列或状态的实际变更（包括 `grant-scope` 11 项授予/撤销、旧 `op: grant`、界面七项 PATCH、独立签发开关、管理员启停）都会触发 `20261230000500_developer_mfa.sql` 的 `developer_mfa_account_security_change` 触发器及对应固定写函数，在同一事务撤销目标全部未撤销 `admin_session`、活跃 `admin_mfa_challenge` 并删除待绑定 `admin_mfa_enrollment`；目标必须重新登录并重新完成第二因素验证，旧会话不能继续使用，不能免重登继续访问。幂等无实际变化不触发；其他账号、员工会话和业务权限不受影响。审计只记录操作者、账号 id 与授权项，不写手机号或凭据。运维连接必须是专用高权限身份：共享应用角色对授权列没有 UPDATE 权限，尝试会被数据库拒绝。没有在线自助授权、没有默认升级，也不要走前端页面。
- 先运行数据库迁移，再启动 API。须包含 `20261208001100_tenant_status_login_scope.sql`：旧版本整户停用可能一并作废换号流程中的验证码。验收时用两家虚构客户，确认整户恢复后旧登录仍无效、单独停用的员工仍不能登录，另一家客户不受影响。不要用正式账号做停用演练。

## 验证码记录清理（留存）

- `admin_login_code` 满 24 小时（含恰好 24 小时，按数据库时钟比较 `created_at`）整行物理删除，已登记与未知号码一致；只删该表，不动会话、管理员名册和员工登录验证码。清理入口 `purgeAdminLoginCodes` 不接受截止时间，迁移内 `admin_login_code_purge()` 固定 24 小时谓词，仅授 `qingdan_app` 执行权，没有 HTTP 接口。
- 真实服务进程启动成功且配置了数据库时先补清一次，之后每小时一次；同一进程不重叠，失败只记不含手机号/IP/验证码的错误并在下一周期重试；关闭时先停新任务并等待在途清理，再关数据库。
- 健康运行时记录留存约 24～25 小时；进程停机、数据库不可用或连续清理失败会延长留存（延迟随停机时长增长），恢复后由启动补清或下一小时任务追上，不会因此漏删。

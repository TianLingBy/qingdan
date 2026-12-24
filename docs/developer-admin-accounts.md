# 开发者后台账号（#597）

本功能的授权来源是 #597；不随 #596 的前端原型部署。平台名册不是员工目录，管理员不属于任何业务公司。即使某员工持有 `api_integration.*`，员工凭证也不是控制台凭证；控制台凭证同样不能请求公司的业务或数据。

## 对接约定

- 管理员通过独立短信验证码入口登录（默认），可选择启用默认关闭的开发者内测密码登录；均不使用员工登录凭证。普通用户沿用现有登录及公司范围：租户所有者看本租户公司，其他员工看绑定公司。
- 平台名册使用 `GET/POST /api/v1/admin-accounts` 和 `PATCH /api/v1/admin-accounts/{id}`。读取、创建和启停分别检查 `api_integration.read/create/update`。创建时传姓名和手机号；响应只展示打码手机号。修改状态要带版本号 If-Match。
- 平台与员工手机号默认互斥（含并发写入）；仅在受控运维核实本人并显式写入双身份授权后，同一手机号才可同时对应一个员工账号和一个开发者账号，且授权绑定两侧具体账号 id，换号/删除/号码复用不继承。后建账号默认只读；没有公开注册、在线自助提权或按同号自动绑定/同步密码/授予权限。首个账号开通和后续明确授予维护权限走受控运维流程。停用管理员时撤销其控制台会话；重新启用不恢复原会话。
- 系统必须保留至少一个启用且能维护名册状态的管理员。只要一方身份不匹配、权限不足或账号已停用，都不能靠改页面地址绕过。

## 前端与运维交接

- 短信入口：`POST /api/v1/developer/auth/code`，返回已受理不等于已送达。登录、查询当前身份、退出分别用 `POST login`、`GET me`、`POST logout`（同一路径前缀）。不要从员工的 `/auth/me` 推断开发者身份。前端原型仍用 mock；要联调需切换为上述真实接口，并按目录的 409 响应判断重号或版本冲突。
- 构建后由授权运维人员执行 `node apps/api/dist/modules/developer/accounts-ops.js`，提供单独的 `ADMIN_OPS_DATABASE_URL`，通过标准输入传入一条 JSON。首次开通的字段是 `op: bootstrap`、`name`、`phone`；修改授权的字段是 `op: grant`、`id`、`action: create 或 update`、`granted: true 或 false`。没有公开注册或授予管理权限的 HTTP 端点，不要把运维连接传给应用容器。
- 生产接入仍需真实短信发送渠道与独立上线批准；本文不是上线记录。
- 同号双身份与开发者独立内测密码登录（默认关闭、仅本地候选、开发者后台绝不开放公网）见 `docs/runbook-developer-password-dual-identity.md`。

## 客户账号目录（#600）：部署前检查

这里的「客户」是使用轻单的单位，不是客户自己的往来单位，也不是上面的后台人员名册。在 `/developer/customers` 开户时只填**客户姓名、公司名称、手机号**；同一个姓名用于目录名称和首位主账号。开户表单不承担改写既有客户；改名走独立的两个 PATCH（都要求强 `If-Match`，成功 200 + 新 ETag）：

- `PATCH /api/v1/developer/customers/{tenantId}/name`，body `{ "name": "…" }`，权限 `developer_tenants.update`（与整户暂停/恢复同一授权）。**客户名与首位 owner 姓名在同一事务同步改**，公司名/手机号/状态/授权/其他员工不动；响应 `{ tenantId, name, version }`。
- `PATCH /api/v1/developer/customers/{tenantId}/employees/{employeeId}/name`，body `{ "name": "…" }`，权限 `developer_customer_accounts.update`（与个人停用同一授权）。**只允许非 owner**，跨户 id 一律 404，owner（含首位/其他 owner）不能走这条；响应复用目录员工实体。
- 两项授权不互授、不新增 scope：能停整户才改客户名，能停员工才改普通员工名。姓名 trim 后 1..64；缺 If-Match 428、旧版本 409、无权 403、无可信首位 owner 证据 409 并整笔回滚。

- 应用仍通过 `DATABASE_URL` 处理普通请求。整户开户和停用、恢复另外需要 `DEVELOPER_TENANT_WRITE_DATABASE_URL`：使用单独的最小权限连接身份，只赋予执行固定整户函数所需的 `qingdan_tenant_writer` 角色。它不是迁移账号；不要使用 `ADMIN_OPS_DATABASE_URL` 或让普通应用连接继承该角色。未配置专用连接时，整户写入不可用，不会回退到普通连接。
- 数据库身份不代替开发者本人授权：`developer_tenants.create/update` 控制开户和整户状态；`developer_customer_accounts.read/create/update` 控制目录和员工账号。五项独立域只能通过受控运维 CLI 授予/撤销，不能用旧 `grant` 或任何 HTTP 端点授予：

  ```sh
  # 授予（撤销时把 granted 改成 false）
  echo '{"op":"grant-scope","id":"<admin_account id>","scope":"developer_customer_accounts.read","granted":true}' \
    | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/accounts-ops.js
  ```

  白名单固定为 `developer_customer_accounts.read|create|update` 与 `developer_tenants.create|update` 五项；CLI 只映射固定列，不接受列名/SQL 片段，未知 scope 或多余字段直接拒绝。旧 `op: grant` + `action: create|update` 仍然兼容，但它只改 `api_integration` 名册授权、不会授予上述五项，也不会被上述五项影响。撤销在**下一次请求**生效（权限每请求现算），不需要重新登录；其他四项/其他人不受影响。审计只记录操作者、账号 id 与授权项，不写手机号或凭据。运维连接必须是专用高权限身份：共享应用角色对授权列没有 UPDATE 权限，尝试会被数据库拒绝。没有在线自助授权、没有默认升级，也不要走前端页面。
- 先运行数据库迁移，再启动 API。须包含 `20261208001100_tenant_status_login_scope.sql`：旧版本整户停用可能一并作废换号流程中的验证码。验收时用两家虚构客户，确认整户恢复后旧登录仍无效、单独停用的员工仍不能登录，另一家客户不受影响。不要用正式账号做停用演练。

## 验证码记录清理（留存）

- `admin_login_code` 满 24 小时（含恰好 24 小时，按数据库时钟比较 `created_at`）整行物理删除，已登记与未知号码一致；只删该表，不动会话、管理员名册和员工登录验证码。清理入口 `purgeAdminLoginCodes` 不接受截止时间，迁移内 `admin_login_code_purge()` 固定 24 小时谓词，仅授 `qingdan_app` 执行权，没有 HTTP 接口。
- 真实服务进程启动成功且配置了数据库时先补清一次，之后每小时一次；同一进程不重叠，失败只记不含手机号/IP/验证码的错误并在下一周期重试；关闭时先停新任务并等待在途清理，再关数据库。
- 健康运行时记录留存约 24～25 小时；进程停机、数据库不可用或连续清理失败会延长留存（延迟随停机时长增长），恢复后由启动补清或下一小时任务追上，不会因此漏删。

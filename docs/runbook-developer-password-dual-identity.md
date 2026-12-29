# 同号双身份与开发者内测密码登录（本地候选运维说明）

> 状态：仅本地候选，未部署、未合并、未推送。开发者后台绝不开放公网；双身份与开发者密码变更须先审查后再考虑部署。不要写入真实姓名、手机号、密码或凭据到仓库、工单、日志、聊天回报。

## 开关与边界

- `EMPLOYEE_PASSWORD_LOGIN_ENABLED` 与 `DEVELOPER_PASSWORD_LOGIN_ENABLED` 是两个独立开关，默认都为 `false`；员工入口在 `/login`，开发者入口在 `/developer/login`，互不代开。
- 开发者密码登录只对**已存在且启用中**的 `admin_account` 开放；没有注册、没有自动绑定、没有从员工主账号提升、没有权限授予或密码同步。
- 两域完全隔离：`employee_password` / `password_login_attempt` / `session` / `qingdan_session` 与 `admin_password` / `admin_password_login_attempt` / `admin_session` / `qingdan_admin_session` 各自独立；改密、重置、退出、停用只撤销本域会话，不读取对方 Cookie/凭据。短信验证码流程保持原样。
- 登录失败统一 `401 UNAUTHENTICATED` 不区分未知号/错密码/停用/过期；失败限流按域独立计数（同一域 15 分钟内 5 次失败后 429）；审计只写账号 id/动作/结果，不写手机号、密码、哈希或 Cookie。
- 开发者接口契约：`GET /api/v1/developer/auth/login-options`、`POST /api/v1/developer/auth/password/login`、`POST /api/v1/developer/auth/password/change`；仍走开发者模块同源校验与独立 Cookie，不接受员工会话或 bearer。

## 受控运维：显式开通同号双身份

数据库默认仍拒绝未授权同号（触发器报 `23505 / developer_phone_claim_pkey`，原 409 映射保持）。只有授权运维用专用连接显式写授权才允许同一手机号同时属于一个员工账号和一个开发者账号：

```sh
# 至少提供一侧已有账号 id；phone 必须与该账号当前手机号一致，且账号状态在职/启用
echo '{"op":"grant-dual-identity","phone":"<11位手机号>","employeeId":"<员工 id>"}' \
  | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/dual-identity-ops.js
```

- 如果先有员工：对员工显式 grant 后，再通过正常受控开户流程创建同号管理员；触发器把 grant 绑定到新管理员 id。
- 如果先有管理员：对管理员显式 grant 后，再创建同号员工；触发器绑定到新员工 id。
- 触发器以手机号 advisory xact lock 串行化跨表创建；各域自身唯一性（`employee_phone_key` / `admin_account_phone_key`）保持不变。
- 授权绑定具体账号 id 与手机号：员工/管理员换号、删除或号码被他人复用时旧 grant 立即失效；旧号复用者不会继承授权。换号时需要按新号重新履行受控运维核实与显式 grant。
- 不要用运维连接给应用容器；应用角色对 `developer_phone_claim` 与 `developer_dual_identity_grant` 均无权限。迁移 `20261224000100_developer_dual_identity.sql` 替换原全局互斥触发器，原迁移不修改。

## 受控运维：开发者临时密码

```sh
# 只对启用中的已有开发者账号；临时密码 8–128 位、TTL 1–1440 分钟（默认 60）
echo '{"op":"reset-temporary-password","adminAccountId":"<开发者账号 id>","password":"<临时密码>","ttlMinutes":60}' \
  | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/developer-password-ops.js
```

- 密码只以 scrypt 哈希存储于 `admin_password`，置 `must_change_password=true` 与 `password_expires_at`；同一事务撤销该开发者账号全部 `admin_session` 并写脱敏平台审计。
- 临时密码首登只返回 `{"status":"password_change_required"}`，不发 Cookie/不建会话；改密成功后才签发独立 `qingdan_admin_session` 并撤销本域旧会话。
- 重置/改密/退出/停用均只影响开发者侧；员工密码、会话与 Cookie 不受影响，反之亦然。真实短信仍依赖独立短信资质与上线批准；本内测密码不替代短信验收。

## 本地验证

```sh
pnpm -C packages/contracts build
pnpm -C apps/api exec vitest run src/modules/developer/dual-identity.test.ts \
  src/modules/developer/developer-password-ops.test.ts \
  src/modules/developer/developer-password.test.ts \
  src/platform/developer-password-flag-config.test.ts
pnpm -C apps/web exec vitest run src/pages/developer
```

真实 PostgreSQL 18 并发检查见 `apps/api/src/platform/db/db-concurrency.integration.ts`（`QINGDAN_TEST_DB` 指向可清空测试库，新增第 6 项双身份并发/授权/换号检查）。浏览器验收只使用合成数据，不写真实账号。

## 受控运维：一次性预置独立运维主账号与停用子账号（#659，仅本地候选）

本 CLI 只处理首次显式预置固定 1+7：一个启用中的独立运维主账号（对应租户唯一 owner）和七个从 INSERT 起即停用的子账号（对应七个非 owner 在职员工）。不签发密码、不生成会话、不修改任何员工数据、不复制员工密码；只使用专用 `ADMIN_OPS_DATABASE_URL`，命令只从标准输入传入，不接受命令行参数。

```sh
# stdin JSON 不超过 4096 字节；subAccounts 必须恰好 7 项
echo '{"op":"provision-ops","tenantId":"<租户 id>","companyId":"<同户公司 id>","owner":{"employeeId":"<唯一 owner 员工 id>","phone":"<该员工当前 11 位手机号>"},"subAccounts":[{"employeeId":"<员工 id 1>","phone":"<手机号 1>"},{"employeeId":"<员工 id 2>","phone":"<手机号 2>"},{"employeeId":"<员工 id 3>","phone":"<手机号 3>"},{"employeeId":"<员工 id 4>","phone":"<手机号 4>"},{"employeeId":"<员工 id 5>","phone":"<手机号 5>"},{"employeeId":"<员工 id 6>","phone":"<手机号 6>"},{"employeeId":"<员工 id 7>","phone":"<手机号 7>"}]}' \
  | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/provision-ops.js
```

- 输入严格固定字段：`op`、`tenantId`、`companyId`、`owner`、`subAccounts`（恰好 7 项）；拒绝权限、状态、密码、会话或多余字段，拒绝重复员工/重复手机号。
- 仅当运维名册为空、未指定主账号且目标无既有双身份授权时执行；逐一核对同租户、在职、手机号未变、唯一 owner 与指定主账号对应、子账号非 owner、租户与公司同户启用。
- 单事务执行：正常运维锁与固定顺序行锁、本事务 `set_config('app.tenant_id', ...)` 租户上下文（不改 DB 角色）、双身份绑定、首个 bootstrap、主账号显式授予现有名册与客户/租户管理权限、指定唯一主账号并仅授权该单一公司只读；任一失败（含中途失败、重复或并发冲突）整笔回滚并逐项写脱敏平台审计。
- 成功只输出汇总计数 `{"mainAccounts":1,"disabledAccounts":7}`；失败只输出固定错误码，不回显身份、手机号、连接或原始错误。

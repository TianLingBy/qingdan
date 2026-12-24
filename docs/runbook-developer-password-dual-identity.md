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

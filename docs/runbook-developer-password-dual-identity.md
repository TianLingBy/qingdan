# 同号双身份与开发者公网登录（现行批准方案与受控运维说明）

> 状态：**现行批准方案已确定，但部署尚未执行，当前公网运维入口仍关闭、未合并、未推送**。历史文档中的限制（如“开发者后台绝不开放公网”“默认短信登录、改密后直接签发会话”）保留为历史决策记录，不再作为现行上线依据；现行 #659 方案按已批准设计与计划执行：使用员工站点现有公网 HTTPS 443 的 `/developer/login` 同源入口，**仅在通过全部门禁后才开放**，不开放 9443、不改员工登录地址、不新增公网数据库或后台服务端口。不要写入真实姓名、手机号、密码或凭据到仓库、工单、日志、聊天回报。

## 现行批准方案（#659，部署尚未执行）

- **入口与开放门禁**：现行方案确定经员工站点现有公网 HTTPS 443 同源开放控制台查询页面、静态资源与契约路径；**仅在通过全部门禁后才开放**，公网入口在此之前保持关闭，直至新后端强制验证且旧运维会话失效，并完成隔离 PostgreSQL 18 迁移/权限/回滚演练、构建/类型/契约/完整门禁/CI/冻结路径审查、备份可恢复性、来源与时区、独立密钥保管、初始凭据交付渠道、摘要目录只读挂载及外部 HTTPS/匿名隔离/员工端回归验收。现网实际网关另行核对，不用仓库模板直接覆盖；本文不是上线记录。
- **停用生产短信与签发边界**：生产关闭运维短信发送和短信登录；旧密码登录与首次改密均不得直接签发可访问后台的运维会话。员工短信/员工密码登录与现有业务权限不变。非生产且未显式配置 MFA 时的合成测试短信兼容仅用于局部回归，不作为生产降级路径。
- **受控初始化、首次改密与绑定**：首次绑定只允许在受控签发的短时初始凭据核验并完成强制改密后进行；初始凭据只经本人可访问的受保护渠道一次交付，不进聊天、工单或日志。通过第一步后仅建立 5 分钟服务端挑战，绑定账号、凭据版本、用途和浏览器；每一步轮换挑战，取消、超时、停用、重置、凭据变化后作废。未绑定账号必须用动态码完成绑定，成功仅展示一次 10 个恢复码并要求离线保存及确认（`mfa/setup` → `mfa/verify` → `mfa/ack`）；没有受控初始化记录的未绑定账号不得自行绑定，禁止公开注册、仅凭手机号认领或用员工身份绑定。已绑定账号动态码验证成功直接进入；同一绑定已使用的时间步不可再用。
- **换批、单码恢复与人工核验重置**：仍能使用验证器但丢失恢复码时，凭有效会话、密码和新动态码重新生成（`mfa/regenerate`），旧码整批失效；恢复码为 10 个一次性码。正确密码加一个未用恢复码只允许重新绑定（`mfa/recover`），不直接进入后台；单码仅消费一次，消费时撤销原运维会话与其他挑战并暂停旧验证器，中断可用另一个剩余码重开；重新绑定成功后废止旧绑定和整批旧码并发新的一批 10 个。手机和恢复码全部丢失时，只能走人工核验后的受控 CLI 重置（`developer-mfa-reset-ops.js`，显式确认 `RESET-MFA`），撤销旧会话、旧绑定、恢复码与挑战并重新完成首次流程；没有短信降级、万能码或仅重置密码清除第二因素的功能。
- **1+7 预置与权限边界**：上线前必须复核唯一企业、1 名在职企业主账号、7 名普通员工和空运维名册，任何差异停下核实，不自动挑人。受控预置 1+7：主账号启用，7 个子账号建立即停用、无密码、无会话、无额外授权；七个子账号在逐人受控授权、单独启用并签发初始凭据前不能登录。员工密码及现有业务权限不变；主账号真实首次绑定由本人使用自己的验证器完成，不由代理代绑。
- **密钥文件、独立备份与轮换**：验证器密钥用标准认证加密（AES-256-GCM，AAD 绑定账号与版本），主密钥从 `DEVELOPER_MFA_KEY_FILE` 指定的独立版本化受限文件加载，不进数据库、源码、镜像或仓库。文件必须是普通文件、非空且不超过 16KiB、严格 schema、最多 16 个版本、每版本 32 字节密钥且 `activeVersion` 必须存在；非 Windows 平台要求 POSIX 权限仅运行用户可读（`mode & 077 == 0`，不合法即拒绝加载）。密钥文件独立备份并验证可恢复性；轮换时新增密钥版本、提高 `activeVersion`，**保留旧版本**以解密旧密文，不删除旧版本、不覆盖旧备份。密钥缺失、解密失败、时间异常或审计写入失败均不得降低验证要求（fail-closed）。
- **来源/账号限流与脱敏审计**：沿用账号密码失败限流，并另按可信来源和账号限流；单次挑战连续失败 5 次即失效，重开挑战不清零账号级失败计数；登录失败不披露账号是否存在。对异常失败聚集、新设备登录、恢复或重绑在运维后台显示脱敏提醒，不接入外部短信或邮件。审计只保留动作、时间、结果、内部关联与固定原因码，不记录验证材料、二维码、完整手机号、Cookie 或请求体；运维接口响应 `no-store`，请求 URL、截图、录屏、测试 trace、错误详情与缓存均不得保留敏感值。运维会话空闲 30 分钟或累计 8 小时到期（先到者），后台轮询不延长空闲时间；退出全部设备、停用、恢复、重置和权限变化撤销对应运维会话、活跃挑战与待绑定。
- **写通道与员工开关独立**：`EMPLOYEE_PASSWORD_LOGIN_ENABLED` 与 `DEVELOPER_PASSWORD_LOGIN_ENABLED` 是两个独立开关（默认都为 `false`）；专用最小权限连接 `DEVELOPER_TENANT_WRITE_DATABASE_URL`（仅 `qingdan_tenant_writer` 角色，只执行固定 SECURITY DEFINER 函数）只用于 `apps/api/src/modules/developer/routes.ts` 中固定写入（逐人 7 项可委派权限修改、独立员工临时密码签发开关、整户开户、整户停用/恢复、客户改名、员工改名）；员工临时密码签发、员工创建与启停、管理员名册/认证/MFA 等其他写入走普通 `DATABASE_URL` 应用连接，不使用该写连接，它不是通用员工权限/业务写连接或 `ADMIN_OPS_DATABASE_URL`；该写通道与员工/开发者密码开关相互独立、不继承、未配置时不回退普通连接。修改运维账号、授权、签发临时密码及建户/建员工/改名/启停等敏感写，确认时须再验证一次新的动态码并保留 scope、强 `If-Match` 与事务内复核；刚用过的时间步提示等待下一码。查询、退出及 D111 只读上下文切换不额外要求动态码（D111 手动选户/选公司/清除可带 `X-Developer-Interaction: manual`，初始加载、自动重读、后台/聚焦/广播触发的 D111 读取不带该头；两类 D111 请求均不带 `X-Developer-TOTP`）。
- **先封闭再回退**：发布失败时先关闭公网运维页面与 API，再回退兼容版本；绝不向公网恢复旧单因素登录，不自动回滚数据库。

## 开关与边界

- `EMPLOYEE_PASSWORD_LOGIN_ENABLED` 与 `DEVELOPER_PASSWORD_LOGIN_ENABLED` 是两个独立开关，默认都为 `false`；员工入口在 `/login`，开发者入口在 `/developer/login`，互不代开。
- 开发者密码登录只对**已存在且启用中**的 `admin_account` 开放；没有注册、没有自动绑定、没有从员工主账号提升、没有权限授予或密码同步。
- 两域完全隔离：`employee_password` / `password_login_attempt` / `session` / `qingdan_session` 与 `admin_password` / `admin_password_login_attempt` / `admin_session` / `qingdan_admin_session` 各自独立；改密、重置、退出、停用只撤销本域会话，不读取对方 Cookie/凭据。生产及显式配置 MFA 的环境停用运维短信发送与短信登录（403，不落码、不发 Cookie）；员工短信/密码登录保持不变。
- 登录失败统一 `401 UNAUTHENTICATED` 不区分未知号/错密码/停用/过期；失败限流按域独立计数（同一域 15 分钟内 5 次失败后 429）；审计只写账号 id/动作/结果，不写手机号、密码、哈希或 Cookie。
- 开发者接口契约：受控登录 `POST /api/v1/developer/auth/password/login`，挑战/绑定/确认 `POST /api/v1/developer/auth/mfa/{setup,verify,recover,ack,cancel}`，已绑定换批 `POST /api/v1/developer/auth/mfa/regenerate`，退出 `POST /api/v1/developer/auth/{logout,logout-all}`，身份 `GET /api/v1/developer/auth/me`，安全提醒 `GET /api/v1/developer/auth/security-events`；仍走开发者模块同源校验与独立 Cookie（Secure、HttpOnly、SameSite=Strict、无 Domain），响应 `no-store`，不接受员工会话或 bearer。旧 `GET /api/v1/developer/auth/login-options`、`POST /api/v1/developer/auth/code`、`POST /api/v1/developer/auth/login` 仅保留为历史/非生产合成测试兼容，不作为生产公网登录路径。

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
- 重置/改密/退出/停用均只影响开发者侧；员工密码、会话与 Cookie 不受影响，反之亦然。现行公网方案停用生产运维短信；历史临时密码步骤不等于可直接进入后台，首次改密后仍须按现行方案完成验证器绑定（受控初始化）或第二因素验证。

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

现行公网 MFA 的隔离 PostgreSQL 18 验收脚本为 `tests/developer-mfa-pg.mjs`，只接受回环地址上的一次性专用库 `qingdan_mfa_ci`（环境变量 `QINGDAN_MFA_TEST_DB`，未配置、非回环或错误库名会以固定错误文案拒绝，不回显连接串/凭据），依赖已完成迁移和 API 构建，使用纯合成数据与多独立 `qingdan_app` 连接验证并发时间步仅一次成功、失效挑战、失败事务回滚、受限表和函数权限；不得指向业务库，也不修改权限或历史迁移。真实隔离库验证由协调者/验收人执行，不在仓库保存任何真实连接串。

```sh
# 仅一次性隔离回环库 qingdan_mfa_ci；凭据只经环境变量提供，勿写入仓库/工单/日志
QINGDAN_MFA_TEST_DB='postgresql://<迁移账号>:<密码>@127.0.0.1:5432/qingdan_mfa_ci' \
  node tests/developer-mfa-pg.mjs
```

## 受控运维：一次性预置独立运维主账号与停用子账号（#659，部署尚未执行）

本 CLI 只处理首次显式预置固定 1+7：一个启用中的独立运维主账号（对应租户唯一 owner）和七个从 INSERT 起即停用的子账号（对应七个非 owner 在职员工）。不签发密码、不生成会话、不修改任何员工数据、不复制员工密码；只使用专用 `ADMIN_OPS_DATABASE_URL`，命令只从标准输入传入，不接受命令行参数。

```sh
# stdin JSON 不超过 4096 字节；subAccounts 必须恰好 7 项
echo '{"op":"provision-ops","tenantId":"<租户 id>","companyId":"<同户公司 id>","owner":{"employeeId":"<唯一 owner 员工 id>","phone":"<该员工当前 11 位手机号>"},"subAccounts":[{"employeeId":"<员工 id 1>","phone":"<手机号 1>"},{"employeeId":"<员工 id 2>","phone":"<手机号 2>"},{"employeeId":"<员工 id 3>","phone":"<手机号 3>"},{"employeeId":"<员工 id 4>","phone":"<手机号 4>"},{"employeeId":"<员工 id 5>","phone":"<手机号 5>"},{"employeeId":"<员工 id 6>","phone":"<手机号 6>"},{"employeeId":"<员工 id 7>","phone":"<手机号 7>"}]}' \
  | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/provision-ops.js
```

- 输入严格固定字段：`op`、`tenantId`、`companyId`、`owner`、`subAccounts`（恰好 7 项）；拒绝权限、状态、密码、会话或多余字段，拒绝重复员工/重复手机号。
- 仅当运维名册为空、未指定主账号且目标无既有双身份授权时执行；逐一核对同租户、在职、手机号未变、唯一 owner 与指定主账号对应、子账号非 owner、租户与公司同户启用。
- 受控预置的 7 个子账号建立即停用、无密码、无会话、无额外授权；逐人受控授权、单独启用并签发初始凭据前不能登录。员工密码与现有业务权限保持不变。
- 单事务执行：正常运维锁与固定顺序行锁、本事务 `set_config('app.tenant_id', ...)` 租户上下文（不改 DB 角色）、双身份绑定、首个 bootstrap、主账号显式授予现有名册与客户/租户管理权限、指定唯一主账号并仅授权该单一公司只读；任一失败（含中途失败、重复或并发冲突）整笔回滚并逐项写脱敏平台审计。
- 成功只输出汇总计数 `{"mainAccounts":1,"disabledAccounts":7}`；失败只输出固定错误码，不回显身份、手机号、连接或原始错误。

## 受控运维：公网 MFA 受控初始化、普通改密与人工核验重置（#659，部署尚未执行）

以下两条 CLI 均**不被 HTTP 注册、无公网端点**，只在受控终端读取专用 `ADMIN_OPS_DATABASE_URL`；命令 JSON 只经标准输入传入（≤4096 字节），不接受命令行密码参数，成功/失败输出都不含密码、哈希、验证器密文、恢复码或输入原文。只允许启用中的明确 `adminAccountId`；不要将运维连接交给应用服务。

### 1. 普通临时密码重置（受控初始化 / 绑定后仅改密）

```sh
# 未绑定账号：同一事务发放受控初始凭据与初始临时密码，两者到期时间完全一致
# 已绑定或暂停恢复账号：只重置密码并推进凭据版本，保留验证器密文、绑定版本、暂停标记与恢复码
echo '{"op":"reset-temporary-password","adminAccountId":"<开发者账号 id>","password":"<临时密码>","ttlMinutes":60}' \
  | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/developer-password-ops.js
```

- 未绑定账号：与 `issueInitialCredential` 同事务、同到期；首次登录只能用该初始凭据在受控初始化截止内完成强制改密与验证器绑定，普通改密/重置不会延长初始化截止，且不得直接签发可访问后台的会话。
- 已绑定账号：保留原 TOTP 密文、独立绑定 AAD 版本与恢复码；强制改密后仍需原第二因素，不会生成新初始授权。
- 暂停恢复账号：保留旧绑定材料与 `totp_suspended_at`，不会自动改回未绑定；仍需剩余恢复码或人工核验重置。
- 同事务撤销该账号全部未撤销 `admin_session`、旧挑战与待绑定，写脱敏平台审计 `api_integration.admin_account.password_reset`；审计失败整笔回滚。只影响开发者侧，不触碰员工密码、会话或权限。

### 2. 独立人工核验重置 MFA（仅现场核验身份后使用）

必须由运维在独立渠道人工核验目标身份与重置必要性后执行；普通 `reset-temporary-password` 不能替代、也不会附带执行本动作。

```sh
# 独立 op 与显式确认短语 confirm='RESET-MFA' 缺一不可；仅启用中的明确账号
echo '{"op":"reset-mfa","adminAccountId":"<开发者账号 id>","password":"<临时密码>","ttlMinutes":60,"confirm":"RESET-MFA"}' \
  | ADMIN_OPS_DATABASE_URL=... node apps/api/dist/modules/developer/developer-mfa-reset-ops.js
```

- 同一事务：重置限时临时密码（置强制改密）、作废旧验证器绑定与恢复码、撤销全部旧会话/挑战/待绑定、重新初始化首登授权（`admin_mfa_initialization` 新凭据版本与截止，并与密码到期一致）。
- 仅对已存在且 `status='active'` 的明确账号生效；停用/不存在拒绝，不产生部分变更。遵循既有维护者运维锁与账号行锁顺序。
- 写脱敏平台审计 `api_integration.admin_account.mfa_reset`（仅账号、TTL、撤销数、凭据版本等）；审计写入失败整笔回滚（密码、绑定、恢复码、会话、挑战与初始化均不变）。审计读取白名单已在 4D 补齐：`developer_audit_list` 的固定动作白名单已包含 `api_integration.admin_account.mfa_reset` 及 8 个 MFA 认证动作（与既有平台动作共 61 项），人工重置映射固定摘要 `mfa_reset`；读取仍经脱敏投影，不返回原始 changes、账号、会话或凭据。
- 成功只输出 `DEV_MFA_RESET account=... expires=... revokedSessions=... credentialVersion=...`；失败只输出固定错误码。不得用于无人工核验的自动解绑，也不修改员工、身份或权限。

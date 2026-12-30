# 轻单 #659 公网运维双重验证 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 任意网络下，经现有 HTTPS 站点 /developer/login，用独立运维密码与身份验证器访问后台。

**Architecture:** 在现有 developer 模块中增加短时挑战、设备绑定和恢复状态，只有完成验证才能签发运维会话。敏感写入在原操作上再核对动态码。员工身份、权限和业务写入范围不变。

**Tech Stack:** Node 24、pnpm 11、Fastify、PostgreSQL 18、Zod、React、qrcode.react、Vitest、playwright-core。

**Spec:** [已确认设计](../specs/2026-12-30-developer-public-mfa-design.md)

## Global Constraints

- 基线 f022fac，独立工作树 feat/ops-mfa-659。DeepSeek 按任务先红后绿，每项交付差异和复现证据，不提交、推送或碰生产。主代理独立验收、分段提交、受控发布。不绕过守卫，不使用 Ekko。
- 下文 D = apps/api/src/modules/developer，P = apps/api/src/platform，C = packages/contracts/src，W = apps/web/src/pages/developer，A = apps/web/src/api。所有测试仅用合成数据，敏感值不进入日志、快照、trace、URL、浏览器持久存储或自动重试。
- 挑战 5 分钟、连续 5 次失败失效；动态码 6 位、30 秒、相邻一步；每批 10 个一次性恢复码。运维会话空闲 30 分钟或累计 8 小时到期。只用现有 HTTPS 443，不开放 9443，不改员工站点地址。

## Review Focus

1. 手机扫码途中刷新或网络中断：初始授权有效期内可续办，不重复展示恢复码。
2. 同一浏览器两个标签同时提交：仅一个有效，不串用绑定或写操作。
3. 丢失手机且恢复中断：旧设备不得继续用，剩余码可再次恢复。
4. 后台自动刷新不能保活；同号员工和运维身份各自退出。
5. 核验期间目标版本或授权变化：旧确认不能写入，也不自动重送。

---

### 1. 定义运维认证契约

**文件与接口：** C/developer-mfa.ts、admin-accounts.ts、routes.ts、index.ts、developer-password.test.ts、developer-mfa.test.ts；docs/decisions.md 追加。沿用 developer 模块、禁止 AI，认证路径相对 /api/v1/developer/auth。

- [ ] 新增“密码与强改只返回下一步”断言：`expect(next.safeParse({status:'ok'}).success).toBe(false)`；校验前导零动态码、未知字段拒绝、恢复码批次非 10 条拒绝。
- [ ] 运行 `pnpm -C packages/contracts exec vitest run src/developer-mfa.test.ts src/developer-password.test.ts` 见旧契约失败。
- [ ] 定义 Next 为 password_change_required / enrollment_required / totp_required 三种 status。新增 POST mfa/setup、mfa/verify、mfa/recover、mfa/ack、mfa/cancel、mfa/regenerate、logout-all，GET security-events。setup 只回绑定信息；verify 只收 code，返回已验证身份或一次性恢复码批次；recover 只收 recoveryCode 并返回 enrollment_required；ack 才完成新绑定登录；regenerate 需有效会话、密码和新动态码。提醒仅当前账号、固定类别与时间、最多 20 条。敏感写入新请求头 X-Developer-TOTP 仅接受 6 位数字，登记文档与契约校验。
- [ ] 重跑定向测试、`pnpm -C packages/contracts build`、`pnpm openapi`、`node tools/gen-feature-matrix.mjs`；审查 docs/api/openapi.yaml、feature-matrix.md，无员工契约漂移。

### 2. 持久化、密钥与挑战

**文件与接口：** apps/api/migrations/20261230000500_developer_mfa.sql、P/db/schema-guard.ts 及测试、P/config.ts 及测试、.env.example、.env.dev.example、D/mfa-factors.ts、D/mfa-state.ts、D/developer-mfa-state.test.ts、apps/api/package.json、pnpm-lock.yaml。

- [ ] 测试“同一时间步并发仅一次成功”“失效挑战重开不清账号限流”“错误密钥不可解密也不回退”。`expect(accepted).toHaveLength(1)`、`expect(storedPlaintext).toBe(false)`。
- [ ] 运行 `pnpm -C apps/api exec vitest run src/modules/developer/developer-mfa-state.test.ts` 验证缺表或模块红灯。
- [ ] 新增受控初始化、挑战摘要、绑定密文、恢复码摘要、失败计数、安全事件和会话验证时间，登记迁移，撤销旧运维会话。按账号串行，最小授权，不改历史迁移。用维护中的 otpauth 库实现 `verifyStep(secret: string, code: string, nowMs: number): number | null`；使用标准认证加密及独立版本化密钥文件 DEVELOPER_MFA_KEY_FILE，绑定账号与版本，部署缺密钥时拒绝运维认证。库版本符合仓库依赖策略。
- [ ] 重跑上述测试、schema-guard 和 config 测试、`node tools/check-env-templates.mjs` 全绿；核对模板无密钥值。

### 3. 登录、首改、恢复与重新绑定

**文件与接口：** D/auth.ts、password-auth.ts、developer-password-ops.ts、mfa-auth.ts、routes.ts、developer-mfa-auth.test.ts、developer-password.test.ts、auth.test.ts、developer-business-identity.test.ts。沿用 DeveloperPasswordContext；实现任务 1 的 Next、setup、verify、recover、ack、cancel、regenerate。

- [ ] 增加“改密中断可续办”“两标签只允许当前挑战”“恢复中断禁止旧设备但可用剩余码”“恢复码用一次后失效”“运维生产短信关闭”测试；验证完成前 `expect(activeSessions).toBe(0)`。
- [ ] 跑 `pnpm -C apps/api exec vitest run src/modules/developer/developer-mfa-auth.test.ts` 确认失败。
- [ ] 密码与首改只轮换独立的挑战 Cookie。生产禁用运维短信接口；所有模式的未验证会话均不可用于受保护的公网后台。受控初始授权绑定原凭据版本，首改事务内换到新版本、不延长有效期；普通密码重置保留已绑第二因素。验证及恢复按设计事务消费，重新生成作废旧批次。人工核验重置仅经独立受控 CLI，无公网重置端点。
- [ ] 验证所有步骤 no-store、脱敏审计、可信来源与账号限流、取消及审计失败回滚。重跑定向及原登录回归，更新真实身份投影测试使其经完整验证，不降低原隔离断言。

### 4. 会话寿命、提醒和写操作复核

**文件与接口：** D/auth.ts、routes.ts、accounts.ts、access.ts、employee-password.ts、audit.ts、mfa-session.ts、developer-mfa-session.test.ts；P/auth/plugin.ts、plugin.test.ts。沿用 resolveAdminSession、requireAdminScope，不改变员工调用链。

- [ ] 测试后台轮询至 30 分钟、持续活动至 8 小时、本人全部退出、停用再启用、重置与撤权，均断言旧运维会话失效且员工会话不变。覆盖同时提交及过时版本：`expect(writes).toBe(0)`，确认不吞掉原 409/428 语义。
- [ ] 跑 `pnpm -C apps/api exec vitest run src/modules/developer/developer-mfa-session.test.ts` 验红。
- [ ] 由服务器判定两条期限；仅前台用户交互触发的已认证请求记活动，禁止轮询保活。新增设备以独立随机设备标记识别（只作提醒、不作认证），累计 5 次认证失败、恢复及重绑也生成本人可读的脱敏提醒。严格来源、独立 Secure/HttpOnly/SameSite=Strict Cookie；挑战和会话用途互斥。
- [ ] 在运维写请求内核对任务 1 的动态码，同账号原子消费，禁止签发可跨目标复用的通行令牌。保留操作自身事务内的权限、账号和版本复核。覆盖名册、授权、客户、员工及签发写入；认证过程按各自契约，退出及 D111 选户/选公司/清除不加码。测试逐条对照注册表，未归类写入拒绝执行。
- [ ] `pnpm -C apps/api exec vitest run src/modules/developer src/platform/auth/plugin.test.ts`、`pnpm -C apps/api typecheck` 和 build 通过；确认无新增跨租户数据权限。

### 5. 登录和运维安全界面

**文件与接口：** A/developer-auth.ts、developer-auth.test.ts；W/DeveloperLoginPage.tsx、DeveloperLoginPage.test.ts、DeveloperMfaPanel.tsx、DeveloperNav.tsx、developer-session.ts、DeveloperOps.css；tests/developer-login.e2e.mjs、developer-password.e2e.mjs、developer-mfa.e2e.mjs。

- [ ] Playwright 断言强改完成前、验证前均无工作台请求；扫码/手输、前导零、超时重来、恢复中断、确认已保存、重新生成、本人全部下线及手机宽度可用。旧页面运行 `node tests/developer-mfa.e2e.mjs` 应缺少绑定步骤。
- [ ] createDeveloperAuthApi 按任务 1 严格请求；React 仅用页面内存处理二维码和恢复码，清除过期/关闭/退出/身份变化时的状态，拒绝迟到响应。用 qrcode.react 本地渲染，不接第三方。导航提供登录安全提醒及本人安全操作。
- [ ] `pnpm -C apps/web build` 后重跑三条脚本；确认无明文缓存、无员工请求、无自动重试。

### 6. 敏感操作确认

**文件与接口：** W/DeveloperConsolePage.tsx、CustomerDirectoryPage.tsx、EmployeeOpsDialogs.tsx、DeveloperStepUp.tsx；A/admin-accounts.ts、developer-customers.ts、developer-ops.ts 及对应测试；tests/developer-ops.e2e.mjs、developer-employee-ops.e2e.mjs。

- [ ] 对取消、旧目标、切户、版本变动、重复确认和迟到响应写浏览器断言：`assert.equal(cancelledWrites, 0)`、`assert.equal(confirmedWrites, 1)`。旧构建运行两条脚本，确认缺新动态码步骤。
- [ ] 复用确认框，提交前复核目标，动态码只在本次请求头传递；若时间步已用则提示等待下一码，不自动重送。保留原请求体、If-Match、防重和一次性交付逻辑。
- [ ] 跑 Web 全量 Vitest、typecheck、build、全部 developer-*.e2e.mjs、三项 UI 门禁；通过后提交独立验收，不以 mock 代替实际后端。

### 7. 主代理独立验收与发布

**文件与接口：** tests/developer-mfa-pg.mjs、docs/runbook-developer-password-dual-identity.md、docs/developer-admin-accounts.md、deploy/Caddyfile、tests/deploy-config.test.ps1；现网实际网关另行核对，不用仓库模板覆盖。失败即停，不由工作代理发布。

- [ ] 对照契约逐条验证，独立 PostgreSQL 18 合成库从 78 项升级至 84 项，重跑无新增，确认权限和事务回滚。用真实后端和 Playwright 在本地验收七类开发者脚本、双身份、敏感写入及全部 Review Focus 条目。验证失败时退回对应任务。
- [ ] 运行 contracts、API、Web 回归和构建、OpenAPI 与矩阵校验；每次本地提交前 `node ../../tools/preflight.mjs --dir .`、`node ../../tools/accept.mjs --dir .` 均须 exit 0。列出跳过项及补测。仅主代理提交限定路径，独立技术审核、CI 通过、合并并回收限时放行，核对最终树。
- [ ] 读远端接入规则后检查线上基线和时钟。先做备份及隔离恢复演练，验证密钥独立保管、初始凭据仅本人可取和回滚预案。先封闭运维入口，精确归档、迁移、挂载只读摘要目录及受限密钥、验证双重认证生效，核验唯一企业、1+7 和空名册，差异即停。
- [ ] 受控预置 1+7，七人均停用。仅放行审核路径与依赖资源，公网正常 TLS、未登录隔离、员工端复验通过才交付；失败先封闭运维再回退。更新 #659，真实首次绑定留给本人，不声称代验通过。

# #600 整户账号管理实施计划

> 执行：DeepSeek 分片实现、先红后绿；协调者逐片验收。Claude 的一次只读指导已结束。

**目标：** 在原目录中可新开客户、整户停用和恢复，并保留个人停用决定。
**架构：** 沿用开发者 HTTP 模块、pg 事务、React 目录页；整户写入使用独立权限、最小执行身份、固定用途的数据库函数。没有配置专用连接就拒绝整户写，不回退到普通连接或运维账号。
**技术：** TypeScript、Zod、Fastify、React Query、Vitest、PostgreSQL 18。
**设计：** [已通过的整户生命周期设计](../specs/2026-12-08-developer-tenant-lifecycle-design.md)

## 全局约束与复核重点

仅 #600 工作树；不动冻结名单、不提交推送、不创建生产账号、不重置用户正在试用的库。重点：错授整户权限、开户产生孤立数据、签发凭证与停用竞态、人数分页/跨户、恢复使单停员工或旧凭证复活。

## 1. 开户与授权

- [ ] 在 packages/contracts/src/{domains,admin-accounts,developer-customers}.ts 和 apps/api/src/modules/developer 的授权测试先固定：旧员工管理授权不能开户或停整户。登记 developer_tenants.create/update、默认 false、业务权限 UI 不展示，同步 docs/decisions.md。
- [ ] 在 customer-create.test.ts 加用例：输入客户名、首家公司名、主账号姓名/手机号，成功同事务产生一户、一位 owner、公司码 0001、零授权岗位、正确的工号序列；公司/岗位可供该户建普通员工。冲突和审计失败不留部分数据。
- [ ] 在 apps/api/migrations/ 追加迁移；在 customer-create.ts、app.ts 和运行配置中接入最小权限固定函数通道。专用凭据只从运行环境提供，不记录；验证共享角色无函数执行权、专用角色无任意表写权、未配置通道不开新户。POST /api/v1/developer/customers 成功 201，手机号只回掩码。

## 2. 整户状态和凭证

- [ ] 在 apps/api/src/modules/developer/tenant-status.test.ts 先固定两户、原单停员工和旧凭证场景；tenant-status.ts 与数据库函数实现目标租户强 If-Match、准确计数、全户撤销和脱敏审计。员工个人状态和版本保持不变。
- [ ] 核对 platform/auth/session-store.ts、登录、现存令牌签发的真实写入口；与整户变更使用一致锁序，在持锁状态复检，事务内签发/拒绝。用两个真实 PG 连接测试两种先后顺序，不用 sleep 当并发证明。
- [ ] 在 developer/routes.ts 接 PATCH /api/v1/developer/customers/{tenantId}/status，测试 200/401/403/409/428；tenant 统计不从 owners 或员工列表当前页推导。pnpm openapi 同步契约。

## 3. 页面与交付

- [ ] 在 apps/web/src/api/developer-customers.ts 先测真实路径、scope 和 If-Match；在 CustomerDirectoryPage.tsx 现有布局加列表级开户和详情级整户动作。确认框分列总数、在职数、单停数；防连点、403 不留缓存数据、409 不假装成功。
- [ ] 运行定向 vitest、contracts/api/web 构建；tests/developer-tenant-lifecycle-pg.mjs 在独立临时 PG18 库验证鉴权、事务、并发、跨户不影响。协调者复核权限与失败结果。
- [ ] 在本机隔离试用环境走真实浏览器：开户→建两名员工→单停其一→整户停用→整户恢复；刷新后仍单停一人，另一户不变。验证旧登录不能用，再将通过验收的页面打开给用户。未通过不宣称可试用。

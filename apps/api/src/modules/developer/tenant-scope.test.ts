import type { FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PositionActionEntrySchema } from '@qingdan/contracts';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { computeAuthz } from '../../platform/authz/service.js';
import { resolveAdminSession } from './auth.js';

/**
 * #600 A1：整户授权独立域 developer_tenants.create/update。
 * - 只授予员工管理 create/update 的账号绝不获得整户权限；
 * - 业务老板 / 岗位模板不能派生开发者整户权限；
 * - 共享应用角色不能自行写授权列；旧账号不默认升级。
 */

let test: TestDatabase;
const request = (cookie: string) =>
  ({ headers: { cookie }, auditSource: 'api' }) as unknown as FastifyRequest;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

async function sessionCookie(id: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), id, hash(token)],
  );
  return 'qingdan_admin_session=' + token;
}

beforeAll(async () => {
  test = await createTestDatabase();
});
afterAll(async () => {
  await test?.database.close();
});

it('仅员工管理 create/update 的账号不获得 developer_tenants 权限', async () => {
  const db = test.database;
  const id = randomUUID();
  await db.query(
    `INSERT INTO admin_account(id,name,phone,can_create_customer_accounts,can_update_customer_accounts)
     VALUES ($1,'员工管理','18900008001',true,true)`,
    [id],
  );
  const cookie = await sessionCookie(id);
  const session = await resolveAdminSession(db, request(cookie));
  expect(session.scopes).toContain('developer_customer_accounts.create');
  expect(session.scopes).toContain('developer_customer_accounts.update');
  expect(session.scopes).not.toContain('developer_tenants.create');
  expect(session.scopes).not.toContain('developer_tenants.update');
});

it('显式授予 can_create_tenants/can_update_tenants 后会话才获得整户 scope', async () => {
  const db = test.database;
  const id = randomUUID();
  await db.query(
    `INSERT INTO admin_account(id,name,phone,can_create_tenants,can_update_tenants)
     VALUES ($1,'整户维护','18900008002',true,true)`,
    [id],
  );
  const cookie = await sessionCookie(id);
  const session = await resolveAdminSession(db, request(cookie));
  expect(session.scopes).toContain('developer_tenants.create');
  expect(session.scopes).toContain('developer_tenants.update');
  // 互不派生：整户授予不会带出员工管理权限。
  expect(session.scopes).not.toContain('developer_customer_accounts.create');
  expect(session.scopes).not.toContain('developer_customer_accounts.update');
});

it('业务老板全量权限与岗位模板都不能获得开发者整户域', async () => {
  const db = test.database;
  const tenantId = randomUUID();
  const ownerId = randomUUID();
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'业务租户','启用',1)", [tenantId]);
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,'000001','业务老板','18900008003','在职',true,1)`,
    [ownerId, tenantId],
  );
  const owner = await computeAuthz(db, { employeeId: ownerId, tenantId });
  expect(owner).not.toBeNull();
  const domains = owner!.scope.map((entry) => entry.domain);
  expect(domains).not.toContain('developer_tenants');
  expect(domains.length).toBeGreaterThan(0);

  // 岗位模板契约不接受开发者专属域（含 developer_tenants）。
  expect(
    PositionActionEntrySchema.safeParse({ domain: 'developer_tenants', actions: ['create'] }).success,
  ).toBe(false);
});

it('共享应用角色不能自行写整户授权列', async () => {
  const db = test.database;
  await db.query('SET ROLE qingdan_app');
  try {
    const {
      rows: [p],
    } = await db.query<{ c: boolean; u: boolean }>(
      `SELECT has_column_privilege(current_user,'admin_account','can_create_tenants','UPDATE') AS c,
              has_column_privilege(current_user,'admin_account','can_update_tenants','UPDATE') AS u`,
    );
    expect(p).toEqual({ c: false, u: false });
  } finally {
    await db.query('RESET ROLE');
  }
});

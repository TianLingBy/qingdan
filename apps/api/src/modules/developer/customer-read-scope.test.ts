import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { resolveAdminSession, requireAdminScope } from './auth.js';

/**
 * #600 B2b-1：轻单客户账号读授权（独立域 developer_customer_accounts.read）。
 * 真实会话解析 + 真实数据库列值；无权时后续客户查询一律不执行。
 * 合成账号、虚构号码；授权只走隔离 fixture 的高权限连接，不建公开提权路径。
 */

let test: TestDatabase;
const TOKEN = 'a'.repeat(64);
const EMPLOYEE_TOKEN = 'b'.repeat(64);
const ACCOUNT = randomUUID();

const request = (cookie: string) => ({ headers: { cookie } }) as unknown as FastifyRequest;
const adminRequest = () => request('qingdan_admin_session=' + TOKEN);

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  // 原名册读 + 维护权，但没有新域的授予。
  await db.query(
    "INSERT INTO admin_account(id,name,phone,can_create,can_update) VALUES ($1,'原名册维护','13900000701',true,true)",
    [ACCOUNT],
  );
  await db.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), ACCOUNT, createHash('sha256').update(TOKEN).digest('hex')],
  );
});
afterAll(async () => {
  await test?.database.close();
});

async function guardedRead(db = test.database, req = adminRequest()) {
  await requireAdminScope(db, req, 'developer_customer_accounts.read');
}

it('有原名册读/维护权但未授新域：拒绝且不执行客户查询', async () => {
  const session = await resolveAdminSession(test.database, adminRequest());
  expect(session.scopes).toContain('api_integration.read');
  expect(session.scopes).toContain('api_integration.update');
  expect(session.scopes).not.toContain('developer_customer_accounts.read');
  let queried = false;
  await expect(
    (async () => {
      await guardedRead();
      queried = true;
    })(),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(queried).toBe(false);
});

it('应用角色不能自行授予该列；受控连接授权后会话才获得新 scope', async () => {
  const db = test.database;
  const {
    rows: [priv],
  } = await db.query<{ can: boolean }>(
    "SELECT has_column_privilege('qingdan_app','admin_account','can_read_customer_accounts','UPDATE') AS can",
  );
  expect(priv!.can).toBe(false);
  // 隔离 fixture 的受控管理连接（高权限）授予；应用角色没有这条 UPDATE 路径。
  await db.query('UPDATE admin_account SET can_read_customer_accounts=true WHERE id=$1', [ACCOUNT]);
  // 权限变化撤销旧会话且不复活；最终授权配置后建立新会话。
  await expect(resolveAdminSession(db, adminRequest())).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });
  const freshToken = 'c'.repeat(64);
  await db.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), ACCOUNT, createHash('sha256').update(freshToken).digest('hex')],
  );
  const freshRequest = () => request('qingdan_admin_session=' + freshToken);
  const session = await resolveAdminSession(db, freshRequest());
  expect(session.scopes).toContain('developer_customer_accounts.read');
  let queried = false;
  await (async () => {
    await guardedRead(db, freshRequest());
    queried = true;
  })();
  expect(queried).toBe(true);
  await expect(resolveAdminSession(db, adminRequest())).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });
});

it('普通员工会话不进入开发者读授权，也不执行客户查询', async () => {
  const db = test.database;
  const tenantId = randomUUID();
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'员工租户','启用',1)", [tenantId]);
  await db.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status)
     VALUES ($1,$2,'700001','普通员工','13900000702','在职')`,
    [randomUUID(), tenantId],
  );
  let queried = false;
  await expect(
    (async () => {
      await requireAdminScope(
        db,
        request('qingdan_session=' + EMPLOYEE_TOKEN),
        'developer_customer_accounts.read',
      );
      queried = true;
    })(),
  ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(queried).toBe(false);
});

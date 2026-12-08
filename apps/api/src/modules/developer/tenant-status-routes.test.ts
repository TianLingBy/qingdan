import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/** #600 第2片：整户 PATCH + status-summary HTTP 反例。 */

describe('整户状态 HTTP', () => {
  const origin = 'https://qingdan.example';
  const TID = randomUUID();
  let test: TestDatabase;
  let app: FastifyInstance;
  let noWriterApp: FastifyInstance;
  let updaterCookie: string;
  let employeeOnlyCookie: string;
  let employeeCookie: string;
  const url = `/api/v1/developer/customers/${TID}/status`;
  const summaryUrl = `/api/v1/developer/customers/${TID}/status-summary`;

  async function sessionCookie(id: string) {
    const token = randomBytes(32).toString('hex');
    await test.database.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
      [randomUUID(), id, hashSessionToken(token)],
    );
    return 'qingdan_admin_session=' + token;
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    const db = test.database;
    await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成整户','启用',1)", [TID]);
    await db.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version) VALUES
       ($1,$3,'000001','整户老板','18900011001','在职',true,1),
       ($2,$3,'000002','整户员工','18900011002','停用',false,1)`,
      [randomUUID(), randomUUID(), TID],
    );
    const updater = randomUUID();
    const employeeOnly = randomUUID();
    await db.query(
      `INSERT INTO admin_account(id,name,phone,can_update_tenants,can_read_customer_accounts,can_create_customer_accounts)
       VALUES ($1,'整户维护','18900011011',true,true,false), ($2,'员工管理','18900011012',false,true,true)`,
      [updater, employeeOnly],
    );
    updaterCookie = await sessionCookie(updater);
    employeeOnlyCookie = await sessionCookie(employeeOnly);
    const employee = await createSession(db, {
      tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.ownerEmployeeId,
      ttlDays: 1,
    });
    employeeCookie = 'qingdan_session=' + employee.token;
    const config = testConfig({ publicBaseUrl: origin });
    app = buildApp({ database: db, tenantWriteDatabase: db, config });
    noWriterApp = buildApp({ database: db, config });
    await app.ready();
    await noWriterApp.ready();
  });
  afterAll(async () => {
    await app?.close();
    await noWriterApp?.close();
    await test?.database.close();
  });

  function patch(target: FastifyInstance, headers: Record<string, string>, payload: unknown) {
    return target.inject({ method: 'PATCH', url, headers: { origin, ...headers }, payload });
  }

  it('summary 返回真实计数与版本；员工会话/匿名 401', async () => {
    const res = await app.inject({ url: summaryUrl, headers: { cookie: updaterCookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tenantId: TID,
      version: 1,
      totalEmployees: 2,
      activeEmployees: 1,
      disabledEmployees: 1,
    });
    expect((await app.inject({ url: summaryUrl, headers: { cookie: employeeCookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: summaryUrl })).statusCode).toBe(401);
  });

  it('无专用写池 → NOT_IMPLEMENTED 且不改状态', async () => {
    const res = await patch(noWriterApp, { cookie: updaterCookie, 'if-match': '"1"' }, { status: '停用' });
    expect(res.json()).toMatchObject({ code: 'NOT_IMPLEMENTED' });
    expect((await test.database.query('SELECT status FROM tenant WHERE id=$1', [TID])).rows[0]).toEqual({
      status: '启用',
    });
  });

  it('缺 If-Match 428、仅员工权限 403、匿名 401、过期 409、成功 200+ETag、同状态幂等', async () => {
    expect((await patch(app, { cookie: updaterCookie }, { status: '停用' })).statusCode).toBe(428);
    expect((await patch(app, { cookie: employeeOnlyCookie, 'if-match': '"1"' }, { status: '停用' })).statusCode).toBe(403);
    expect((await patch(app, { 'if-match': '"1"' }, { status: '停用' })).statusCode).toBe(401);

    const ok = await patch(app, { cookie: updaterCookie, 'if-match': '"1"' }, { status: '停用' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers.etag).toBe('"2"');
    expect(ok.json()).toEqual({ tenantId: TID, name: '合成整户', status: '停用', version: 2 });
    expect((await patch(app, { cookie: updaterCookie, 'if-match': '"1"' }, { status: '停用' })).statusCode).toBe(409);

    const idem = await patch(app, { cookie: updaterCookie, 'if-match': '"2"' }, { status: '停用' });
    expect(idem.statusCode).toBe(200);
    expect(idem.headers.etag).toBe('"2"');
    const summary = await app.inject({ url: summaryUrl, headers: { cookie: updaterCookie } });
    expect(summary.json()).toMatchObject({ version: 2, totalEmployees: 2, activeEmployees: 1, disabledEmployees: 1 });
  });
});

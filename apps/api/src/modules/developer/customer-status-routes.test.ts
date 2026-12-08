import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/** #600 W1：PATCH 个人状态 HTTP 反例 + ETag + 审计（合成数据）。 */

describe('开发者客户目录 · 个人状态 PATCH', () => {
  const origin = 'https://qingdan.example';
  const T2 = randomUUID();
  const EMP = randomUUID();
  let test: TestDatabase;
  let app: FastifyInstance;
  let updaterCookie: string;
  let rosterCookie: string;
  let employeeCookie: string;
  const url = `/api/v1/developer/customers/${T2}/employees/${EMP}/status`;

  async function sessionCookie(id: string): Promise<string> {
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
    await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成状态客户','启用',1)", [T2]);
    await db.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
       VALUES ($1,$2,'990001','状态员工','18900006001','在职',false,1)`,
      [EMP, T2],
    );
    const updater = randomUUID();
    const roster = randomUUID();
    await db.query(
      `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_update_customer_accounts)
       VALUES ($1,'状态维护','18900006002',false,false,true),
              ($2,'旧名册','18900006003',true,true,false)`,
      [updater, roster],
    );
    updaterCookie = await sessionCookie(updater);
    rosterCookie = await sessionCookie(roster);
    const employee = await createSession(db, {
      tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.ownerEmployeeId,
      ttlDays: 1,
    });
    employeeCookie = 'qingdan_session=' + employee.token;
    app = buildApp({ database: db, config: testConfig({ publicBaseUrl: origin }) });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await test?.database.close();
  });

  function patch(headers: Record<string, string>, payload: unknown) {
    return app.inject({ method: 'PATCH', url, headers: { origin, ...headers }, payload });
  }

  it('有权 + If-Match → 200 新 ETag；旧版本 409；缺 If-Match 428；身体多余字段 422', async () => {
    const ok = await patch({ cookie: updaterCookie, 'if-match': '"1"' }, { status: '停用' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers.etag).toBe('"2"');
    expect(ok.json()).toMatchObject({ id: EMP, tenantId: T2, status: '停用', version: 2 });
    expect(ok.body).not.toContain('18900006001');

    expect((await patch({ cookie: updaterCookie, 'if-match': '"1"' }, { status: '在职' })).statusCode).toBe(409);
    expect((await patch({ cookie: updaterCookie }, { status: '在职' })).statusCode).toBe(428);
    expect(
      (await patch({ cookie: updaterCookie, 'if-match': '"2"' }, { status: '在职', isOwner: true })).statusCode,
    ).toBe(422);

    const restored = await patch({ cookie: updaterCookie, 'if-match': '"2"' }, { status: '在职' });
    expect(restored.statusCode).toBe(200);
    expect(restored.headers.etag).toBe('"3"');
  });

  it('旧名册/员工/匿名一律拒绝，且不泄露员工信息', async () => {
    expect((await patch({ cookie: rosterCookie, 'if-match': '"3"' }, { status: '停用' })).statusCode).toBe(403);
    expect((await patch({ cookie: employeeCookie, 'if-match': '"3"' }, { status: '停用' })).statusCode).toBe(401);
    const anonymous = await patch({ 'if-match': '"3"' }, { status: '停用' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.body).not.toContain('状态员工');

    const audit = await test.database.query(
      "SELECT actor_type,actor_id FROM audit_log WHERE action='developer_customer_accounts.employee.status' AND object_id=$1 ORDER BY occurred_at DESC",
      [EMP],
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(audit.rows[0]).toMatchObject({ actor_type: 'platform' });
  });
});

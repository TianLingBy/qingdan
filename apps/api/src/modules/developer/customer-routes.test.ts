import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * #600 B2b-2：轻单客户账号目录两个只读端点。
 * 真实开发者 cookie 解析 + 独立域授予；合成租户/账号，无真实号码。
 */

describe('开发者客户账号 HTTP #600 B2b-2', () => {
  const origin = 'https://qingdan.example';
  const directory = '/api/v1/developer/customers';
  const T2 = randomUUID();
  const T2_OWNER = randomUUID();
  const T2_PHONE = '13900000981';
  let test: TestDatabase;
  let app: FastifyInstance;
  let employeeCookie: string;
  let rosterOnlyId: string;
  let rosterOnlyCookie: string;
  let grantedId: string;
  let grantedCookie: string;

  async function sessionCookie(id: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await test.database.query(
      `INSERT INTO admin_session (id,account_id,token_hash,expires_at)
       VALUES ($1,$2,$3,now()+interval '1 day')`,
      [randomUUID(), id, hashSessionToken(token)],
    );
    return 'qingdan_admin_session=' + token;
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    const db = test.database;
    await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成乙租户','启用',1)", [T2]);
    await db.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
       VALUES ($1,$2,'999001','乙租户老板',$3,'在职',true,3)`,
      [T2_OWNER, T2, T2_PHONE],
    );
    const employee = await createSession(db, {
      tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.ownerEmployeeId,
      ttlDays: 1,
    });
    employeeCookie = 'qingdan_session=' + employee.token;

    // 旧名册读 + 维护权，但没有新域授予。
    rosterOnlyId = randomUUID();
    await db.query(
      `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts)
       VALUES ($1,'旧名册维护','13900000982',true,true,false)`,
      [rosterOnlyId],
    );
    rosterOnlyCookie = await sessionCookie(rosterOnlyId);

    // 隔离 fixture 的受控连接显式授予新域。
    grantedId = randomUUID();
    await db.query(
      `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts)
       VALUES ($1,'获授客户账号','13900000983',false,false,true)`,
      [grantedId],
    );
    grantedCookie = await sessionCookie(grantedId);

    app = buildApp({ database: db, config: testConfig({ publicBaseUrl: origin }) });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await test?.database.close();
  });

  it('获明确授权：两个端点 200，返回合成账号元数据与掩码手机号', async () => {
    const headers = { cookie: grantedCookie };
    const page = await app.inject({ url: directory, headers });
    expect(page.statusCode, page.body).toBe(200);
    const body = page.json() as { items: Array<{ tenantId: string; name: string; owners: unknown[] }> };
    expect(body.items.map((t) => t.tenantId)).toEqual(expect.arrayContaining([DEMO_IDS.tenantId, T2]));
    const second = body.items.find((t) => t.tenantId === T2)!;
    expect(second.name).toBe('合成乙租户');
    expect(second.owners).toHaveLength(1);
    expect(JSON.stringify(second.owners)).toContain('139****0981');
    expect(page.body).not.toContain(T2_PHONE);

    const employees = await app.inject({ url: `${directory}/${T2}/employees`, headers });
    expect(employees.statusCode, employees.body).toBe(200);
    const employeesBody = employees.json() as {
      items: Array<{ id: string; tenantId: string; phoneMasked: string }>;
    };
    expect(employeesBody.items).toHaveLength(1);
    expect(employeesBody.items[0]).toMatchObject({ id: T2_OWNER, tenantId: T2, phoneMasked: '139****0981' });
    expect(employees.body).not.toContain(T2_PHONE);
    expect(employees.body).not.toContain(DEMO_IDS.ownerEmployeeId);
  });

  it('只有旧名册权限：两个端点 403，不返回客户信息且旧后台端点不被阻断', async () => {
    const headers = { cookie: rosterOnlyCookie };
    for (const url of [directory, `${directory}/${T2}/employees`]) {
      const denied = await app.inject({ url, headers });
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain('合成乙租户');
      expect(denied.body).not.toContain('139****0981');
    }
    // 旧名册端点权限不变。
    expect((await app.inject({ url: '/api/v1/admin-accounts', headers })).statusCode).toBe(200);

    const { rows } = await test.database.query<{ actor_type: string; actor_id: string; tenant_id: null }>(
      `SELECT actor_type,actor_id,tenant_id FROM audit_log
        WHERE action=$1 AND result='fail' AND error_code='FORBIDDEN' AND object_type='tenant'`,
      ['developer_customer_accounts.directory.read'],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ actor_type: 'platform', actor_id: 'platform:' + rosterOnlyId, tenant_id: null });
  });

  it('员工 cookie 与匿名一律 401，不进授权分支', async () => {
    for (const headers of [{ cookie: employeeCookie }, {}]) {
      for (const url of [directory, `${directory}/${T2}/employees`]) {
        expect((await app.inject({ url, headers })).statusCode).toBe(401);
      }
    }
  });

  it('路径 tenantId 必须是 UUID；成功读记平台审计（不记搜索词与手机号）', async () => {
    const bad = await app.inject({ url: `${directory}/not-a-uuid/employees`, headers: { cookie: grantedCookie } });
    expect(bad.statusCode).toBe(422);

    const ok = await app.inject({ url: directory + '?keyword=' + encodeURIComponent('乙'), headers: { cookie: grantedCookie } });
    expect(ok.statusCode).toBe(200);
    const { rows } = await test.database.query<{
      actor_type: string;
      actor_id: string;
      object_type: string;
      changes: string;
    }>(
      `SELECT actor_type,actor_id,object_type,changes FROM audit_log
        WHERE action=$1 AND result='success' AND actor_id=$2 ORDER BY occurred_at DESC`,
      ['developer_customer_accounts.directory.read', 'platform:' + grantedId],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ actor_type: 'platform', object_type: 'tenant' });
    expect(rows[0]!.changes).not.toContain('乙');
    expect(rows[0]!.changes).not.toContain(T2_PHONE);
  });
});

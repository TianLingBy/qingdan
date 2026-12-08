import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createSession, hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * #600 W3 HTTP 验收：开发者后台在指定客户下新建普通员工 + 候选 + 个人状态闭环。
 *
 * 真实 Fastify 路由（app.inject），隔离合成数据；员工会话/匿名/旧名册一律拒绝。
 * 不把前端按钮接到 mock：本文件只证明后端真实端点可用。
 */

describe('开发者客户 · 新建员工与候选', () => {
  const origin = 'https://qingdan.example';
  const TA = randomUUID();
  const TB = randomUUID();
  const CA1 = randomUUID();
  const CA2 = randomUUID();
  const CA_DISABLED = randomUUID();
  const CB = randomUUID();
  const PA1 = randomUUID();
  const PA_DISABLED = randomUUID();
  const PB = randomUUID();
  const EMP_B = randomUUID();
  const EXISTING_PHONE = '18900007001';

  let test: TestDatabase;
  let app: FastifyInstance;
  let creatorCookie: string;
  let readerCookie: string;
  let rosterCookie: string;
  let employeeCookie: string;
  let createdId: string;

  const url = (tenantId: string, suffix = '') =>
    `/api/v1/developer/customers/${tenantId}/employees${suffix}`;
  const optionsUrl = (tenantId: string) =>
    `/api/v1/developer/customers/${tenantId}/employee-options`;

  async function sessionCookie(id: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await test.database.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
      [randomUUID(), id, hashSessionToken(token)],
    );
    return 'qingdan_admin_session=' + token;
  }

  function inject(method: 'GET' | 'POST' | 'PATCH', target: string, headers: Record<string, string> = {}, payload?: unknown) {
    return app.inject({ method, url: target, headers: { origin, ...headers }, payload });
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    const db = test.database;
    await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成客户甲','启用',1)", [TA]);
    await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成客户乙','启用',1)", [TB]);
    await db.query(`INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司一','0001')`, [CA1, TA]);
    await db.query(`INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司二','0002')`, [CA2, TA]);
    await db.query(`INSERT INTO company(id,tenant_id,name,code,status) VALUES ($1,$2,'甲已停用','0003','停用')`, [
      CA_DISABLED,
      TA,
    ]);
    await db.query(`INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'乙公司','0001')`, [CB, TB]);
    await db.query(`INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'甲岗位一')`, [PA1, TA]);
    await db.query(`INSERT INTO position(id,tenant_id,name,status) VALUES ($1,$2,'甲岗位停用','停用')`, [
      PA_DISABLED,
      TA,
    ]);
    await db.query(`INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'乙岗位')`, [PB, TB]);
    await db.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
       VALUES ($1,$2,'990001','乙户已有员工',$3,'在职',false,1)`,
      [EMP_B, TB, EXISTING_PHONE],
    );

    const creator = randomUUID();
    const reader = randomUUID();
    const roster = randomUUID();
    await db.query(
      `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts,can_create_customer_accounts)
       VALUES ($1,'可建员工','18900007101',false,false,true,true),
              ($2,'只读客户','18900007102',false,false,true,false),
              ($3,'旧名册维护','18900007103',true,true,false,false)`,
      [creator, reader, roster],
    );
    creatorCookie = await sessionCookie(creator);
    readerCookie = await sessionCookie(reader);
    rosterCookie = await sessionCookie(roster);
    const employeeSession = await createSession(db, { tenantId: TB, employeeId: EMP_B, ttlDays: 1 });
    employeeCookie = 'qingdan_session=' + employeeSession.token;

    app = buildApp({ database: db, config: testConfig({ publicBaseUrl: origin }) });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await test?.database.close();
  });

  it('候选只列本户启用公司/岗位；create 授予可读，只读与旧名册 403，员工/匿名 401', async () => {
    const ok = await inject('GET', optionsUrl(TA), { cookie: creatorCookie });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({
      companies: [
        { id: CA1, name: '甲公司一' },
        { id: CA2, name: '甲公司二' },
      ],
      positions: [{ id: PA1, name: '甲岗位一' }],
    });
    expect((await inject('GET', optionsUrl(TA), { cookie: readerCookie })).statusCode).toBe(403);
    expect((await inject('GET', optionsUrl(TA), { cookie: rosterCookie })).statusCode).toBe(403);
    expect((await inject('GET', optionsUrl(TA), { cookie: employeeCookie })).statusCode).toBe(401);
    expect((await inject('GET', optionsUrl(TA))).statusCode).toBe(401);
    expect((await inject('GET', optionsUrl(TB), { cookie: creatorCookie })).json()).toEqual({
      companies: [{ id: CB, name: '乙公司' }],
      positions: [{ id: PB, name: '乙岗位' }],
    });
  });

  it('POST 新建：201 + 真实 ETag、默认非所有者、掩码、无 If-Match 要求；员工列表立即可见', async () => {
    const response = await inject(
      'POST',
      url(TA),
      { cookie: creatorCookie },
      { name: '新员工甲', phone: '18900007201', companyIds: [CA1, CA2], positionIds: [PA1] },
    );
    expect(response.statusCode, response.body).toBe(201);
    expect(response.headers.etag).toBe('"1"');
    const body = response.json();
    expect(body).toMatchObject({
      tenantId: TA,
      name: '新员工甲',
      phoneMasked: '189****7201',
      status: '在职',
      isOwner: false,
      version: 1,
    });
    expect(response.body).not.toContain('18900007201');
    createdId = body.id;

    const row = (
      await test.database.query<{ employee_no: string }>('SELECT employee_no FROM employee WHERE id=$1', [body.id])
    ).rows[0];
    expect(row).toEqual({ employee_no: '000001' });

    const list = await inject('GET', url(TA), { cookie: creatorCookie });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toContainEqual(body);
  });

  it('重号 409、跨户公司/岗位 404、越权字段 422，都不落新行', async () => {
    const before = (
      await test.database.query<{ n: number }>('SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1', [TA])
    ).rows[0]!.n;
    const duplicate = await inject(
      'POST',
      url(TA),
      { cookie: creatorCookie },
      { name: '重号', phone: EXISTING_PHONE, companyIds: [CA1], positionIds: [PA1] },
    );
    expect(duplicate.statusCode).toBe(409);
    const crossCompany = await inject(
      'POST',
      url(TA),
      { cookie: creatorCookie },
      { name: '跨户公司', phone: '18900007202', companyIds: [CB], positionIds: [PA1] },
    );
    expect(crossCompany.statusCode).toBe(404);
    const crossPosition = await inject(
      'POST',
      url(TA),
      { cookie: creatorCookie },
      { name: '跨户岗位', phone: '18900007203', companyIds: [CA1], positionIds: [PB] },
    );
    expect(crossPosition.statusCode).toBe(404);
    const owner = await inject(
      'POST',
      url(TA),
      { cookie: creatorCookie },
      { name: '越权老板', phone: '18900007204', companyIds: [CA1], positionIds: [PA1], isOwner: true },
    );
    expect(owner.statusCode).toBe(422);
    const noPerm = await inject(
      'POST',
      url(TA),
      { cookie: rosterCookie },
      { name: '无名册', phone: '18900007205', companyIds: [CA1], positionIds: [PA1] },
    );
    expect(noPerm.statusCode).toBe(403);
    expect((await inject('POST', url(TA), { cookie: employeeCookie }, {})).statusCode).toBe(401);
    expect(
      (await test.database.query<{ n: number }>('SELECT count(*)::int AS n FROM employee WHERE tenant_id=$1', [TA]))
        .rows[0]!.n,
    ).toBe(before);
  });

  it('对刚建员工跑真实 PATCH 停用→恢复，重新读取看到状态与版本变化', async () => {
    const disabled = await inject(
      'PATCH',
      url(TA, `/${createdId}/status`),
      { cookie: creatorCookie, 'if-match': '"1"' },
      { status: '停用' },
    );
    // creator 只有 create 授予，没有 update 授予：这里应当 403，证明两条授权分离。
    expect(disabled.statusCode).toBe(403);

    // 追加一个持 update 授予的开发者再执行停用/恢复。
    const updater = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account(id,name,phone,can_update_customer_accounts) VALUES ($1,'可停用','18900007104',true)`,
      [updater],
    );
    const updaterCookie = await sessionCookie(updater);
    const stop = await inject(
      'PATCH',
      url(TA, `/${createdId}/status`),
      { cookie: updaterCookie, 'if-match': '"1"' },
      { status: '停用' },
    );
    expect(stop.statusCode, stop.body).toBe(200);
    expect(stop.headers.etag).toBe('"2"');
    const stopBody = stop.json();
    expect(stopBody).toMatchObject({ id: createdId, status: '停用', version: 2 });

    const restore = await inject(
      'PATCH',
      url(TA, `/${createdId}/status`),
      { cookie: updaterCookie, 'if-match': '"2"' },
      { status: '在职' },
    );
    expect(restore.statusCode, restore.body).toBe(200);
    expect(restore.headers.etag).toBe('"3"');

    // 刷新重新读取。
    const refreshed = await inject('GET', url(TA), { cookie: creatorCookie });
    expect(refreshed.statusCode).toBe(200);
    const found = refreshed.json().items.find((item: { id: string }) => item.id === createdId);
    expect(found).toMatchObject({ id: createdId, status: '在职', version: 3, isOwner: false });

    // 审计：新建记真实开发者，停用/恢复各有一条。
    const audits = await test.database.query<{ action: string; actor_type: string }>(
      'SELECT action,actor_type FROM audit_log WHERE object_id=$1 ORDER BY occurred_at',
      [createdId],
    );
    expect(audits.rows.map((row) => row.action)).toEqual([
      'developer_customer_accounts.employee.create',
      'developer_customer_accounts.employee.status',
      'developer_customer_accounts.employee.status',
    ]);
    expect(audits.rows.every((row) => row.actor_type === 'platform')).toBe(true);
  });
});

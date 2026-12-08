import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';

/**
 * #600 C2：开发者改名 HTTP 验收。
 *
 * 客户名 + 首位 owner 姓名同事务；普通员工只能改非 owner；授权沿用既有 update，两者不互授。
 */

describe('开发者改名 HTTP', () => {
  const origin = 'https://qingdan.example';
  let test: TestDatabase;
  let app: FastifyInstance;
  let noWriterApp: FastifyInstance;
  let tenantAdminCookie: string;
  let employeeAdminCookie: string;
  let phoneSeq = 0;
  function nextPhone() {
    phoneSeq += 1;
    return '189' + String(10000000 + phoneSeq).padStart(8, '0');
  }

  async function sessionCookie(id: string) {
    const token = randomBytes(32).toString('hex');
    await test.database.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
      [randomUUID(), id, hashSessionToken(token)],
    );
    return 'qingdan_admin_session=' + token;
  }

  async function account(columns: string) {
    const id = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account(id,name,phone,${columns}) VALUES ($1,'改名运维',$2,true)`,
      [id, nextPhone()],
    );
    return id;
  }

  async function makeWorld(name = '旧客户名') {
    const tenantId = randomUUID();
    const ownerId = randomUUID();
    const memberId = randomUUID();
    const companyId = randomUUID();
    const ownerPhone = nextPhone();
    const memberPhone = nextPhone();
    await test.database.query(
      `INSERT INTO tenant(id,name,status,version) VALUES ($1,$2,'启用',1)`,
      [tenantId, name],
    );
    await test.database.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
       VALUES ($1,$2,'900001','旧老板',$4,'在职',true,1),
              ($3,$2,'900002','旧员工',$5,'在职',false,1)`,
      [ownerId, tenantId, memberId, ownerPhone, memberPhone],
    );
    await test.database.query(
      `INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'原公司','0001')`,
      [companyId, tenantId],
    );
    return { tenantId, ownerId, memberId, companyId, ownerPhone, memberPhone };
  }

  const renameTenant = (cookie: string, tenantId: string, version: string | undefined, payload: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/developer/customers/${tenantId}/name`,
      headers: { origin, cookie, ...(version ? { 'if-match': version } : {}) },
      payload,
    });
  const renameEmployee = (
    cookie: string,
    tenantId: string,
    employeeId: string,
    version: string | undefined,
    payload: unknown,
  ) =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/developer/customers/${tenantId}/employees/${employeeId}/name`,
      headers: { origin, cookie, ...(version ? { 'if-match': version } : {}) },
      payload,
    });

  beforeAll(async () => {
    test = await createTestDatabase();
    tenantAdminCookie = await sessionCookie(await account('can_update_tenants'));
    employeeAdminCookie = await sessionCookie(await account('can_update_customer_accounts'));
    const config = testConfig({ publicBaseUrl: origin });
    app = buildApp({ database: test.database, tenantWriteDatabase: test.database, config });
    noWriterApp = buildApp({ database: test.database, config });
    await app.ready();
    await noWriterApp.ready();
  });

  afterAll(async () => {
    await app?.close();
    await noWriterApp?.close();
    await test?.database.close();
  });

  it('客户改名：200 + 强 ETag，tenant 与首位 owner 同事务改名并各自递增版本，其他字段零影响', async () => {
    const world = await makeWorld('旧客户名');
    // 新开户会在开户事务内持久化首位 owner；这里直接补上等价绑定。
    await test.database.query('UPDATE tenant SET primary_owner_employee_id=$1 WHERE id=$2', [
      world.ownerId,
      world.tenantId,
    ]);
    const res = await renameTenant(tenantAdminCookie, world.tenantId, '"1"', { name: '  新客户名  ' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers.etag).toBe('"2"');
    expect(res.json()).toEqual({ tenantId: world.tenantId, name: '新客户名', version: 2 });

    const tenant = (
      await test.database.query<{ name: string; version: number; status: string }>(
        'SELECT name,version,status FROM tenant WHERE id=$1',
        [world.tenantId],
      )
    ).rows[0];
    expect(tenant).toEqual({ name: '新客户名', version: 2, status: '启用' });
    const owner = (
      await test.database.query<{ name: string; version: number; phone: string; is_owner: boolean }>(
        'SELECT name,version,phone,is_owner FROM employee WHERE id=$1',
        [world.ownerId],
      )
    ).rows[0];
    expect(owner).toEqual({ name: '新客户名', version: 2, phone: world.ownerPhone, is_owner: true });
    // 员工、公司、手机号、状态、授权均不变。
    const member = (
      await test.database.query<{ name: string; version: number }>(
        'SELECT name,version FROM employee WHERE id=$1',
        [world.memberId],
      )
    ).rows[0];
    expect(member).toEqual({ name: '旧员工', version: 1 });
    const company = (
      await test.database.query<{ name: string }>('SELECT name FROM company WHERE id=$1', [world.companyId])
    ).rows[0];
    expect(company).toEqual({ name: '原公司' });
    const audit = (
      await test.database.query<{ action: string; changes: string }>(
        "SELECT action,changes::text AS changes FROM audit_log WHERE object_id=$1 AND action='developer_tenants.customer.rename'",
        [world.tenantId],
      )
    ).rows[0];
    expect(audit!.action).toBe('developer_tenants.customer.rename');
    expect(audit!.changes).not.toMatch(/189\d{8}/);
  });

  it('普通员工改名：200 回目录实体；只改该员工；owner 目标 403、跨户 404', async () => {
    const world = await makeWorld('员工改名客户');
    const ok = await renameEmployee(employeeAdminCookie, world.tenantId, world.memberId, '"1"', { name: '新员工名' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers.etag).toBe('"2"');
    expect(ok.json()).toMatchObject({
      id: world.memberId,
      tenantId: world.tenantId,
      name: '新员工名',
      status: '在职',
      isOwner: false,
      version: 2,
    });
    expect(ok.json().phoneMasked).toBe(world.memberPhone.slice(0, 3) + '****' + world.memberPhone.slice(7));

    // owner 不能走员工改名（含首位/其他 owner）。
    expect(
      (await renameEmployee(employeeAdminCookie, world.tenantId, world.ownerId, '"1"', { name: '改老板' })).statusCode,
    ).toBe(403);
    // 跨户员工 id → 404，且目标户员工不受影响。
    const other = await makeWorld('别户');
    expect(
      (await renameEmployee(employeeAdminCookie, world.tenantId, other.memberId, '"1"', { name: '越户' })).statusCode,
    ).toBe(404);
    const ownerName = (
      await test.database.query<{ name: string }>('SELECT name FROM employee WHERE id=$1', [world.ownerId])
    ).rows[0];
    expect(ownerName).toEqual({ name: '旧老板' });
  });

  it('If-Match：缺 428、旧版本 409、非法姓名 422；无权与无写通道拒绝', async () => {
    const world = await makeWorld();
    expect((await renameTenant(tenantAdminCookie, world.tenantId, undefined, { name: 'x' })).statusCode).toBe(428);
    expect((await renameTenant(tenantAdminCookie, world.tenantId, '"9"', { name: 'x' })).statusCode).toBe(409);
    expect((await renameTenant(tenantAdminCookie, world.tenantId, '"1"', { name: '   ' })).statusCode).toBe(422);
    expect(
      (await renameTenant(tenantAdminCookie, world.tenantId, '"1"', { name: '过长'.repeat(40) })).statusCode,
    ).toBe(422);
    // 授权不互授。
    expect((await renameTenant(employeeAdminCookie, world.tenantId, '"1"', { name: '越权' })).statusCode).toBe(403);
    expect(
      (await renameEmployee(tenantAdminCookie, world.tenantId, world.memberId, '"1"', { name: '越权' })).statusCode,
    ).toBe(403);
    // 未配置专用写通道 → NOT_IMPLEMENTED，且不改动。
    const res = await noWriterApp.inject({
      method: 'PATCH',
      url: `/api/v1/developer/customers/${world.tenantId}/name`,
      headers: { origin, cookie: tenantAdminCookie, 'if-match': '"1"' },
      payload: { name: '无通道' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.json()).toMatchObject({ code: 'NOT_IMPLEMENTED' });
    const tenant = (
      await test.database.query<{ name: string; version: number }>('SELECT name,version FROM tenant WHERE id=$1', [
        world.tenantId,
      ])
    ).rows[0];
    expect(tenant).toEqual({ name: '旧客户名', version: 1 });
  });

  it('无可信首位 owner：客户改名拒绝且整笔回滚（不部分改客户名或员工名）', async () => {
    // 无持久化绑定、无审计证据。
    const noEvidence = await makeWorld('无证据客户');
    const missing = await renameTenant(tenantAdminCookie, noEvidence.tenantId, '"1"', { name: '不应生效' });
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toMatchObject({ code: 'STATE_CONFLICT', details: { reason: 'PRIMARY_OWNER_MISSING' } });

    // 有审计但指向的人已不是 owner → 拒绝，且客户/owner 名字都保持旧值。
    const stale = randomUUID();
    const current = randomUUID();
    const changedTenant = randomUUID();
    await test.database.query(`INSERT INTO tenant(id,name,status,version) VALUES ($1,'换主客户','启用',1)`, [changedTenant]);
    await test.database.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
       VALUES ($1,$3,'900003','旧首位',$4,'在职',false,1),
              ($2,$3,'900004','现owner',$5,'在职',true,1)`,
      [stale, current, changedTenant, nextPhone(), nextPhone()],
    );
    await test.database.query(
      `INSERT INTO audit_log(id,occurred_at,actor_type,actor_id,source,action,object_type,object_id,changes,result,request_id)
       VALUES (gen_random_uuid(),now(),'platform','platform:test','cli','developer_tenants.customer.create','tenant',$1,$2::jsonb,'success','req-x')`,
      [changedTenant, JSON.stringify({ ownerEmployeeId: stale })],
    );
    const rejected = await renameTenant(tenantAdminCookie, changedTenant, '"1"', { name: '换主不应生效' });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ details: { reason: 'PRIMARY_OWNER_CHANGED' } });
    const before = (
      await test.database.query<{ name: string; version: number }>('SELECT name,version FROM tenant WHERE id=$1', [
        changedTenant,
      ])
    ).rows[0];
    expect(before).toEqual({ name: '换主客户', version: 1 });
    const owner = (
      await test.database.query<{ name: string; version: number }>('SELECT name,version FROM employee WHERE id=$1', [
        stale,
      ])
    ).rows[0];
    expect(owner).toEqual({ name: '旧首位', version: 1 });
  });
});

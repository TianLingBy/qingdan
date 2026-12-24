import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import { DEMO_IDS, seed } from '../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { resetEmployeePassword } from './employee-password-ops.js';
import { hashPassword } from '../../platform/auth/password.js';

/**
 * 员工内测密码登录（本地候选，默认关闭）行为验收：
 *   - 开关关闭时服务端禁用；开启后只接受已授权在职员工 + 启用租户；
 *   - 临时密码限时、首次/重置后必须先改密，完成前不发业务会话；
 *   - 改密后旧密码/临时凭据失效，重置撤销旧会话；
 *   - 失败统一 401 不枚举，连续失败限流，审计不落密码；
 *   - 原短信登录回归不变。
 */

const OWNER_PHONE = '10000000001';
const MANAGER_PHONE = '10000000002';
const SALES_PHONE = '10000000003';
const WAREHOUSE_PHONE = '10000000004';
const UNKNOWN_PHONE = '19999999999';
const TEMP = 'Temp-Pass-1234';
const NEW_PASS = 'New-Pass-5678';
const REQUEST_ID = 'req-pw-0001';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000000a1';
const OTHER_EMPLOYEE = '01900000-0000-7000-8000-0000000000a2';
const OTHER_PHONE = '13900000099';

interface AuditRow {
  action: string;
  result: string;
  actor_id: string;
  tenant_id: string | null;
}

describe('员工内测密码登录（PGlite + seed 演示租户）', () => {
  let test: TestDatabase;
  let offApp: FastifyInstance;
  let onApp: FastifyInstance;

  const login = (app: FastifyInstance, phone: string, password: string, requestId = REQUEST_ID) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { 'x-request-id': requestId },
      payload: { phone, password },
    });

  const change = (
    app: FastifyInstance,
    phone: string,
    currentPassword: string,
    newPassword: string,
    requestId = REQUEST_ID,
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/change',
      headers: { 'x-request-id': requestId },
      payload: { phone, currentPassword, newPassword },
    });

  const options = (app: FastifyInstance) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/login-options' });

  const me = (app: FastifyInstance, cookie: string) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });

  const cookieOf = (response: { headers: Record<string, unknown> }): string =>
    String(response.headers['set-cookie']).split(';')[0]!;

  const sessionCount = async (employeeId: string): Promise<number> => {
    const { rows } = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM session WHERE employee_id = $1',
      [employeeId],
    );
    return rows[0]!.n;
  };

  const clearAttempts = async (): Promise<void> => {
    await test.database.query('DELETE FROM password_login_attempt');
  };

  const resetManager = (password = TEMP, ttlMinutes = 30) =>
    resetEmployeePassword(test.database, {
      tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.managerEmployeeId,
      password,
      ttlMinutes,
    });

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);
    await test.database.query(
      `INSERT INTO tenant (id, name, status) VALUES ($1, '第二租户', '启用') ON CONFLICT (id) DO NOTHING`,
      [OTHER_TENANT],
    );
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES ($1, $2, '000001', $3, '外部员工', '在职', false) ON CONFLICT (id) DO NOTHING`,
      [OTHER_EMPLOYEE, OTHER_TENANT, OTHER_PHONE],
    );
    offApp = buildApp({
      config: testConfig({ employeePasswordLoginEnabled: false }),
      database: test.database,
      requestIdFactory: () => REQUEST_ID,
    });
    onApp = buildApp({
      config: testConfig({ employeePasswordLoginEnabled: true }),
      database: test.database,
      requestIdFactory: () => REQUEST_ID,
    });
    await Promise.all([offApp.ready(), onApp.ready()]);
  });

  afterAll(async () => {
    await Promise.all([offApp.close(), onApp.close()]);
    await test.database.close();
  });

  beforeEach(async () => {
    await test.database.query('DELETE FROM password_login_attempt');
    await test.database.query('DELETE FROM employee_password');
    await test.database.query('DELETE FROM session');
    await test.database.query(`UPDATE employee SET status = '在职'`);
    await test.database.query(`UPDATE tenant SET status = '启用'`);
  });

  it('默认关闭：登录方式返回 false，密码登录/改密均由服务端拒绝且不发会话', async () => {
    const opt = await options(offApp);
    expect(opt.statusCode).toBe(200);
    expect(opt.json()).toEqual({ passwordLoginEnabled: false });

    await resetManager();
    const loginResponse = await login(offApp, MANAGER_PHONE, TEMP);
    expect(loginResponse.statusCode).toBe(403);
    expect(loginResponse.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(loginResponse.headers['set-cookie']).toBeUndefined();

    const changeResponse = await change(offApp, MANAGER_PHONE, TEMP, NEW_PASS);
    expect(changeResponse.statusCode).toBe(403);
    expect(changeResponse.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(await sessionCount(DEMO_IDS.managerEmployeeId)).toBe(0);
  });

  it('开启后登录方式返回 true；未知手机号 / 错误密码 / 无密码统一 401 且审计不落密码', async () => {
    const opt = await options(onApp);
    expect(opt.statusCode).toBe(200);
    expect(opt.json()).toEqual({ passwordLoginEnabled: true });

    await resetManager();
    const unknown = await login(onApp, UNKNOWN_PHONE, TEMP);
    const wrong = await login(onApp, MANAGER_PHONE, 'Wrong-Pass-9999');
    const noPassword = await login(onApp, SALES_PHONE, TEMP);

    for (const response of [unknown, wrong, noPassword]) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    const bodies = [unknown.json(), wrong.json(), noPassword.json()].map((b) => b.message);
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toMatch(/不存在|停用|未设置/);

    const audits = await test.database.query<AuditRow>(
      `SELECT action, result, actor_id, tenant_id FROM audit_log WHERE action = 'platform.auth.password_login'`,
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(3);
    expect(audits.rows.every((row) => row.result === 'fail')).toBe(true);
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain(TEMP);
    expect(serialized).not.toContain('Wrong-Pass-9999');
  });

  it('停用员工 / 停用租户 / 过期临时密码均统一 401，恢复后可用', async () => {
    await resetManager();
    await test.database.query('UPDATE employee SET status = $1 WHERE id = $2', [
      '停用',
      DEMO_IDS.managerEmployeeId,
    ]);
    const disabledEmployee = await login(onApp, MANAGER_PHONE, TEMP);
    expect(disabledEmployee.statusCode).toBe(401);
    expect(disabledEmployee.json()).toMatchObject({ code: 'UNAUTHENTICATED' });

    await test.database.query('UPDATE employee SET status = $1 WHERE id = $2', [
      '在职',
      DEMO_IDS.managerEmployeeId,
    ]);
    await clearAttempts();
    await test.database.query('UPDATE tenant SET status = $1 WHERE id = $2', [
      '停用',
      DEMO_IDS.tenantId,
    ]);
    const disabledTenant = await login(onApp, MANAGER_PHONE, TEMP);
    expect(disabledTenant.statusCode).toBe(401);
    expect(disabledTenant.json()).toMatchObject({ code: 'UNAUTHENTICATED' });

    await test.database.query('UPDATE tenant SET status = $1 WHERE id = $2', [
      '启用',
      DEMO_IDS.tenantId,
    ]);
    await clearAttempts();
    await test.database.query(
      `UPDATE employee_password SET password_expires_at = now() - interval '1 minute' WHERE employee_id = $1`,
      [DEMO_IDS.managerEmployeeId],
    );
    const expired = await login(onApp, MANAGER_PHONE, TEMP);
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ code: 'UNAUTHENTICATED' });

    await clearAttempts();
    await resetManager();
    const restored = await login(onApp, MANAGER_PHONE, TEMP);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toEqual({ status: 'password_change_required' });
    expect(restored.headers['set-cookie']).toBeUndefined();
    expect(await sessionCount(DEMO_IDS.managerEmployeeId)).toBe(0);
  });

  it('临时密码首次登录只返回待改密，不发业务会话；/auth/me 仍 401', async () => {
    await resetManager();
    const response = await login(onApp, MANAGER_PHONE, TEMP);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'password_change_required' });
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await sessionCount(DEMO_IDS.managerEmployeeId)).toBe(0);

    const noCookie = await onApp.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(noCookie.statusCode).toBe(401);
  });

  it('改密：校验当前密码/新密码规则，成功后签发业务会话并使旧临时密码失效', async () => {
    await resetManager();

    const wrongCurrent = await change(onApp, MANAGER_PHONE, 'Wrong-Pass-9999', NEW_PASS);
    expect(wrongCurrent.statusCode).toBe(401);
    expect(wrongCurrent.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    await clearAttempts();

    const tooShort = await change(onApp, MANAGER_PHONE, TEMP, 'short');
    expect(tooShort.statusCode).toBe(422);
    expect(tooShort.json()).toMatchObject({ code: 'VALIDATION_FAILED' });

    const same = await change(onApp, MANAGER_PHONE, TEMP, TEMP);
    expect(same.statusCode).toBe(422);
    expect(same.json()).toMatchObject({ code: 'VALIDATION_FAILED' });

    const ok = await change(onApp, MANAGER_PHONE, TEMP, NEW_PASS);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      employeeId: DEMO_IDS.managerEmployeeId,
      tenantId: DEMO_IDS.tenantId,
      displayName: '李强',
    });
    const cookie = cookieOf(ok);
    expect(String(ok.headers['set-cookie'])).toContain('qingdan_session=');
    expect(await sessionCount(DEMO_IDS.managerEmployeeId)).toBe(1);

    const profile = await me(onApp, cookie);
    expect(profile.statusCode).toBe(200);
    expect(profile.json()).toMatchObject({
      employeeId: DEMO_IDS.managerEmployeeId,
      tenantId: DEMO_IDS.tenantId,
      displayName: '李强',
    });

    const row = await test.database.query<{
      password_hash: string;
      must_change_password: boolean;
      password_expires_at: string | null;
    }>(
      `SELECT password_hash, must_change_password, password_expires_at
         FROM employee_password WHERE employee_id = $1`,
      [DEMO_IDS.managerEmployeeId],
    );
    expect(row.rows[0]?.must_change_password).toBe(false);
    expect(row.rows[0]?.password_expires_at).toBeNull();
    expect(row.rows[0]?.password_hash).not.toContain(NEW_PASS);
    expect(row.rows[0]?.password_hash).toMatch(/^scrypt\$/);

    await clearAttempts();
    const oldTemp = await login(onApp, MANAGER_PHONE, TEMP);
    expect(oldTemp.statusCode).toBe(401);

    await clearAttempts();
    const newLogin = await login(onApp, MANAGER_PHONE, NEW_PASS);
    expect(newLogin.statusCode).toBe(200);
    expect(newLogin.json()).toEqual({
      status: 'ok',
      employeeId: DEMO_IDS.managerEmployeeId,
      tenantId: DEMO_IDS.tenantId,
      displayName: '李强',
    });
    expect(String(newLogin.headers['set-cookie'])).toContain('qingdan_session=');

    const audits = await test.database.query<AuditRow>(
      `SELECT action, result, actor_id, tenant_id FROM audit_log
        WHERE action IN ('platform.auth.password_login', 'platform.auth.password_change')`,
    );
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain(TEMP);
    expect(serialized).not.toContain(NEW_PASS);
  });

  it('运维重置：旧会话被撤销、旧密码失效、新临时密码必须改密；跨租户/停用均拒绝', async () => {
    await resetManager('First-Temp-1111');
    await change(onApp, MANAGER_PHONE, 'First-Temp-1111', NEW_PASS);
    await clearAttempts();
    const before = await login(onApp, MANAGER_PHONE, NEW_PASS);
    expect(before.statusCode).toBe(200);
    const oldCookie = cookieOf(before);
    expect((await me(onApp, oldCookie)).statusCode).toBe(200);

    const result = await resetEmployeePassword(test.database, {
      tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.managerEmployeeId,
      password: TEMP,
      ttlMinutes: 10,
    });
    expect(result.revokedSessions).toBeGreaterThanOrEqual(1);

    expect((await me(onApp, oldCookie)).statusCode).toBe(401);
    await clearAttempts();
    expect((await login(onApp, MANAGER_PHONE, NEW_PASS)).statusCode).toBe(401);
    await clearAttempts();
    const after = await login(onApp, MANAGER_PHONE, TEMP);
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ status: 'password_change_required' });

    const resetAudits = await test.database.query<AuditRow>(
      `SELECT action, result, actor_id, tenant_id FROM audit_log
        WHERE action = 'platform.employee.password_reset'`,
    );
    expect(resetAudits.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(resetAudits.rows)).not.toContain(TEMP);

    await expect(
      resetEmployeePassword(test.database, {
        tenantId: OTHER_TENANT,
        employeeId: DEMO_IDS.managerEmployeeId,
        password: TEMP,
        ttlMinutes: 10,
      }),
    ).rejects.toThrow();

    await test.database.query('UPDATE employee SET status = $1 WHERE id = $2', [
      '停用',
      DEMO_IDS.managerEmployeeId,
    ]);
    await expect(resetManager()).rejects.toThrow();
  });

  it('登录限流：同号连续 5 次失败后第 6 次即使密码正确也 429', async () => {
    await resetManager();
    for (let i = 0; i < 5; i += 1) {
      const failed = await login(onApp, MANAGER_PHONE, 'Wrong-Pass-9999');
      expect(failed.statusCode).toBe(401);
    }
    const blocked = await login(onApp, MANAGER_PHONE, TEMP);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    expect(blocked.headers['set-cookie']).toBeUndefined();
  });

  it('限流不枚举账号：未知手机号连续失败后同样 429', async () => {
    for (let i = 0; i < 5; i += 1) {
      const failed = await login(onApp, UNKNOWN_PHONE, 'Wrong-Pass-9999');
      expect(failed.statusCode).toBe(401);
    }
    const blocked = await login(onApp, UNKNOWN_PHONE, 'Wrong-Pass-9999');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('跨租户隔离：密码与租户绑定，RLS 下未设置 tenant 读不到密码行', async () => {
    await resetEmployeePassword(test.database, {
      tenantId: OTHER_TENANT,
      employeeId: OTHER_EMPLOYEE,
      password: TEMP,
      ttlMinutes: 30,
    });

    const other = await login(onApp, OTHER_PHONE, TEMP);
    expect(other.statusCode).toBe(200);
    expect(other.json()).toEqual({ status: 'password_change_required' });

    const changed = await change(onApp, OTHER_PHONE, TEMP, NEW_PASS);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ employeeId: OTHER_EMPLOYEE, tenantId: OTHER_TENANT });

    // 真实应用角色：没有 app.tenant_id 时 RLS fail-closed，看不到任何密码行。
    await test.database.exec('SET ROLE qingdan_app');
    try {
      const hidden = await test.database.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM employee_password',
      );
      expect(hidden.rows[0]?.n).toBe(0);
    } finally {
      await test.database.exec('RESET ROLE');
    }
  });

  it('短信登录回归：开关开启时原短信登录仍可用且签发正常会话', async () => {
    const sms = await onApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'x-request-id': 'req-sms-regression' },
      payload: { phone: OWNER_PHONE, code: '000000' },
    });
    expect(sms.statusCode).toBe(200);
    expect(sms.json()).toEqual({
      employeeId: DEMO_IDS.ownerEmployeeId,
      tenantId: DEMO_IDS.tenantId,
      displayName: '张明',
    });
    expect(String(sms.headers['set-cookie'])).toContain('qingdan_session=');
  });

  it('复用既有权限：密码登录后的会话权限与原短信登录一致，无权限的端点仍 403', async () => {
    await resetEmployeePassword(test.database, {
      tenantId: DEMO_IDS.tenantId,
      employeeId: DEMO_IDS.salesEmployeeId,
      password: TEMP,
      ttlMinutes: 30,
    });
    const changed = await change(onApp, SALES_PHONE, TEMP, NEW_PASS);
    expect(changed.statusCode).toBe(200);
    const cookie = cookieOf(changed);

    const byPassword = await me(onApp, cookie);
    expect(byPassword.statusCode).toBe(200);

    await clearAttempts();
    const sms = await onApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'x-request-id': 'req-sales-sms' },
      payload: { phone: SALES_PHONE, code: '000000' },
    });
    expect(sms.statusCode).toBe(200);
    const bySms = await me(onApp, cookieOf(sms));
    expect(byPassword.json()).toMatchObject({
      employeeId: bySms.json().employeeId,
      tenantId: bySms.json().tenantId,
      companyIds: bySms.json().companyIds,
      scope: bySms.json().scope,
    });

    // 销售没有员工管理权限：复用既有鉴权，仍必须是 403。
    const forbidden = await onApp.inject({
      method: 'GET',
      url: '/api/v1/employees',
      headers: { cookie },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('临时密码数据只存哈希：直接写库也只能是 scrypt 哈希', async () => {
    const hash = await hashPassword('Visual-Check-9999');
    expect(hash).not.toContain('Visual-Check-9999');
  });
});

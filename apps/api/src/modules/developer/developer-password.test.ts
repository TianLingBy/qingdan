import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { resetEmployeePassword } from '../platform/employee-password-ops.js';
import { hashLoginCode } from '../platform/usecases/send-code.js';
import { setAdminAccountStatus } from './accounts.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import { grantDualIdentity } from './dual-identity-ops.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  completeDeveloperBoundLogin,
  completeDeveloperPasswordEnrollment,
  cookiePairOf,
  createMfaTestClient,
  createMfaTestKeyRing,
  nextTotpTimestamp,
  totpCode,
} from './mfa-test-helpers.js';

const ORIGIN = 'https://admin.example';
const TEMP_EMP = '合成员工临时密码9';
const FINAL_EMP = '合成员工正式密码9';
const TEMP_DEV = '合成开发者临时密码9';
const FINAL_DEV = '合成开发者正式密码9';
const MFA_RING = createMfaTestKeyRing();

let test: TestDatabase;
let db: Database;
let appOn: FastifyInstance;
let appOff: FastifyInstance;
let appEmpOnly: FastifyInstance;
let appDevOnly: FastifyInstance;
let tenantId: string;
let maintainerId: string;
let maintainerSessionId: string;
let phoneSeq = 0;
let employeeSeq = 0;

function nextPhone(): string {
  phoneSeq += 1;
  return '136' + String(20000000 + phoneSeq).padStart(8, '0');
}

async function insertEmployee(phone: string, status = '在职'): Promise<string> {
  const id = randomUUID();
  employeeSeq += 1;
  await db.query(
    `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status)
     VALUES ($1, $2, $3, $4, '合成员工', $5)`,
    [id, tenantId, String(200000 + employeeSeq).padStart(6, '0'), phone, status],
  );
  return id;
}

async function insertAdmin(phone: string, status = 'active'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成管理员', $2, $3)`,
    [id, phone, status],
  );
  return id;
}

function cookieOf(response: { headers: Record<string, unknown> }, name: string): string {
  return cookiePairOf(response, name);
}

function emailConfig(overrides: {
  employeePasswordLoginEnabled?: boolean;
  developerPasswordLoginEnabled?: boolean;
} = {}) {
  return testConfig({
    nodeEnv: 'test',
    publicBaseUrl: ORIGIN,
    employeePasswordLoginEnabled: true,
    developerPasswordLoginEnabled: true,
    developerMfaKeyRing: MFA_RING,
    developerMfaKeyFile: 'synthetic-test-key-file',
    developerMfaKeyStatus: 'ready',
    ...overrides,
  });
}

function postDev(
  app: FastifyInstance,
  route: string,
  payload: Record<string, unknown>,
  cookie = '',
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/developer/auth/password/${route}`,
    headers: { origin: ORIGIN, cookie },
    payload,
  });
}

function postEmp(
  app: FastifyInstance,
  route: string,
  payload: Record<string, unknown>,
  cookie = '',
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/auth/password/${route}`,
    headers: { origin: ORIGIN, cookie },
    payload,
  });
}

async function setupAdminPassword(phone: string, status = 'active'): Promise<{ id: string }> {
  const id = await insertAdmin(phone, status);
  await resetDeveloperPassword(db, { adminAccountId: id, password: TEMP_DEV, ttlMinutes: 30 });
  return { id };
}

async function activateEmployee(phone: string, password = FINAL_EMP): Promise<{ id: string; cookie: string }> {
  const id = await insertEmployee(phone);
  await resetEmployeePassword(db, { tenantId, employeeId: id, password: TEMP_EMP, ttlMinutes: 30 });
  const changed = await postEmp(appOn, 'change', {
    phone,
    currentPassword: TEMP_EMP,
    newPassword: password,
  });
  expect(changed.statusCode).toBe(200);
  return { id, cookie: cookieOf(changed, 'qingdan_session') };
}

async function activateDeveloper(
  phone: string,
  password = FINAL_DEV,
): Promise<{ id: string; cookie: string; cookieHeader: string; secret: string; recoveryCodes: string[] }> {
  const { id } = await setupAdminPassword(phone);
  const flow = await completeDeveloperPasswordEnrollment({
    app: appOn,
    origin: ORIGIN,
    phone,
    tempPassword: TEMP_DEV,
    finalPassword: password,
  });
  return {
    id,
    cookie: flow.sessionCookiePair,
    cookieHeader: flow.cookieHeader,
    secret: flow.secret,
    recoveryCodes: flow.recoveryCodes,
  };
}

beforeAll(async () => {
  test = await createTestDatabase();
  db = test.database;
  tenantId = randomUUID();
  await db.query(`INSERT INTO tenant (id, name, status) VALUES ($1, '合成企业', '启用')`, [tenantId]);
  maintainerId = await insertAdmin(nextPhone());
  await db.query('UPDATE admin_account SET can_update=true WHERE id=$1', [maintainerId]);
  maintainerSessionId = randomUUID();
  await db.query(
    `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
     VALUES ($1, $2, 'maintainer', now() + interval '1 day')`,
    [maintainerSessionId, maintainerId],
  );
  const smsSender = { async sendLoginCode() {} };
  appOn = buildApp({ database: db, config: emailConfig(), logger: false, smsSender });
  appOff = buildApp({
    database: db,
    config: emailConfig({ employeePasswordLoginEnabled: false, developerPasswordLoginEnabled: false }),
    logger: false,
    smsSender,
  });
  appEmpOnly = buildApp({
    database: db,
    config: emailConfig({ developerPasswordLoginEnabled: false }),
    logger: false,
    smsSender,
  });
  appDevOnly = buildApp({
    database: db,
    config: emailConfig({ employeePasswordLoginEnabled: false }),
    logger: false,
    smsSender,
  });
  await Promise.all([appOn.ready(), appOff.ready(), appEmpOnly.ready(), appDevOnly.ready()]);
});

afterAll(async () => {
  await Promise.all([appOn?.close(), appOff?.close(), appEmpOnly?.close(), appDevOnly?.close()]);
  await db?.close();
});

describe('开发者内测密码开关（默认关闭、与员工开关独立）', () => {
  it('关闭时 login-options=false 且登录/改密 403；员工开关不会打开开发者开关，反之亦然', async () => {
    const offOptions = await appOff.inject({ url: '/api/v1/developer/auth/login-options' });
    expect(offOptions.statusCode).toBe(200);
    expect(offOptions.json()).toEqual({ passwordLoginEnabled: false });
    const phone = nextPhone();
    await setupAdminPassword(phone);
    for (const res of [
      await postDev(appOff, 'login', { phone, password: TEMP_DEV }),
      await postDev(appOff, 'change', { phone, currentPassword: TEMP_DEV, newPassword: FINAL_DEV }),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    expect((await appEmpOnly.inject({ url: '/api/v1/auth/login-options' })).json()).toEqual({
      passwordLoginEnabled: true,
    });
    expect((await appEmpOnly.inject({ url: '/api/v1/developer/auth/login-options' })).json()).toEqual({
      passwordLoginEnabled: false,
    });
    expect((await postDev(appEmpOnly, 'login', { phone, password: TEMP_DEV })).statusCode).toBe(403);

    expect((await appDevOnly.inject({ url: '/api/v1/auth/login-options' })).json()).toEqual({
      passwordLoginEnabled: false,
    });
    expect((await appDevOnly.inject({ url: '/api/v1/developer/auth/login-options' })).json()).toEqual({
      passwordLoginEnabled: true,
    });
    const employeePhone = nextPhone();
    await insertEmployee(employeePhone);
    expect((await postEmp(appDevOnly, 'login', { phone: employeePhone, password: TEMP_EMP })).statusCode).toBe(403);
  });
});

describe('开发者临时密码、首登强制改密、重置与停用', () => {
  it('未知/错误/停用/未设密码统一 401；固定开发码不能当开发者密码；失败审计不泄露凭据或手机号', async () => {
    const activePhone = nextPhone();
    await insertAdmin(activePhone);
    const disabledPhone = nextPhone();
    const disabledId = await insertAdmin(disabledPhone);
    await db.query('UPDATE admin_account SET status=$2 WHERE id=$1', [disabledId, 'disabled']);
    const knownPhone = nextPhone();
    await setupAdminPassword(knownPhone);

    const attempts = [
      { phone: activePhone, password: '000000' },
      { phone: activePhone, password: '000000' },
      { phone: activePhone, password: '000000' },
      { phone: activePhone, password: '000000' },
      { phone: activePhone, password: '000000' },
      { phone: disabledPhone, password: TEMP_DEV },
      { phone: knownPhone, password: '错误密码' },
      { phone: knownPhone, password: '000000' },
      { phone: knownPhone, password: 'x' },
      { phone: nextPhone(), password: TEMP_DEV },
      { phone: nextPhone(), password: '000000' },
    ];
    for (const payload of attempts) {
      const res = await postDev(appOn, 'login', payload);
      expect([401, 429]).toContain(res.statusCode);
      expect(res.headers['set-cookie']).toBeUndefined();
      if (res.statusCode === 401) expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    const audit = await db.query<{ actor_id: string; changes: unknown }>(
      `SELECT actor_id, changes FROM audit_log WHERE action IN
        ('api_integration.admin_auth.password_login','api_integration.admin_auth.login')`,
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(audit.rows);
    expect(serialized).not.toContain(TEMP_DEV);
    expect(serialized).not.toContain('000000');
    for (const phone of [activePhone, disabledPhone, knownPhone]) expect(serialized).not.toContain(phone);
  });

  it('临时密码首次登录只返回 password_change_required，仅发挑战 Cookie 不签会话；扫码绑定、验证、确认后才签独立 Cookie，且旧临时密码失效', async () => {
    const phone = nextPhone();
    const adminId = await insertAdmin(phone);
    await resetDeveloperPassword(db, { adminAccountId: adminId, password: TEMP_DEV, ttlMinutes: 30 });
    const client = createMfaTestClient(appOn, ORIGIN);

    const first = await client.post('/password/login', { phone, password: TEMP_DEV });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ status: 'password_change_required' });
    expect(cookiePairOf(first, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect(first.headers['set-cookie']).toBeDefined();
    expect((await db.query('SELECT 1 FROM admin_session WHERE account_id=$1', [adminId])).rows).toHaveLength(0);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me' })).statusCode).toBe(401);

    expect(
      (await appOn.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/password/change',
        headers: { origin: ORIGIN },
        payload: { newPassword: FINAL_DEV },
      })).statusCode,
    ).toBe(401);
    expect(
      (await client.post('/password/change', { newPassword: TEMP_DEV })).statusCode,
    ).toBe(422);
    expect(
      (await client.post('/password/change', { newPassword: 'short' })).statusCode,
    ).toBe(422);

    const changed = await client.post('/password/change', { newPassword: FINAL_DEV });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ status: 'enrollment_required' });
    expect(cookiePairOf(changed, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect((await db.query('SELECT 1 FROM admin_session WHERE account_id=$1', [adminId])).rows).toHaveLength(0);

    const setup = await client.post('/mfa/setup', {});
    expect(setup.statusCode).toBe(200);
    const setupBody = setup.json() as { secret: string; otpauthUri: string };
    expect(Object.keys(setupBody).sort()).toEqual(['otpauthUri', 'secret']);
    expect(setupBody.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const verify = await client.post('/mfa/verify', {
      code: totpCode(setupBody.secret),
    });
    expect(verify.statusCode).toBe(200);
    const verifyBody = verify.json() as { status: string; recoveryCodes: string[] };
    expect(verifyBody.status).toBe('enrollment_ack_required');
    expect(verifyBody.recoveryCodes).toHaveLength(10);
    expect(cookiePairOf(verify, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect((await db.query('SELECT 1 FROM admin_session WHERE account_id=$1', [adminId])).rows).toHaveLength(0);

    const ack = await client.post('/mfa/ack', { confirmed: true });
    expect(ack.statusCode).toBe(200);
    expect(ack.json()).toEqual({
      status: 'ok',
      id: adminId,
      name: '合成管理员',
      scopes: ['api_integration.read'],
    });
    expect(ack.json()).not.toHaveProperty('password');
    const rawCookie = String(
      (ack.headers['set-cookie'] as string[] | string | undefined) instanceof Array
        ? (ack.headers['set-cookie'] as string[]).find((item) =>
            item.startsWith(`${ADMIN_SESSION_COOKIE_NAME}=`),
          )
        : ack.headers['set-cookie'],
    );
    expect(rawCookie).toMatch(/qingdan_admin_session=[0-9a-f]{64};/);
    expect(rawCookie).toContain('HttpOnly');
    expect(rawCookie).toContain('Secure');
    expect(rawCookie).toContain('SameSite=Strict');
    const cookie = cookiePairOf(ack, ADMIN_SESSION_COOKIE_NAME);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie } })).statusCode).toBe(200);

    expect((await postDev(appOn, 'login', { phone, password: TEMP_DEV })).statusCode).toBe(401);
    const boundLogin = await completeDeveloperBoundLogin({
      app: appOn,
      origin: ORIGIN,
      db,
      accountId: adminId,
      phone,
      password: FINAL_DEV,
      secret: setupBody.secret,
    });
    expect(boundLogin.loginResponse.statusCode).toBe(200);
    expect(boundLogin.loginResponse.json()).toEqual({ status: 'totp_required' });
    expect(cookiePairOf(boundLogin.loginResponse, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect(boundLogin.identity).toMatchObject({ status: 'ok', id: adminId, name: '合成管理员' });
    expect(boundLogin.sessionCookiePair).toMatch(/^qingdan_admin_session=[0-9a-f]{64}$/);

    const stored = await db.query<{ password_hash: string; must_change_password: boolean }>(
      'SELECT password_hash, must_change_password FROM admin_password WHERE admin_account_id=$1',
      [adminId],
    );
    expect(stored.rows[0]!.password_hash).not.toContain(FINAL_DEV);
    expect(stored.rows[0]!.must_change_password).toBe(false);
    const audit = await db.query<{ changes: unknown }>(
      `SELECT changes FROM audit_log WHERE action='api_integration.admin_auth.password_change'`,
    );
    expect(JSON.stringify(audit.rows)).not.toContain(FINAL_DEV);
    expect(JSON.stringify(audit.rows)).not.toContain(TEMP_DEV);
  });

  it('重置临时密码撤销旧会话；停用开发者账号后该侧会话与登录失效', async () => {
    const phone = nextPhone();
    const { id, cookie, secret } = await activateDeveloper(phone);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie } })).statusCode).toBe(200);

    const reset = await resetDeveloperPassword(db, { adminAccountId: id, password: TEMP_DEV, ttlMinutes: 30 });
    expect(reset.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie } })).statusCode).toBe(401);
    expect((await postDev(appOn, 'login', { phone, password: FINAL_DEV })).statusCode).toBe(401);
    const resetClient = createMfaTestClient(appOn, ORIGIN);
    const tempLogin = await resetClient.post('/password/login', { phone, password: TEMP_DEV });
    expect(tempLogin.json()).toEqual({
      status: 'password_change_required',
    });
    expect(cookiePairOf(tempLogin, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect((await db.query('SELECT 1 FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL', [id])).rows).toHaveLength(0);

    const changed = await resetClient.post('/password/change', { newPassword: FINAL_DEV });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ status: 'totp_required' });
    expect(cookiePairOf(changed, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect((await db.query('SELECT 1 FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL', [id])).rows).toHaveLength(0);
    const nextTimestamp = await nextTotpTimestamp(db, id);
    const verify = await resetClient.post('/mfa/verify', {
      code: totpCode(secret, nextTimestamp),
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({ status: 'ok', id, name: '合成管理员' });
    const freshCookie = cookiePairOf(verify, ADMIN_SESSION_COOKIE_NAME);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: freshCookie } })).statusCode).toBe(200);

    const actor = {
      accountId: maintainerId,
      sessionId: maintainerSessionId,
      requestId: 'dev-disable-test',
    };
    await setAdminAccountStatus(db, actor, id, 'disabled', 1);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: freshCookie } })).statusCode).toBe(401);
    expect((await postDev(appOn, 'login', { phone, password: FINAL_DEV })).statusCode).toBe(401);
    expect((await postDev(appOn, 'change', { newPassword: TEMP_DEV })).statusCode).toBe(401);
  });

  it('保留原短信登录流程：仅非生产未配置 MFA 时独立 OTP 仍可登录，且不依赖 admin_password', async () => {
    const phone = nextPhone();
    const adminId = await insertAdmin(phone);
    const code = '246810';
    const legacyConfig = testConfig({
      nodeEnv: 'test',
      publicBaseUrl: ORIGIN,
      employeePasswordLoginEnabled: true,
      developerPasswordLoginEnabled: true,
    });
    const legacyApp = buildApp({
      database: db,
      config: legacyConfig,
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await legacyApp.ready();
    await db.query(
      `INSERT INTO admin_login_code (id, phone, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '5 minutes')`,
      [randomUUID(), phone, hashLoginCode(`admin:${phone}`, code, legacyConfig.loginCodePepper)],
    );
    let res;
    try {
      res = await legacyApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone, code },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: adminId, name: '合成管理员' });
      expect(cookieOf(res, 'qingdan_admin_session')).toMatch(/^qingdan_admin_session=/);
    } finally {
      await legacyApp.close();
    }
    expect((await db.query('SELECT 1 FROM admin_password WHERE admin_account_id=$1', [adminId])).rows).toHaveLength(0);
    // 同环境下显式配置 MFA 的应用不允许走遗留短信入口。
    expect(
      (await appOn.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/code',
        headers: { origin: ORIGIN },
        payload: { phone },
      })).statusCode,
    ).toBe(403);
  });

  it('限流按开发者侧独立计数：5 次失败后 429，且不影响员工侧同号尝试', async () => {
    const phone = nextPhone();
    const admin = await setupAdminPassword(phone);
    await grantDualIdentity(db, { phone, adminAccountId: admin.id });
    for (let i = 0; i < 5; i += 1) {
      const res = await postDev(appOn, 'login', { phone, password: 'wrong-password' });
      expect(res.statusCode).toBe(401);
    }
    const blocked = await postDev(appOn, 'login', { phone, password: TEMP_DEV });
    expect(blocked.statusCode).toBe(429);

    // 员工侧同手机号失败记录在独立表，不消耗开发者限额；开发者限额也不影响员工侧。
    await insertEmployee(phone);
    for (let i = 0; i < 5; i += 1) {
      const res = await postEmp(appOn, 'login', { phone, password: 'wrong-password' });
      expect(res.statusCode).toBe(401);
    }
    expect((await postDev(appOn, 'login', { phone, password: TEMP_DEV })).statusCode).toBe(429);
  });
});

describe('同号双身份：两域密码、Cookie、会话、重置、停用与权限隔离', () => {
  it('同号可同时在 /login 与 /developer/login 登录，交叉凭据与交叉 Cookie 均拒绝，单侧撤销互不影响', async () => {
    const phone = nextPhone();
    const employeeId = await insertEmployee(phone);
    await grantDualIdentity(db, { phone, employeeId });
    const adminId = await insertAdmin(phone);
    await resetEmployeePassword(db, { tenantId, employeeId, password: TEMP_EMP, ttlMinutes: 30 });
    await resetDeveloperPassword(db, { adminAccountId: adminId, password: TEMP_DEV, ttlMinutes: 30 });

    // 交叉密码拒绝。
    expect((await postEmp(appOn, 'login', { phone, password: TEMP_DEV })).statusCode).toBe(401);
    expect((await postDev(appOn, 'login', { phone, password: TEMP_EMP })).statusCode).toBe(401);

    const empLogin = await postEmp(appOn, 'login', { phone, password: TEMP_EMP });
    expect(empLogin.json()).toEqual({ status: 'password_change_required' });
    const devFlow = await completeDeveloperPasswordEnrollment({
      app: appOn,
      origin: ORIGIN,
      phone,
      tempPassword: TEMP_DEV,
      finalPassword: FINAL_DEV,
    });
    expect(devFlow.loginResponse.statusCode, devFlow.loginResponse.body).toBe(200);
    expect(devFlow.loginResponse.json()).toEqual({ status: 'password_change_required' });
    expect(cookiePairOf(devFlow.loginResponse, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect(devFlow.changeResponse.json()).toEqual({ status: 'enrollment_required' });
    expect(cookiePairOf(devFlow.changeResponse, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect(devFlow.ackResponse.statusCode, devFlow.ackResponse.body).toBe(200);
    const devCookie = devFlow.sessionCookiePair;
    const devSecret = devFlow.secret;

    const empChanged = await postEmp(appOn, 'change', {
      phone,
      currentPassword: TEMP_EMP,
      newPassword: FINAL_EMP,
    });
    expect(empChanged.statusCode).toBe(200);
    const empCookie = cookieOf(empChanged, 'qingdan_session');

    expect(empCookie).toMatch(/^qingdan_session=/);
    expect(devCookie).toMatch(/^qingdan_admin_session=/);
    expect(empCookie).not.toBe(devCookie);

    // 同时携带两个 Cookie 时各自只认本域 Cookie。
    const both = `${empCookie}; ${devCookie}`;
    const empMe = await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: both } });
    expect(empMe.statusCode).toBe(200);
    const devMe = await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: both } });
    expect(devMe.statusCode).toBe(200);
    expect(empMe.json()).toMatchObject({ employeeId });
    expect(devMe.json()).toMatchObject({ id: adminId });
    // 双身份开通不会自动授予额外开发者权限，也不从员工身份派生；默认仍只有只读。
    expect(devMe.json().scopes).toEqual(['api_integration.read']);

    // 短信码也按域隔离：开发者验证码不能登录员工侧。
    const adminCode = '135790';
    await db.query(
      `INSERT INTO admin_login_code (id, phone, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '5 minutes')`,
      [randomUUID(), phone, hashLoginCode(`admin:${phone}`, adminCode, emailConfig().loginCodePepper)],
    );
    const empWithAdminSms = await appOn.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: ORIGIN },
      payload: { phone, code: adminCode },
    });
    expect(empWithAdminSms.statusCode).toBe(401);

    // 交叉 Cookie 拒绝。
    expect((await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: devCookie } })).statusCode).toBe(401);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: empCookie } })).statusCode).toBe(401);

    // 交叉密码继续拒绝；同域新密码可用。
    expect((await postEmp(appOn, 'login', { phone, password: FINAL_DEV })).statusCode).toBe(401);
    expect((await postDev(appOn, 'login', { phone, password: FINAL_EMP })).statusCode).toBe(401);
    expect((await postEmp(appOn, 'login', { phone, password: FINAL_EMP })).statusCode).toBe(200);
    const devPasswordStep = await postDev(appOn, 'login', { phone, password: FINAL_DEV });
    expect(devPasswordStep.statusCode).toBe(200);
    expect(devPasswordStep.json()).toEqual({ status: 'totp_required' });
    expect(cookieOf(devPasswordStep, ADMIN_SESSION_COOKIE_NAME)).toBe('');

    // 单侧改密：撤销本域旧会话，不影响另一域会话与密码。
    const empChangedAgain = await postEmp(appOn, 'change', {
      phone,
      currentPassword: FINAL_EMP,
      newPassword: '合成员工新密码99',
    });
    expect(empChangedAgain.statusCode).toBe(200);
    expect((await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: empCookie } })).statusCode).toBe(401);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: devCookie } })).statusCode).toBe(200);
    const devLoginWhileEmployeeChanged = await postDev(appOn, 'login', { phone, password: FINAL_DEV });
    expect(devLoginWhileEmployeeChanged.statusCode).toBe(200);
    expect(devLoginWhileEmployeeChanged.json()).toEqual({ status: 'totp_required' });
    const newEmpCookie = cookieOf(empChangedAgain, 'qingdan_session');

    // 开发者退出只撤销开发者会话。
    const logout = await appOn.inject({
      method: 'POST',
      url: '/api/v1/developer/auth/logout',
      headers: { origin: ORIGIN, cookie: devCookie },
      payload: {},
    });
    expect(logout.statusCode).toBe(200);
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: devCookie } })).statusCode).toBe(401);
    expect((await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: newEmpCookie } })).statusCode).toBe(200);

    // 重置开发者临时密码只撤销开发者会话，不影响员工会话/密码。
    await resetDeveloperPassword(db, { adminAccountId: adminId, password: TEMP_DEV, ttlMinutes: 30 });
    expect((await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: newEmpCookie } })).statusCode).toBe(200);
    expect((await postEmp(appOn, 'login', { phone, password: '合成员工新密码99' })).statusCode).toBe(200);

    // 停用开发者账号只影响开发者侧；员工侧登录与会话继续有效。
    const devResetFlow = await completeDeveloperBoundLogin({
      app: appOn,
      origin: ORIGIN,
      db,
      accountId: adminId,
      phone,
      password: TEMP_DEV,
      finalPassword: FINAL_DEV,
      secret: devSecret,
    });
    expect(devResetFlow.loginResponse.json()).toEqual({ status: 'password_change_required' });
    expect(devResetFlow.changeResponse?.json()).toEqual({ status: 'totp_required' });
    const devCookie2 = devResetFlow.sessionCookiePair;
    await setAdminAccountStatus(
      db,
      { accountId: maintainerId, sessionId: maintainerSessionId, requestId: 'dev-disable-isolation' },
      adminId,
      'disabled',
      1,
    );
    expect((await appOn.inject({ url: '/api/v1/developer/auth/me', headers: { cookie: devCookie2 } })).statusCode).toBe(401);
    expect((await postDev(appOn, 'login', { phone, password: FINAL_DEV })).statusCode).toBe(401);
    expect((await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: newEmpCookie } })).statusCode).toBe(200);
    const empAfterDevDisable = await postEmp(appOn, 'login', { phone, password: '合成员工新密码99' });
    expect(empAfterDevDisable.statusCode).toBe(200);
    const empCookie3 = cookieOf(empAfterDevDisable, 'qingdan_session');

    // 停用员工只影响员工侧（撤销员工会话与登录），不影响开发者侧。
    await db.query("UPDATE employee SET status='停用' WHERE id=$1", [employeeId]);
    await db.query('UPDATE session SET revoked_at=now() WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL', [
      tenantId,
      employeeId,
    ]);
    const devReenabled = await db.query<{ id: string }>(
      "UPDATE admin_account SET status='active' WHERE id=$1 RETURNING id",
      [adminId],
    );
    expect(devReenabled.rows).toHaveLength(1);
    expect((await appOn.inject({ url: '/api/v1/auth/me', headers: { cookie: empCookie3 } })).statusCode).toBe(401);
    expect((await postEmp(appOn, 'login', { phone, password: '合成员工新密码99' })).statusCode).toBe(401);
    const devLoginAgain = await postDev(appOn, 'login', { phone, password: FINAL_DEV });
    expect(devLoginAgain.statusCode).toBe(200);
    expect(devLoginAgain.json()).toEqual({ status: 'totp_required' });
  });
});

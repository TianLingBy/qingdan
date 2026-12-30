import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Secret, TOTP } from 'otpauth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashPassword } from '../../platform/auth/password.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
} from './auth.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import {
  DeveloperMfaKeyRing,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
} from './mfa-factors.js';
import {
  MFA_BROWSER_COOKIE_NAME,
  MFA_CHALLENGE_COOKIE_NAME,
} from './mfa-challenge.js';
import { DEVICE_MARKER_COOKIE_NAME } from './mfa-session.js';

const ORIGIN = 'https://admin.example';
const TEMP_PASSWORD = '合成开发者初始密码9';
const FINAL_PASSWORD = '合成开发者正式密码9';
const RING = new DeveloperMfaKeyRing({
  activeVersion: 1,
  keys: [{ version: 1, key: randomBytes(32) }],
});

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;

function nextPhone(): string {
  phoneSeq += 1;
  return '138' + String(40000000 + phoneSeq).padStart(8, '0');
}

function mfaConfig(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  return testConfig({
    nodeEnv: 'test',
    publicBaseUrl: ORIGIN,
    developerPasswordLoginEnabled: true,
    developerMfaKeyRing: RING,
    developerMfaKeyFile: 'synthetic-key-file',
    developerMfaKeyStatus: 'ready',
    ...overrides,
  });
}

function setCookiesOf(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers['set-cookie'];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw.split(/,\s*(?=qingdan_[A-Za-z0-9_]+=)/);
}

function updateCookies(jar: Map<string, string>, response: { headers: Record<string, unknown> }): string[] {
  const cookies = setCookiesOf(response);
  for (const item of cookies) {
    const pair = item.split(';')[0] ?? '';
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (/Max-Age=0\b/i.test(item) || value === '') jar.delete(name);
    else jar.set(name, value);
  }
  return cookies;
}

function jarHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function cookieAttribute(cookies: readonly string[], name: string): string | undefined {
  return cookies.find((item) => item.startsWith(`${name}=`));
}

function totpCode(secret: string, timestamp = Date.now()): string {
  return new TOTP({
    secret: Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
  }).generate({ timestamp });
}

function wrongCode(code: string): string {
  return code === '000000' ? '111111' : '000000';
}

function post(
  path: string,
  payload: unknown,
  cookie = '',
  target: FastifyInstance = app,
) {
  return target.inject({
    method: 'POST',
    url: `/api/v1/developer/auth${path}`,
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
    },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

function get(path: string, cookie = '', target: FastifyInstance = app) {
  return target.inject({
    method: 'GET',
    url: `/api/v1/developer/auth${path}`,
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
    },
  });
}

async function insertAdmin(phone: string, status: 'active' | 'disabled' = 'active'): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成管理员', $2, $3)`,
    [id, phone, status],
  );
  return id;
}

async function seedUnbound(password = TEMP_PASSWORD, ttlMinutes = 30) {
  const phone = nextPhone();
  const id = await insertAdmin(phone);
  await resetDeveloperPassword(test.database, {
    adminAccountId: id,
    password,
    ttlMinutes,
  });
  return { id, phone };
}

async function seedBoundActive(options: { password?: string } = {}) {
  const phone = nextPhone();
  const id = await insertAdmin(phone);
  const secret = generateTotpSecret();
  const ciphertext = RING.encryptSecret(secret, { accountId: id, version: 1 });
  await test.database.query(
    `INSERT INTO admin_mfa_state
       (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
        totp_binding_version, totp_enabled_at)
     VALUES ($1, 1, $2, 1, 1, now())`,
    [id, ciphertext],
  );
  const recoveryCodes = generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map((code) => hashRecoveryCode(code)));
  const batchId = randomUUID();
  for (const hash of hashes) {
    await test.database.query(
      `INSERT INTO admin_mfa_recovery_code (id, admin_account_id, batch_id, code_hash)
       VALUES ($1, $2, $3, $4)`,
      [randomUUID(), id, batchId, hash],
    );
  }
  const password = options.password ?? FINAL_PASSWORD;
  const passwordHash = await hashPassword(password);
  await test.database.query(
    `INSERT INTO admin_password (admin_account_id, password_hash, must_change_password)
     VALUES ($1, $2, false)`,
    [id, passwordHash],
  );
  return { id, phone, secret, ciphertext, recoveryCodes, password, batchId };
}

async function passwordLogin(jar: Map<string, string>, phone: string, password: string) {
  const response = await post('/password/login', { phone, password }, jarHeader(jar));
  const cookies = updateCookies(jar, response);
  return { response, cookies };
}

async function passwordChange(jar: Map<string, string>, newPassword: string) {
  const response = await post('/password/change', { newPassword }, jarHeader(jar));
  const cookies = updateCookies(jar, response);
  return { response, cookies };
}

async function enrollUnboundToAck(options: { phone?: string } = {}) {
  const seeded = options.phone ? { phone: options.phone, id: await insertAdmin(options.phone) } : await seedUnbound();
  if (options.phone) {
    await resetDeveloperPassword(test.database, {
      adminAccountId: seeded.id,
      password: TEMP_PASSWORD,
      ttlMinutes: 30,
    });
  }
  const jar = new Map<string, string>();
  const login = await passwordLogin(jar, seeded.phone, TEMP_PASSWORD);
  expect(login.response.statusCode).toBe(200);
  expect(login.response.json()).toEqual({ status: 'password_change_required' });
  const changed = await passwordChange(jar, FINAL_PASSWORD);
  expect(changed.response.statusCode).toBe(200);
  expect(changed.response.json()).toEqual({ status: 'enrollment_required' });
  const setup = await post('/mfa/setup', {}, jarHeader(jar));
  expect(setup.statusCode).toBe(200);
  const setupBody = setup.json() as { secret: string; otpauthUri: string };
  const code = totpCode(setupBody.secret);
  const verify = await post('/mfa/verify', { code }, jarHeader(jar));
  expect(verify.statusCode).toBe(200);
  const verifyBody = verify.json() as { status: string; recoveryCodes: string[] };
  const verifyCookies = updateCookies(jar, verify);
  return {
    ...seeded,
    secret: setupBody.secret,
    otpauthUri: setupBody.otpauthUri,
    step: code,
    recoveryCodes: verifyBody.recoveryCodes,
    verify,
    verifyCookies,
    jar,
  };
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = buildApp({
    database: test.database,
    config: mfaConfig(),
    logger: false,
    smsSender: { async sendLoginCode() {} },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await test?.database.close();
});

describe('#659 运维 MFA 真实 HTTP 流程', () => {
  it('首次绑定完整流程：密码/首改不自签会话，setup 可续办，verify 才出恢复码与 ack，ack 才签独立会话', async () => {
    const { id, phone } = await seedUnbound();
    const jar = new Map<string, string>();

    const login = await passwordLogin(jar, phone, TEMP_PASSWORD);
    expect(login.response.statusCode).toBe(200);
    expect(login.response.json()).toEqual({ status: 'password_change_required' });
    expect(login.response.headers['cache-control']).toBe('no-store');
    expect(login.response.headers['vary']).toBe('Cookie');
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    expect(jar.get(MFA_CHALLENGE_COOKIE_NAME)).toMatch(/^[0-9a-f]{64}$/);
    expect(jar.get(MFA_BROWSER_COOKIE_NAME)).toMatch(/^[0-9a-f]{64}$/);

    const changed = await passwordChange(jar, FINAL_PASSWORD);
    expect(changed.response.statusCode).toBe(200);
    expect(changed.response.json()).toEqual({ status: 'enrollment_required' });
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);

    const setup = await post('/mfa/setup', {}, jarHeader(jar));
    expect(setup.statusCode).toBe(200);
    const setupBody = setup.json() as { secret: string; otpauthUri: string };
    expect(Object.keys(setupBody).sort()).toEqual(['otpauthUri', 'secret']);
    expect(setupBody.secret).toMatch(/^[A-Z2-7]{16,128}$/);
    expect(setupBody.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    expect(setupBody.otpauthUri).toContain(encodeURIComponent(setupBody.secret));
    expect(setup.headers['cache-control']).toBe('no-store');
    const pendingBefore = await test.database.query<{ pending_secret_ciphertext: string }>(
      'SELECT pending_secret_ciphertext FROM admin_mfa_enrollment WHERE admin_account_id=$1',
      [id],
    );
    expect(pendingBefore.rows[0]?.pending_secret_ciphertext).toMatch(/^qdmfa1\./);
    expect(pendingBefore.rows[0]?.pending_secret_ciphertext).not.toContain(setupBody.secret);

    const setupAgain = await post('/mfa/setup', {}, jarHeader(jar));
    expect(setupAgain.statusCode).toBe(200);
    expect(setupAgain.json()).toEqual(setupBody);
    const pendingAfter = await test.database.query<{ pending_secret_ciphertext: string }>(
      'SELECT pending_secret_ciphertext FROM admin_mfa_enrollment WHERE admin_account_id=$1',
      [id],
    );
    expect(pendingAfter.rows[0]?.pending_secret_ciphertext).toBe(
      pendingBefore.rows[0]?.pending_secret_ciphertext,
    );
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);

    const code = totpCode(setupBody.secret);
    const bad = wrongCode(code);
    const badVerify = await post('/mfa/verify', { code: bad }, jarHeader(jar));
    expect(badVerify.statusCode).toBe(401);
    expect(badVerify.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    const stateAfterFailure = await test.database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [id],
    );
    expect(stateAfterFailure.rows[0]?.failed_attempts).toBe(1);
    const failedAudit = await test.database.query<{ changes: unknown; result: string }>(
      `SELECT result, changes FROM audit_log
        WHERE action='api_integration.admin_auth.mfa_verify' AND result='fail'`,
    );
    expect(failedAudit.rows.length).toBeGreaterThan(0);
    const failedAuditText = JSON.stringify(failedAudit.rows);
    expect(failedAuditText).not.toContain(code);
    expect(failedAuditText).not.toContain(bad);
    expect(failedAuditText).not.toContain(setupBody.secret);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);

    const oldChallenge = jar.get(MFA_CHALLENGE_COOKIE_NAME);
    const verify = await post('/mfa/verify', { code }, jarHeader(jar));
    expect(verify.statusCode).toBe(200);
    const verifyBody = verify.json() as { status: string; recoveryCodes: string[] };
    expect(Object.keys(verifyBody).sort()).toEqual(['recoveryCodes', 'status']);
    expect(verifyBody.status).toBe('enrollment_ack_required');
    expect(verifyBody.recoveryCodes).toHaveLength(10);
    expect(new Set(verifyBody.recoveryCodes).size).toBe(10);
    const verifyCookies = updateCookies(jar, verify);
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    for (const cookie of verifyCookies) {
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Strict');
    }
    expect(jar.get(MFA_CHALLENGE_COOKIE_NAME)).not.toBe(oldChallenge);
    const ackChallengeRow = await test.database.query<{ purpose: string; origin: string }>(
      'SELECT purpose, origin FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(jar.get(MFA_CHALLENGE_COOKIE_NAME)!).digest('hex')],
    );
    expect(ackChallengeRow.rows[0]).toEqual({ purpose: 'enrollment_ack', origin: 'standard' });
    const stateAfterVerify = await test.database.query<{
      failed_attempts: number;
      totp_binding_version: number;
      totp_suspended_at: Date | string | null;
    }>(
      `SELECT failed_attempts, totp_binding_version, totp_suspended_at
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [id],
    );
    expect(stateAfterVerify.rows[0]?.failed_attempts).toBe(0);
    expect(stateAfterVerify.rows[0]?.totp_binding_version).toBe(1);
    expect(stateAfterVerify.rows[0]?.totp_suspended_at).toBeNull();
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query<{ consumed_at: Date | string | null }>(
        'SELECT consumed_at FROM admin_mfa_initialization WHERE admin_account_id=$1',
        [id],
      )).rows[0]?.consumed_at !== null,
    ).toBe(true);
    const liveCodes = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [id],
    );
    expect(liveCodes.rows[0]?.n).toBe(10);
    const verifySuccessAudit = await test.database.query<{ changes: unknown }>(
      `SELECT changes FROM audit_log WHERE action='api_integration.admin_auth.mfa_verify' AND result='success'`,
    );
    expect(verifySuccessAudit.rows.length).toBeGreaterThan(0);
    const verifyAuditText = JSON.stringify(verifySuccessAudit.rows);
    expect(verifyAuditText).not.toContain(code);
    expect(verifyAuditText).not.toContain(setupBody.secret);
    for (const recoveryCode of verifyBody.recoveryCodes) {
      expect(verifyAuditText).not.toContain(recoveryCode);
    }
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(0);

    const ackJarHeader = jarHeader(jar);
    const ack = await post('/mfa/ack', { confirmed: true }, ackJarHeader);
    expect(ack.statusCode).toBe(200);
    const ackBody = ack.json() as { status: string; id: string; name: string; scopes: string[] };
    expect(ackBody).toEqual({
      status: 'ok',
      id,
      name: '合成管理员',
      scopes: ['api_integration.read'],
    });
    expect(Object.keys(ackBody).sort()).toEqual(['id', 'name', 'scopes', 'status']);
    const ackCookies = updateCookies(jar, ack);
    const sessionCookie = cookieAttribute(ackCookies, ADMIN_SESSION_COOKIE_NAME);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('SameSite=Strict');
    expect(sessionCookie).not.toContain('Domain=');
    const deviceCookie = cookieAttribute(ackCookies, DEVICE_MARKER_COOKIE_NAME);
    expect(deviceCookie).toBeDefined();
    expect(deviceCookie).toContain('Secure');
    expect(deviceCookie).toContain('HttpOnly');
    expect(deviceCookie).toContain('SameSite=Strict');
    expect(cookieAttribute(ackCookies, MFA_CHALLENGE_COOKIE_NAME)).toContain('Max-Age=0');
    expect(cookieAttribute(ackCookies, MFA_BROWSER_COOKIE_NAME)).toContain('Max-Age=0');
    expect(jar.has(MFA_CHALLENGE_COOKIE_NAME)).toBe(false);
    expect(jar.has(MFA_BROWSER_COOKIE_NAME)).toBe(false);
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(true);
    expect(ack.headers['cache-control']).toBe('no-store');

    const sessionRow = await test.database.query<{
      mfa_verified_at: Date | string | null;
      mfa_credential_version: number | null;
      expires_at: Date | string;
      last_activity_at: Date | string | null;
    }>(
      `SELECT mfa_verified_at, mfa_credential_version, expires_at, last_activity_at
         FROM admin_session WHERE account_id=$1`,
      [id],
    );
    expect(sessionRow.rows).toHaveLength(1);
    expect(sessionRow.rows[0]?.mfa_verified_at).not.toBeNull();
    expect(sessionRow.rows[0]?.mfa_credential_version).toBe(2);
    expect(sessionRow.rows[0]?.last_activity_at).not.toBeNull();
    const sessionHours =
      (new Date(String(sessionRow.rows[0]?.expires_at)).getTime() - Date.now()) / (60 * 60 * 1000);
    expect(sessionHours).toBeGreaterThan(7.9);
    expect(sessionHours).toBeLessThan(8.1);
    const deviceRows = await test.database.query<{ device_hash: string }>(
      'SELECT device_hash FROM admin_mfa_device WHERE admin_account_id=$1',
      [id],
    );
    expect(deviceRows.rows).toHaveLength(1);
    expect(deviceRows.rows[0]?.device_hash).toBe(
      createHash('sha256').update(jar.get(DEVICE_MARKER_COOKIE_NAME)!).digest('hex'),
    );
    expect(
      (await test.database.query(
        `SELECT 1 FROM admin_mfa_security_event WHERE admin_account_id=$1 AND category='new_device_login'`,
        [id],
      )).rows,
    ).toHaveLength(1);

    const me = await get('/me', jarHeader(jar));
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id, name: '合成管理员' });
    const secondAck = await post('/mfa/ack', { confirmed: true }, ackJarHeader);
    expect(secondAck.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [id])).rows,
    ).toHaveLength(1);

    const events = await get('/security-events', jarHeader(jar));
    expect(events.statusCode).toBe(200);
    const eventBody = events.json() as { items: { category: string; occurredAt: string }[] };
    expect(eventBody.items.length).toBeGreaterThanOrEqual(1);
    expect(eventBody.items.length).toBeLessThanOrEqual(20);
    expect(eventBody.items.some((item) => item.category === 'new_device_login')).toBe(true);
    for (const item of eventBody.items) {
      expect(Object.keys(item).sort()).toEqual(['category', 'occurredAt']);
      expect(Number.isNaN(Date.parse(item.occurredAt))).toBe(false);
    }
    expect(events.headers['cache-control']).toBe('no-store');
    const eventsText = JSON.stringify(eventBody);
    expect(eventsText).not.toContain(setupBody.secret);
    for (const recoveryCode of verifyBody.recoveryCodes) {
      expect(eventsText).not.toContain(recoveryCode);
    }
    expect(eventsText).not.toContain(phone);
  });

  it('ack 过期仍可用已绑设备重新登录直签会话且不重显恢复码；取消会清理挑战与待绑定', async () => {
    const enrolled = await enrollUnboundToAck();
    expect(enrolled.verify.json()).toMatchObject({ status: 'enrollment_ack_required' });
    const ackHeader = jarHeader(enrolled.jar);
    const ackToken = enrolled.jar.get(MFA_CHALLENGE_COOKIE_NAME)!;
    await test.database.query(
      `UPDATE admin_mfa_challenge
          SET issued_at = now() - interval '10 minutes',
              expires_at = now() - interval '5 minutes'
        WHERE token_hash=$1`,
      [createHash('sha256').update(ackToken).digest('hex')],
    );
    const expiredAck = await post('/mfa/ack', { confirmed: true }, ackHeader);
    expect(expiredAck.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [enrolled.id])).rows,
    ).toHaveLength(0);
    expect(cookieAttribute(setCookiesOf(expiredAck), MFA_CHALLENGE_COOKIE_NAME)).toContain('Max-Age=0');
    const ackRow = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(ackToken).digest('hex')],
    );
    expect(ackRow.rows[0]?.revoked_at).not.toBeNull();
    const recoveryBefore = await test.database.query<{ batch_id: string; n: number }>(
      `SELECT batch_id, count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL
        GROUP BY batch_id`,
      [enrolled.id],
    );
    expect(recoveryBefore.rows).toHaveLength(1);
    expect(recoveryBefore.rows[0]?.n).toBe(10);

    const reloginJar = new Map<string, string>();
    const login = await passwordLogin(reloginJar, enrolled.phone, FINAL_PASSWORD);
    expect(login.response.statusCode).toBe(200);
    expect(login.response.json()).toEqual({ status: 'totp_required' });
    const freshCode = totpCode(enrolled.secret, Date.now() + 30_000);
    const verify = await post('/mfa/verify', { code: freshCode }, jarHeader(reloginJar));
    expect(verify.statusCode).toBe(200);
    const verifyBody = verify.json() as Record<string, unknown>;
    expect(verifyBody.status).toBe('ok');
    expect(verifyBody).not.toHaveProperty('recoveryCodes');
    expect(verifyBody).toMatchObject({ id: enrolled.id, name: '合成管理员' });
    updateCookies(reloginJar, verify);
    expect(reloginJar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(true);
    const recoveryAfter = await test.database.query<{ batch_id: string; n: number }>(
      `SELECT batch_id, count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL
        GROUP BY batch_id`,
      [enrolled.id],
    );
    expect(recoveryAfter.rows).toEqual(recoveryBefore.rows);

    const cancelAccount = await seedUnbound();
    const cancelJar = new Map<string, string>();
    await passwordLogin(cancelJar, cancelAccount.phone, TEMP_PASSWORD);
    await passwordChange(cancelJar, FINAL_PASSWORD);
    const setup = await post('/mfa/setup', {}, jarHeader(cancelJar));
    expect(setup.statusCode).toBe(200);
    const preCancelHeader = jarHeader(cancelJar);
    const preCancelToken = cancelJar.get(MFA_CHALLENGE_COOKIE_NAME)!;
    const cancel = await post('/mfa/cancel', {}, preCancelHeader);
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toEqual({ ok: true });
    const cancelCookies = setCookiesOf(cancel);
    expect(cookieAttribute(cancelCookies, MFA_CHALLENGE_COOKIE_NAME)).toContain('Max-Age=0');
    expect(cookieAttribute(cancelCookies, MFA_BROWSER_COOKIE_NAME)).toContain('Max-Age=0');
    expect(
      (await test.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
        [createHash('sha256').update(preCancelToken).digest('hex')],
      )).rows[0]?.revoked_at,
    ).not.toBeNull();
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [cancelAccount.id])).rows,
    ).toHaveLength(0);
    const setupAfterCancel = await post('/mfa/setup', {}, preCancelHeader);
    expect(setupAfterCancel.statusCode).toBe(401);
    const cancelAgain = await post('/mfa/cancel', {});
    expect(cancelAgain.statusCode).toBe(200);
    expect(cancelAgain.json()).toEqual({ ok: true });
  });

  it('已绑定登录、错误计数提交、相邻时间步复用拒绝、重新生成恢复码、安全事件与全部下线不碰员工会话', async () => {
    const bound = await seedBoundActive();
    const tenantId = randomUUID();
    await test.database.query(
      `INSERT INTO tenant (id, name, status) VALUES ($1, '合成企业', '启用')`,
      [tenantId],
    );
    const employeeId = randomUUID();
    await test.database.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status)
       VALUES ($1, $2, '000001', $3, '合成员工', '在职')`,
      [employeeId, tenantId, nextPhone()],
    );
    const employeeSessionId = randomUUID();
    await test.database.query(
      `INSERT INTO session (id, tenant_id, employee_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 day')`,
      [employeeSessionId, tenantId, employeeId, randomBytes(32).toString('hex')],
    );

    const jar = new Map<string, string>();
    const login = await passwordLogin(jar, bound.phone, bound.password);
    expect(login.response.statusCode).toBe(200);
    expect(login.response.json()).toEqual({ status: 'totp_required' });
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    const challengeToken = jar.get(MFA_CHALLENGE_COOKIE_NAME)!;
    const challengeRow = await test.database.query<{ purpose: string }>(
      'SELECT purpose FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(challengeToken).digest('hex')],
    );
    expect(challengeRow.rows[0]?.purpose).toBe('totp_verify');

    const badLogin = await passwordLogin(new Map(), bound.phone, '错误密码合成值9');
    expect(badLogin.response.statusCode).toBe(401);
    const goodCode = totpCode(bound.secret);
    const badVerify = await post('/mfa/verify', { code: wrongCode(goodCode) }, jarHeader(jar));
    expect(badVerify.statusCode).toBe(401);
    const failedState = await test.database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(failedState.rows[0]?.failed_attempts).toBe(1);
    expect(
      (await test.database.query(
        `SELECT 1 FROM audit_log WHERE action='api_integration.admin_auth.mfa_verify' AND result='fail'`,
      )).rows.length,
    ).toBeGreaterThan(0);

    const adjacentCode = totpCode(bound.secret, Date.now() - 30_000);
    const verify = await post('/mfa/verify', { code: adjacentCode }, jarHeader(jar));
    expect(verify.statusCode).toBe(200);
    const verifyBody = verify.json() as { status: string; id: string; name: string; scopes: string[] };
    expect(verifyBody.status).toBe('ok');
    expect(verifyBody).toMatchObject({ id: bound.id, name: '合成管理员' });
    expect(verifyBody).not.toHaveProperty('recoveryCodes');
    updateCookies(jar, verify);
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(true);
    expect(
      (await test.database.query<{ failed_attempts: number }>(
        'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
        [bound.id],
      )).rows[0]?.failed_attempts,
    ).toBe(0);
    const oldBatch = await test.database.query<{ batch_id: string }>(
      `SELECT DISTINCT batch_id FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [bound.id],
    );
    expect(oldBatch.rows).toEqual([{ batch_id: bound.batchId }]);

    const regenerateWrongPassword = await post(
      '/mfa/regenerate',
      { password: '错误密码合成值9', code: totpCode(bound.secret, Date.now() + 30_000) },
      jarHeader(jar),
    );
    expect(regenerateWrongPassword.statusCode).toBe(401);
    expect(
      (await test.database.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM admin_password_login_attempt
          WHERE phone=$1 AND succeeded=false`,
        [bound.phone],
      )).rows[0]?.n,
    ).toBeGreaterThanOrEqual(1);

    const regenerate = await post(
      '/mfa/regenerate',
      { password: bound.password, code: totpCode(bound.secret, Date.now() + 30_000) },
      jarHeader(jar),
    );
    expect(regenerate.statusCode).toBe(200);
    const regenerateBody = regenerate.json() as { recoveryCodes: string[] };
    expect(Object.keys(regenerateBody)).toEqual(['recoveryCodes']);
    expect(regenerateBody.recoveryCodes).toHaveLength(10);
    expect(new Set(regenerateBody.recoveryCodes).size).toBe(10);
    const liveNew = await test.database.query<{ batch_id: string; n: number }>(
      `SELECT batch_id, count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL
        GROUP BY batch_id`,
      [bound.id],
    );
    expect(liveNew.rows).toHaveLength(1);
    expect(liveNew.rows[0]?.n).toBe(10);
    expect(liveNew.rows[0]?.batch_id).not.toBe(bound.batchId);
    const oldBatchRow = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND batch_id=$2 AND revoked_at IS NOT NULL`,
      [bound.id, bound.batchId],
    );
    expect(oldBatchRow.rows[0]?.n).toBe(10);
    const regenAudit = await test.database.query<{ changes: unknown }>(
      `SELECT changes FROM audit_log
        WHERE action='api_integration.admin_auth.mfa_regenerate' AND result='success'`,
    );
    expect(regenAudit.rows.length).toBeGreaterThan(0);
    const regenAuditText = JSON.stringify(regenAudit.rows);
    expect(regenAuditText).not.toContain(bound.password);
    for (const code of regenerateBody.recoveryCodes) {
      expect(regenAuditText).not.toContain(code);
    }

    const reuseStep = await post(
      '/mfa/regenerate',
      { password: bound.password, code: totpCode(bound.secret, Date.now() + 30_000) },
      jarHeader(jar),
    );
    expect(reuseStep.statusCode).toBe(401);
    expect(
      (await test.database.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
          WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
        [bound.id],
      )).rows[0]?.n,
    ).toBe(10);

    const events = await get('/security-events', jarHeader(jar));
    expect(events.statusCode).toBe(200);
    const eventBody = events.json() as { items: { category: string; occurredAt: string }[] };
    const categories = eventBody.items.map((item) => item.category);
    expect(categories).toContain('new_device_login');
    expect(categories).toContain('recovery_codes_regenerated');
    expect(JSON.stringify(eventBody)).not.toContain(bound.secret);

    const logoutAll = await post('/logout-all', {}, jarHeader(jar));
    expect(logoutAll.statusCode).toBe(200);
    expect(logoutAll.json()).toEqual({ ok: true });
    const logoutCookies = setCookiesOf(logoutAll);
    expect(cookieAttribute(logoutCookies, ADMIN_SESSION_COOKIE_NAME)).toContain('Max-Age=0');
    expect(cookieAttribute(logoutCookies, ADMIN_SESSION_COOKIE_NAME)).toContain('SameSite=Strict');
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL', [bound.id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM session WHERE id=$1',
        [employeeSessionId],
      )).rows[0]?.revoked_at,
    ).toBeNull();
    expect(
      (await test.database.query(
        `SELECT 1 FROM admin_mfa_security_event WHERE admin_account_id=$1 AND category='all_sessions_revoked'`,
        [bound.id],
      )).rows,
    ).toHaveLength(1);
    const afterLogoutMe = await get('/me', jarHeader(jar));
    expect(afterLogoutMe.statusCode).toBe(401);
    const afterLogoutEvents = await get('/security-events', jarHeader(jar));
    expect(afterLogoutEvents.statusCode).toBe(401);
  });

  it('恢复码错误计数提交并轮换；旧码只一次；中断可用剩余码重来；重绑换新批后旧批失效', async () => {
    const bound = await seedBoundActive();
    const jar = new Map<string, string>();
    const login = await passwordLogin(jar, bound.phone, bound.password);
    expect(login.response.statusCode).toBe(200);
    expect(login.response.json()).toEqual({ status: 'totp_required' });

    const bogusCode = 'ZZZZ-ZZZZ-ZZZZ-ZZZZ';
    const wrongRecover = await post('/mfa/recover', { recoveryCode: bogusCode }, jarHeader(jar));
    expect(wrongRecover.statusCode).toBe(401);
    const afterWrong = await test.database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(afterWrong.rows[0]?.failed_attempts).toBe(1);
    const failAudit = await test.database.query<{ changes: unknown }>(
      `SELECT changes FROM audit_log WHERE action='api_integration.admin_auth.mfa_recover' AND result='fail'`,
    );
    expect(failAudit.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(failAudit.rows)).not.toContain(bogusCode);
    const rotatedRecover = updateCookies(jar, wrongRecover);
    expect(cookieAttribute(rotatedRecover, MFA_CHALLENGE_COOKIE_NAME)).toBeDefined();
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    const rotatedRow = await test.database.query<{ purpose: string; failed_attempts: number }>(
      'SELECT purpose, failed_attempts FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(jar.get(MFA_CHALLENGE_COOKIE_NAME)!).digest('hex')],
    );
    expect(rotatedRow.rows[0]?.purpose).toBe('recovery');
    expect(rotatedRow.rows[0]?.failed_attempts).toBe(1);

    const recover0 = await post('/mfa/recover', { recoveryCode: bound.recoveryCodes[0]! }, jarHeader(jar));
    expect(recover0.statusCode).toBe(200);
    expect(recover0.json()).toEqual({ status: 'enrollment_required' });
    updateCookies(jar, recover0);
    const suspended = await test.database.query<{
      totp_suspended_at: Date | string | null;
      failed_attempts: number;
    }>(
      'SELECT totp_suspended_at, failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(suspended.rows[0]?.totp_suspended_at).not.toBeNull();
    expect(suspended.rows[0]?.failed_attempts).toBe(0);
    const code0Row = await test.database.query<{ consumed_at: Date | string | null }>(
      `SELECT consumed_at FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NOT NULL`,
      [bound.id],
    );
    expect(code0Row.rows).toHaveLength(1);
    expect(
      (await test.database.query(
        `SELECT 1 FROM admin_mfa_security_event WHERE admin_account_id=$1 AND category='recovery_code_used'`,
        [bound.id],
      )).rows,
    ).toHaveLength(1);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [bound.id])).rows,
    ).toHaveLength(0);

    // 恢复中断：不重新登录，直接用剩余码再开一次恢复。
    const recover1 = await post('/mfa/recover', { recoveryCode: bound.recoveryCodes[1]! }, jarHeader(jar));
    expect(recover1.statusCode).toBe(200);
    expect(recover1.json()).toEqual({ status: 'enrollment_required' });
    updateCookies(jar, recover1);
    const liveAfterTwo = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [bound.id],
    );
    expect(liveAfterTwo.rows[0]?.n).toBe(8);

    // 暂停状态下密码登录只发 recovery 挑战，不直接发新绑定或会话。
    const suspendedJar = new Map<string, string>();
    const suspendedLogin = await passwordLogin(suspendedJar, bound.phone, bound.password);
    expect(suspendedLogin.response.statusCode).toBe(200);
    expect(suspendedLogin.response.json()).toEqual({ status: 'totp_required' });
    expect(suspendedJar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    const suspendedChallenge = await test.database.query<{ purpose: string }>(
      'SELECT purpose FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(suspendedJar.get(MFA_CHALLENGE_COOKIE_NAME)!).digest('hex')],
    );
    expect(suspendedChallenge.rows[0]?.purpose).toBe('recovery');
    const recover2 = await post('/mfa/recover', { recoveryCode: bound.recoveryCodes[2]! }, jarHeader(suspendedJar));
    expect(recover2.statusCode).toBe(200);
    expect(recover2.json()).toEqual({ status: 'enrollment_required' });
    updateCookies(suspendedJar, recover2);

    const reuseCode0 = await post('/mfa/recover', { recoveryCode: bound.recoveryCodes[0]! }, jarHeader(suspendedJar));
    expect(reuseCode0.statusCode).toBe(401);
    const reuseCookies = updateCookies(suspendedJar, reuseCode0);
    expect(cookieAttribute(reuseCookies, MFA_CHALLENGE_COOKIE_NAME)).toBeDefined();
    const recover3 = await post('/mfa/recover', { recoveryCode: bound.recoveryCodes[3]! }, jarHeader(suspendedJar));
    expect(recover3.statusCode).toBe(200);
    updateCookies(suspendedJar, recover3);
    const liveAfterFour = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [bound.id],
    );
    expect(liveAfterFour.rows[0]?.n).toBe(6);

    const setup = await post('/mfa/setup', {}, jarHeader(suspendedJar));
    expect(setup.statusCode).toBe(200);
    const setupBody = setup.json() as { secret: string; otpauthUri: string };
    expect(setupBody.secret).not.toBe(bound.secret);
    const newVerifyCode = totpCode(setupBody.secret);
    const wrongRebind = await post('/mfa/verify', { code: wrongCode(newVerifyCode) }, jarHeader(suspendedJar));
    expect(wrongRebind.statusCode).toBe(401);
    const correctRebind = await post('/mfa/verify', { code: newVerifyCode }, jarHeader(suspendedJar));
    expect(correctRebind.statusCode).toBe(200);
    const correctBody = correctRebind.json() as { status: string; recoveryCodes: string[] };
    expect(correctBody.status).toBe('enrollment_ack_required');
    expect(correctBody.recoveryCodes).toHaveLength(10);
    expect(new Set(correctBody.recoveryCodes).size).toBe(10);
    updateCookies(suspendedJar, correctRebind);
    const reboundState = await test.database.query<{
      totp_binding_version: number;
      totp_suspended_at: Date | string | null;
      totp_secret_ciphertext: string;
      failed_attempts: number;
    }>(
      `SELECT totp_binding_version, totp_suspended_at, totp_secret_ciphertext, failed_attempts
         FROM admin_mfa_state WHERE admin_account_id=$1`,
      [bound.id],
    );
    expect(reboundState.rows[0]?.totp_binding_version).toBe(2);
    expect(reboundState.rows[0]?.totp_suspended_at).toBeNull();
    expect(reboundState.rows[0]?.totp_secret_ciphertext).not.toBe(bound.ciphertext);
    expect(reboundState.rows[0]?.failed_attempts).toBe(0);
    const oldBatchRevoked = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND batch_id=$2
          AND (revoked_at IS NOT NULL OR consumed_at IS NOT NULL)`,
      [bound.id, bound.batchId],
    );
    expect(oldBatchRevoked.rows[0]?.n).toBe(10);
    const newLiveBatch = await test.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_mfa_recovery_code
        WHERE admin_account_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [bound.id],
    );
    expect(newLiveBatch.rows[0]?.n).toBe(10);
    const ack = await post('/mfa/ack', { confirmed: true }, jarHeader(suspendedJar));
    expect(ack.statusCode).toBe(200);
    expect(ack.json()).toMatchObject({ status: 'ok', id: bound.id });
    updateCookies(suspendedJar, ack);
    expect(suspendedJar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(true);
  });

  it('连续5次动态码错误锁定账号，重开挑战不清限流；未验证密钥环/失效挑战/错误身份均不降级', async () => {
    const bound = await seedBoundActive();
    const jar = new Map<string, string>();
    await passwordLogin(jar, bound.phone, bound.password);
    const code = totpCode(bound.secret);
    for (let index = 0; index < 5; index += 1) {
      const failed = await post('/mfa/verify', { code: wrongCode(code) }, jarHeader(jar));
      expect(failed.statusCode).toBe(401);
      updateCookies(jar, failed);
    }
    const locked = await test.database.query<{
      failed_attempts: number;
      locked_until: Date | string | null;
    }>(
      'SELECT failed_attempts, locked_until FROM admin_mfa_state WHERE admin_account_id=$1',
      [bound.id],
    );
    expect(locked.rows[0]?.failed_attempts).toBe(5);
    expect(locked.rows[0]?.locked_until).not.toBeNull();
    expect(
      (await test.database.query(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE action='api_integration.admin_auth.mfa_verify' AND result='fail'`,
      )).rows[0]?.n,
    ).toBeGreaterThanOrEqual(5);
    const reopenedJar = new Map<string, string>();
    const relogin = await passwordLogin(reopenedJar, bound.phone, bound.password);
    expect(relogin.response.statusCode).toBe(200);
    expect(relogin.response.json()).toEqual({ status: 'totp_required' });
    const freshCode = totpCode(bound.secret, Date.now() + 30_000);
    const blocked = await post('/mfa/verify', { code: freshCode }, jarHeader(reopenedJar));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    expect(reopenedJar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [bound.id])).rows,
    ).toHaveLength(0);

    const noKeyAccount = await seedUnbound();
    const noKeyJar = new Map<string, string>();
    await passwordLogin(noKeyJar, noKeyAccount.phone, TEMP_PASSWORD);
    await passwordChange(noKeyJar, FINAL_PASSWORD);
    const noKeyApp = buildApp({
      database: test.database,
      config: mfaConfig({ developerMfaKeyRing: null, developerMfaKeyStatus: 'missing' }),
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await noKeyApp.ready();
    try {
      const setup = await post('/mfa/setup', {}, jarHeader(noKeyJar), noKeyApp);
      expect(setup.statusCode).toBe(500);
      expect(setup.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
      const verify = await post('/mfa/verify', { code: '000000' }, jarHeader(noKeyJar), noKeyApp);
      expect(verify.statusCode).toBe(500);
      expect(verify.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
    } finally {
      await noKeyApp.close();
    }
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [noKeyAccount.id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [noKeyAccount.id])).rows,
    ).toHaveLength(0);

    const disabledAccount = await seedUnbound();
    const disabledJar = new Map<string, string>();
    await passwordLogin(disabledJar, disabledAccount.phone, TEMP_PASSWORD);
    await passwordChange(disabledJar, FINAL_PASSWORD);
    const disabledHeader = jarHeader(disabledJar);
    await test.database.query("UPDATE admin_account SET status='disabled' WHERE id=$1", [
      disabledAccount.id,
    ]);
    const disabledSetup = await post('/mfa/setup', {}, disabledHeader);
    expect(disabledSetup.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_enrollment WHERE admin_account_id=$1', [disabledAccount.id])).rows,
    ).toHaveLength(0);
    const disabledVerify = await post('/mfa/verify', { code: '000000' }, disabledHeader);
    expect(disabledVerify.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [disabledAccount.id])).rows,
    ).toHaveLength(0);
  });

  it('未验证会话不能访问 regenerate/logout-all/security-events；生产遗留短信入口停用', async () => {
    const phone = nextPhone();
    const adminId = await insertAdmin(phone);
    const rawToken = randomBytes(32).toString('hex');
    const sessionId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '8 hours')`,
      [sessionId, adminId, hashSessionToken(rawToken)],
    );
    const unverifiedCookie = `${ADMIN_SESSION_COOKIE_NAME}=${rawToken}`;
    const events = await get('/security-events', unverifiedCookie);
    expect(events.statusCode).toBe(401);
    const regenerate = await post(
      '/mfa/regenerate',
      { password: FINAL_PASSWORD, code: '000000' },
      unverifiedCookie,
    );
    expect(regenerate.statusCode).toBe(401);
    const logoutAll = await post('/logout-all', {}, unverifiedCookie);
    expect(logoutAll.statusCode).toBe(401);
    expect(
      (await test.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM admin_session WHERE id=$1',
        [sessionId],
      )).rows[0]?.revoked_at,
    ).toBeNull();
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_recovery_code WHERE admin_account_id=$1', [adminId])).rows,
    ).toHaveLength(0);

    const prodApp = buildApp({
      database: test.database,
      config: mfaConfig({
        nodeEnv: 'production',
        publicBaseUrl: ORIGIN,
        developerBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
      }),
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await prodApp.ready();
    try {
      const send = await prodApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/code',
        headers: { origin: ORIGIN },
        payload: { phone },
      });
      expect(send.statusCode).toBe(403);
      expect(send.json()).toMatchObject({ code: 'FORBIDDEN' });
      const smsLogin = await prodApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone, code: '000000' },
      });
      expect(smsLogin.statusCode).toBe(403);
      expect(smsLogin.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect(setCookiesOf(smsLogin)).toHaveLength(0);
      expect(
        (await test.database.query('SELECT 1 FROM admin_login_code WHERE phone=$1', [phone])).rows,
      ).toHaveLength(0);
    } finally {
      await prodApp.close();
    }
  });

  it('verify 与 ack 的脱敏审计写入失败时整笔回滚：不绑新因子、不消费 ack、不建会话或设备记录', async () => {
    const seeded = await seedUnbound();
    const jar = new Map<string, string>();
    await passwordLogin(jar, seeded.phone, TEMP_PASSWORD);
    await passwordChange(jar, FINAL_PASSWORD);
    const setup = await post('/mfa/setup', {}, jarHeader(jar));
    const setupBody = setup.json() as { secret: string };
    const code = totpCode(setupBody.secret);
    const pendingBefore = await test.database.query<{ pending_secret_ciphertext: string }>(
      'SELECT pending_secret_ciphertext FROM admin_mfa_enrollment WHERE admin_account_id=$1',
      [seeded.id],
    );
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_mfa_http_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action IN ('api_integration.admin_auth.mfa_verify', 'api_integration.admin_auth.mfa_ack') THEN
          RAISE EXCEPTION 'AUDIT_FAIL';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_mfa_http_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_mfa_http_audit();
    `);
    try {
      const failedVerify = await post('/mfa/verify', { code }, jarHeader(jar));
      expect(failedVerify.statusCode).toBe(500);
      expect(failedVerify.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_mfa_http_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_mfa_http_audit();
      `);
    }
    const stateAfterRollback = await test.database.query<{
      totp_enabled_at: Date | string | null;
      failed_attempts: number;
    }>(
      'SELECT totp_enabled_at, failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
      [seeded.id],
    );
    expect(stateAfterRollback.rows[0]?.totp_enabled_at).toBeNull();
    expect(stateAfterRollback.rows[0]?.failed_attempts).toBe(0);
    expect(
      (await test.database.query<{ pending_secret_ciphertext: string }>(
        'SELECT pending_secret_ciphertext FROM admin_mfa_enrollment WHERE admin_account_id=$1',
        [seeded.id],
      )).rows[0]?.pending_secret_ciphertext,
    ).toBe(pendingBefore.rows[0]?.pending_secret_ciphertext);
    expect(
      (await test.database.query(
        `SELECT 1 FROM admin_mfa_recovery_code WHERE admin_account_id=$1`,
        [seeded.id],
      )).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [seeded.id])).rows,
    ).toHaveLength(0);

    const verify = await post('/mfa/verify', { code }, jarHeader(jar));
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({ status: 'enrollment_ack_required' });
    updateCookies(jar, verify);
    const ackToken = jar.get(MFA_CHALLENGE_COOKIE_NAME)!;
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_mfa_ack_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'api_integration.admin_auth.mfa_ack' THEN RAISE EXCEPTION 'AUDIT_FAIL'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_mfa_ack_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_mfa_ack_audit();
    `);
    try {
      const failedAck = await post('/mfa/ack', { confirmed: true }, jarHeader(jar));
      expect(failedAck.statusCode).toBe(500);
      expect(failedAck.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(false);
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_mfa_ack_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_mfa_ack_audit();
      `);
    }
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1', [seeded.id])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query('SELECT 1 FROM admin_mfa_device WHERE admin_account_id=$1', [seeded.id])).rows,
    ).toHaveLength(0);
    const ackRow = await test.database.query<{
      consumed_at: Date | string | null;
      revoked_at: Date | string | null;
    }>(
      'SELECT consumed_at, revoked_at FROM admin_mfa_challenge WHERE token_hash=$1',
      [createHash('sha256').update(ackToken).digest('hex')],
    );
    expect(ackRow.rows[0]?.consumed_at).toBeNull();
    expect(ackRow.rows[0]?.revoked_at).toBeNull();
    const ack = await post('/mfa/ack', { confirmed: true }, jarHeader(jar));
    expect(ack.statusCode).toBe(200);
    expect(ack.json()).toMatchObject({ status: 'ok', id: seeded.id });
    updateCookies(jar, ack);
    expect(jar.has(ADMIN_SESSION_COOKIE_NAME)).toBe(true);
  });
});

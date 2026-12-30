import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { hashLoginCode } from '../platform/usecases/send-code.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  DEVICE_MARKER_COOKIE_NAME,
  completeDeveloperPasswordEnrollment,
  cookieAttrOf,
  createMfaTestClient,
  createMfaTestKeyRing,
  setCookiesOf,
} from './mfa-test-helpers.js';

const ORIGIN = 'https://admin.example';
const TEMP_PASSWORD = '合成初始密码-Session-9';
const FINAL_PASSWORD = '合成正式密码-Session-10';
const INTERACTION_HEADER = 'x-developer-interaction';

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;
const RING = createMfaTestKeyRing();

function nextPhone(): string {
  phoneSeq += 1;
  return '134' + String(60000000 + phoneSeq).padStart(8, '0');
}

function prodConfig(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  return testConfig({
    nodeEnv: 'production',
    publicBaseUrl: ORIGIN,
    developerBaseUrl: ORIGIN,
    developerPasswordLoginEnabled: true,
    developerMfaKeyRing: RING,
    developerMfaKeyFile: 'synthetic-session-test-key',
    developerMfaKeyStatus: 'ready',
    ...overrides,
  });
}

function testConfigLegacy(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  return testConfig({
    nodeEnv: 'test',
    publicBaseUrl: ORIGIN,
    developerBaseUrl: ORIGIN,
    developerPasswordLoginEnabled: true,
    ...overrides,
  });
}

async function insertAdmin(phone: string): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '合成运维', $2, 'active')`,
    [id, phone],
  );
  return id;
}

async function seedUnbound(): Promise<{ readonly id: string; readonly phone: string }> {
  const phone = nextPhone();
  const id = await insertAdmin(phone);
  await resetDeveloperPassword(test.database, {
    adminAccountId: id,
    password: TEMP_PASSWORD,
    ttlMinutes: 30,
  });
  return { id, phone };
}

async function enroll(): Promise<{
  readonly id: string;
  readonly phone: string;
  readonly cookieHeader: string;
  readonly deviceToken: string;
  readonly sessionId: string;
  readonly flow: Awaited<ReturnType<typeof completeDeveloperPasswordEnrollment>>;
}> {
  const { id, phone } = await seedUnbound();
  const flow = await completeDeveloperPasswordEnrollment({
    app,
    origin: ORIGIN,
    phone,
    tempPassword: TEMP_PASSWORD,
    finalPassword: FINAL_PASSWORD,
  });
  const session = await test.database.query<{ id: string }>(
    'SELECT id FROM admin_session WHERE account_id = $1 AND revoked_at IS NULL',
    [id],
  );
  return {
    id,
    phone,
    cookieHeader: flow.cookieHeader,
    deviceToken: flow.jar.get(DEVICE_MARKER_COOKIE_NAME)!,
    sessionId: session.rows[0]!.id,
    flow,
  };
}

async function authHeaders(cookieHeader: string, extra: Record<string, string> = {}) {
  return { cookie: cookieHeader, origin: ORIGIN, ...extra };
}

async function lastActivityOf(sessionId: string): Promise<string> {
  const result = await test.database.query<{ value: string }>(
    `SELECT to_char(last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
       FROM admin_session WHERE id = $1`,
    [sessionId],
  );
  return result.rows[0]!.value;
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = buildApp({
    database: test.database,
    config: prodConfig(),
    logger: false,
    smsSender: { async sendLoginCode() {} },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await test?.database.close();
});

describe('#659 运维会话统一校验、期限与手动保活契约', () => {
  it('生产完整双因素登录后 /me 正常；无验证标记、密钥缺失、停用/撤销与暂停/版本变化均拒绝', async () => {
    const enrolled = await enroll();
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: { cookie: enrolled.cookieHeader },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json()).toMatchObject({ id: enrolled.id, name: '合成运维' });
    const session = await test.database.query<{
      mfa_verified_at: Date | string | null;
      mfa_credential_version: number | null;
      last_activity_at: Date | string | null;
    }>(
      'SELECT mfa_verified_at, mfa_credential_version, last_activity_at FROM admin_session WHERE id=$1',
      [enrolled.sessionId],
    );
    expect(session.rows[0]?.mfa_verified_at).not.toBeNull();
    expect(session.rows[0]?.mfa_credential_version).toBe(2);
    expect(session.rows[0]?.last_activity_at).not.toBeNull();

    // 生产环境无 mfa_verified_at 的旧/手工会话不能使用。
    const unverifiedPhone = nextPhone();
    const unverifiedId = await insertAdmin(unverifiedPhone);
    const unverifiedToken = randomBytes(32).toString('hex');
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [randomUUID(), unverifiedId, hashSessionToken(unverifiedToken)],
    );
    const unverifiedMe = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${unverifiedToken}` },
    });
    expect(unverifiedMe.statusCode).toBe(401);

    // 显式生产配置但密钥未就绪：即使已有真实验证会话也 fail-closed。
    const noKeyApp = buildApp({
      database: test.database,
      config: prodConfig({
        developerMfaKeyRing: null,
        developerMfaKeyFile: 'missing-key.json',
        developerMfaKeyStatus: 'missing',
      }),
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await noKeyApp.ready();
    try {
      const noKeyMe = await noKeyApp.inject({
        method: 'GET',
        url: '/api/v1/developer/auth/me',
        headers: { cookie: enrolled.cookieHeader },
      });
      expect(noKeyMe.statusCode).toBe(401);
    } finally {
      await noKeyApp.close();
    }

    // 暂停验证器后已有会话拒绝；恢复为未暂停后原会话按原验证时点恢复可用（未过期/未撤销）。
    await test.database.query(
      "UPDATE admin_mfa_state SET totp_suspended_at = now() WHERE admin_account_id = $1",
      [enrolled.id],
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(401);
    await test.database.query(
      'UPDATE admin_mfa_state SET totp_suspended_at = NULL WHERE admin_account_id = $1',
      [enrolled.id],
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(200);

    // 凭据版本变化后旧会话拒绝。
    await test.database.query(
      'UPDATE admin_mfa_state SET credential_version = credential_version + 1 WHERE admin_account_id = $1',
      [enrolled.id],
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(401);
    await test.database.query(
      'UPDATE admin_mfa_state SET credential_version = credential_version - 1 WHERE admin_account_id = $1',
      [enrolled.id],
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(200);

    // 会话引用的验证器密钥版本不在就绪密钥环中：fail-closed。
    await test.database.query(
      'UPDATE admin_mfa_state SET totp_key_version = 2 WHERE admin_account_id = $1',
      [enrolled.id],
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(401);
    await test.database.query(
      'UPDATE admin_mfa_state SET totp_key_version = 1 WHERE admin_account_id = $1',
      [enrolled.id],
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(200);

    // 撤销会话后不可访问。
    await test.database.query('UPDATE admin_session SET revoked_at = now() WHERE id = $1', [
      enrolled.sessionId,
    ]);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: enrolled.cookieHeader },
        })
      ).statusCode,
    ).toBe(401);

    // 停用账号同时撤销会话且不可用。
    const second = await enroll();
    await test.database.query("UPDATE admin_account SET status='disabled' WHERE id=$1", [second.id]);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/developer/auth/me',
          headers: { cookie: second.cookieHeader },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('30 分钟空闲与 8 小时绝对上限：即使 expires_at 更长也拒绝，过期不可由保活复活', async () => {
    const idle = await enroll();
    await test.database.query(
      "UPDATE admin_session SET last_activity_at = now() - interval '31 minutes' WHERE id=$1",
      [idle.sessionId],
    );
    const beforeIdleTouch = await lastActivityOf(idle.sessionId);
    const idleMe = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: await authHeaders(idle.cookieHeader, { [INTERACTION_HEADER]: 'manual' }),
    });
    expect(idleMe.statusCode).toBe(401);
    expect(await lastActivityOf(idle.sessionId)).toBe(beforeIdleTouch);

    const absolute = await enroll();
    await test.database.query(
      `UPDATE admin_session
          SET mfa_verified_at = now() - interval '8 hours 1 minute',
              last_activity_at = now() - interval '1 minute',
              expires_at = now() + interval '6 hours'
        WHERE id=$1`,
      [absolute.sessionId],
    );
    const beforeAbsoluteTouch = await lastActivityOf(absolute.sessionId);
    const absoluteMe = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: await authHeaders(absolute.cookieHeader, { [INTERACTION_HEADER]: 'manual' }),
    });
    expect(absoluteMe.statusCode).toBe(401);
    expect(await lastActivityOf(absolute.sessionId)).toBe(beforeAbsoluteTouch);

    // 活动可延长空闲窗口，但不能延长 8 小时绝对期限。
    const refreshing = await enroll();
    await test.database.query(
      `UPDATE admin_session
          SET mfa_verified_at = now() - interval '8 hours 1 minute',
              last_activity_at = now() - interval '2 minutes',
              expires_at = now() + interval '6 hours'
        WHERE id=$1`,
      [refreshing.sessionId],
    );
    const manualAbsolute = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: await authHeaders(refreshing.cookieHeader, { [INTERACTION_HEADER]: 'manual' }),
    });
    expect(manualAbsolute.statusCode).toBe(401);
  });

  it('普通轮询/me/提醒不保活；服务端同源手动标记才更新活动，过期/跨源标记不保活', async () => {
    const enrolled = await enroll();
    const baseline = await lastActivityOf(enrolled.sessionId);
    for (let i = 0; i < 3; i += 1) {
      const me = await app.inject({
        method: 'GET',
        url: '/api/v1/developer/auth/me',
        headers: { cookie: enrolled.cookieHeader },
      });
      expect(me.statusCode).toBe(200);
    }
    const events = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/security-events',
      headers: { cookie: enrolled.cookieHeader },
    });
    expect(events.statusCode).toBe(200);
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: { cookie: enrolled.cookieHeader },
    });
    expect(list.statusCode).toBe(200);
    expect(await lastActivityOf(enrolled.sessionId)).toBe(baseline);

    // 即使带手动标记，/me 与提醒也不保活。
    const markedMe = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: await authHeaders(enrolled.cookieHeader, { [INTERACTION_HEADER]: 'manual' }),
    });
    expect(markedMe.statusCode).toBe(200);
    const markedEvents = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/security-events',
      headers: await authHeaders(enrolled.cookieHeader, { [INTERACTION_HEADER]: 'manual' }),
    });
    expect(markedEvents.statusCode).toBe(200);
    expect(await lastActivityOf(enrolled.sessionId)).toBe(baseline);

    // 退回 10 分钟：同源手动标记的前台操作更新活动。
    await test.database.query(
      "UPDATE admin_session SET last_activity_at = now() - interval '10 minutes' WHERE id=$1",
      [enrolled.sessionId],
    );
    const beforeManual = await lastActivityOf(enrolled.sessionId);
    const manual = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: await authHeaders(enrolled.cookieHeader, { [INTERACTION_HEADER]: 'manual' }),
    });
    expect(manual.statusCode).toBe(200);
    expect(await lastActivityOf(enrolled.sessionId)).not.toBe(beforeManual);

    // 跨源或缺少来源的标记不保活。
    await test.database.query(
      "UPDATE admin_session SET last_activity_at = now() - interval '10 minutes' WHERE id=$1",
      [enrolled.sessionId],
    );
    const beforeUntrusted = await lastActivityOf(enrolled.sessionId);
    const crossOrigin = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: {
        cookie: enrolled.cookieHeader,
        origin: 'https://evil.example',
        [INTERACTION_HEADER]: 'manual',
      },
    });
    expect(crossOrigin.statusCode).toBe(200);
    expect(await lastActivityOf(enrolled.sessionId)).toBe(beforeUntrusted);
    const noOrigin = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: {
        cookie: enrolled.cookieHeader,
        [INTERACTION_HEADER]: 'manual',
      },
    });
    expect(noOrigin.statusCode).toBe(200);
    expect(await lastActivityOf(enrolled.sessionId)).toBe(beforeUntrusted);

    // 同源 Referer 也视为可信来源；无标记不保活。
    const refererManual = await app.inject({
      method: 'GET',
      url: '/api/v1/admin-accounts',
      headers: {
        cookie: enrolled.cookieHeader,
        referer: `${ORIGIN}/developer/login`,
        [INTERACTION_HEADER]: 'manual',
      },
    });
    expect(refererManual.statusCode).toBe(200);
    expect(await lastActivityOf(enrolled.sessionId)).not.toBe(beforeUntrusted);
  });

  it('退出全部设备撤销本人全部运维会话并清理 Cookie，同号员工会话不受影响；设备标记仅提醒不作认证', async () => {
    const enrolled = await enroll();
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
    const deviceCookie = cookieAttrOf(enrolled.flow.ackResponse, DEVICE_MARKER_COOKIE_NAME);
    expect(deviceCookie).toContain('HttpOnly');
    expect(deviceCookie).toContain('Secure');
    expect(deviceCookie).toContain('SameSite=Strict');
    const deviceRows = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_mfa_device WHERE admin_account_id=$1',
      [enrolled.id],
    );
    expect(deviceRows.rows[0]?.n).toBe(1);
    // 仅带设备标记（无会话认证）访问受保护路由仍被拒绝。
    const deviceOnly = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: { cookie: `${DEVICE_MARKER_COOKIE_NAME}=${enrolled.deviceToken}` },
    });
    expect(deviceOnly.statusCode).toBe(401);

    const logoutAll = await app.inject({
      method: 'POST',
      url: '/api/v1/developer/auth/logout-all',
      headers: await authHeaders(enrolled.cookieHeader),
    });
    expect(logoutAll.statusCode, logoutAll.body).toBe(200);
    expect(logoutAll.json()).toEqual({ ok: true });
    const logoutCookies = setCookiesOf(logoutAll);
    const clearedSession = logoutCookies.find((item) =>
      item.startsWith(`${ADMIN_SESSION_COOKIE_NAME}=`),
    );
    expect(clearedSession).toContain('Max-Age=0');
    expect(clearedSession).toContain('HttpOnly');
    expect(clearedSession).toContain('Secure');
    expect(clearedSession).toContain('SameSite=Strict');
    expect(
      (await test.database.query(
        'SELECT 1 FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL',
        [enrolled.id],
      )).rows,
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
        [enrolled.id],
      )).rows,
    ).toHaveLength(1);
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: { cookie: enrolled.cookieHeader },
    });
    expect(afterLogout.statusCode).toBe(401);

    // 原单会话登出也撤销会话并用安全属性清理 Cookie。
    const single = await enroll();
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/developer/auth/logout',
      headers: await authHeaders(single.cookieHeader),
      payload: {},
    });
    expect(logout.statusCode).toBe(200);
    const clearedSingle = setCookiesOf(logout).find((item) =>
      item.startsWith(`${ADMIN_SESSION_COOKIE_NAME}=`),
    );
    expect(clearedSingle).toContain('Max-Age=0');
    expect(clearedSingle).toContain('Secure');
    expect(clearedSingle).toContain('HttpOnly');
    expect(clearedSingle).toContain('SameSite=Strict');
    expect(
      (await test.database.query<{ revoked_at: Date | string | null }>(
        'SELECT revoked_at FROM admin_session WHERE id=$1',
        [single.sessionId],
      )).rows[0]?.revoked_at,
    ).not.toBeNull();
  });

  it('仅非生产且未配置 MFA 时兼容原合成短信会话；生产或显式 MFA 配置严格要求已验证会话', async () => {
    const phone = nextPhone();
    const adminId = await insertAdmin(phone);
    const code = '246810';
    const legacyConfig = testConfigLegacy();
    await test.database.query(
      `INSERT INTO admin_login_code (id, phone, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '5 minutes')`,
      [randomUUID(), phone, hashLoginCode(`admin:${phone}`, code, legacyConfig.loginCodePepper)],
    );
    const legacyApp = buildApp({
      database: test.database,
      config: legacyConfig,
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await legacyApp.ready();
    let legacyCookie = '';
    try {
      const smsLogin = await legacyApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone, code },
      });
      expect(smsLogin.statusCode, smsLogin.body).toBe(200);
      legacyCookie = String(smsLogin.headers['set-cookie']).split(';')[0]!;
      expect(legacyCookie).toMatch(/^qingdan_admin_session=[0-9a-f]{64}$/);
      const legacyMe = await legacyApp.inject({
        method: 'GET',
        url: '/api/v1/developer/auth/me',
        headers: { cookie: legacyCookie },
      });
      expect(legacyMe.statusCode).toBe(200);
      expect(legacyMe.json()).toMatchObject({ id: adminId });
    } finally {
      await legacyApp.close();
    }

    // 生产环境（即使密钥就绪）：同一未验证会话拒绝。
    const prodMe = await app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: { cookie: legacyCookie },
    });
    expect(prodMe.statusCode).toBe(401);

    // 非生产但显式配置 MFA 密钥：同样拒绝未验证旧会话。
    const configuredApp = buildApp({
      database: test.database,
      config: legacyConfigWithMfa(),
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await configuredApp.ready();
    try {
      const configuredMe = await configuredApp.inject({
        method: 'GET',
        url: '/api/v1/developer/auth/me',
        headers: { cookie: legacyCookie },
      });
      expect(configuredMe.statusCode).toBe(401);
      const smsBlocked = await configuredApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/code',
        headers: { origin: ORIGIN },
        payload: { phone },
      });
      expect(smsBlocked.statusCode).toBe(403);
    } finally {
      await configuredApp.close();
    }

    // 无密钥的生产配置不会降级：手工旧会话也拒绝。
    const prodNoMfa = buildApp({
      database: test.database,
      config: testConfig({
        nodeEnv: 'production',
        publicBaseUrl: ORIGIN,
        developerBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
      }),
      logger: false,
      smsSender: { async sendLoginCode() {} },
    });
    await prodNoMfa.ready();
    try {
      const denied = await prodNoMfa.inject({
        method: 'GET',
        url: '/api/v1/developer/auth/me',
        headers: { cookie: legacyCookie },
      });
      expect(denied.statusCode).toBe(401);
    } finally {
      await prodNoMfa.close();
    }
  });
});

function legacyConfigWithMfa() {
  return testConfigLegacy({
    developerMfaKeyRing: RING,
    developerMfaKeyFile: 'synthetic-session-test-key',
    developerMfaKeyStatus: 'ready',
  });
}

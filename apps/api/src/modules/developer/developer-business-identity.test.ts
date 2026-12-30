import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdminIdentitySchema, DeveloperMfaVerifiedIdentitySchema } from '@qingdan/contracts';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { hashLoginCode } from '../platform/usecases/send-code.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  completeDeveloperBoundLogin,
  completeDeveloperPasswordEnrollment,
  cookiePairOf,
  createMfaTestKeyRing,
  ensureSyntheticVerifiedMfaState,
  insertVerifiedAdminSessionFixture,
} from './mfa-test-helpers.js';

/**
 * #659 第五阶段 B 二次退回：D111 业务只读身份投影。
 *
 * 真实 PGlite + Fastify 验证：
 * - 只有有效未撤销未过期会话 + 启用账号 + 唯一主账号本人 + 至少一条精确同户同公司且
 *   租户/公司启用的 developer_read_grant 才把 developer_business.read 投影进本人身份；
 * - `/me`、OTP 登录、密码登录签会话、强改签会话四条路径口径一致，未签会话不返回身份；
 * - 撤权/停用公司/停用租户/停用账号/撤销/过期会话实时生效，不同账号与相邻 scope 不越权；
 * - 函数仅 qingdan_app 可执行且只返回 boolean，无授权表权限、无写权、不调用内部 helper；
 * - 身份响应符合 AdminIdentitySchema / DeveloperPasswordLoginOutputSchema 契约。
 */

const ORIGIN = 'https://developer-identity.example';
const TEMP_PASSWORD = '合成临时密码-Identity-9';
const FINAL_PASSWORD = '合成正式密码-Identity-10';
const OTP_CODE = '246810';
const MFA_RING = createMfaTestKeyRing();
const CONFIG = testConfig({
  nodeEnv: 'test',
  publicBaseUrl: ORIGIN,
  developerPasswordLoginEnabled: true,
  developerMfaKeyRing: MFA_RING,
  developerMfaKeyFile: 'synthetic-test-key-file',
  developerMfaKeyStatus: 'ready',
});

const BASE_SCOPES = [
  'api_integration.read',
  'api_integration.create',
  'api_integration.update',
  'developer_customer_accounts.read',
  'developer_customer_accounts.create',
  'developer_customer_accounts.update',
  'developer_tenants.create',
  'developer_tenants.update',
  'developer_access.read',
  'developer_access.update',
  'developer_employee_login.read',
  'developer_employee_password.update',
  'developer_overview.read',
  'developer_audit.read',
] as const;
const BUSINESS_SCOPES = [...BASE_SCOPES, 'developer_business.read'] as const;

describe('D111 业务只读身份投影', () => {
  let test: TestDatabase;
  let db: Database;
  let app: FastifyInstance;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const tenantC = randomUUID();
  const companyA = randomUUID();
  const companyB = randomUUID();
  const companyC = randomUUID();
  const primaryId = randomUUID();
  const otherId = randomUUID();
  const primarySessionId = randomUUID();
  const otherSessionId = randomUUID();
  let primaryToken = randomBytes(32).toString('hex');
  const otherToken = randomBytes(32).toString('hex');
  const primaryPhone = '13900000711';
  const otherPhone = '13900000712';

  const cookie = (token: string) => `qingdan_admin_session=${token}`;
  const setScopes = (scopes: readonly string[]) => [...scopes];

  function cookieOf(response: { headers: Record<string, unknown> }, name = 'qingdan_admin_session'): string {
    const raw = response.headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    for (const item of list) if (item.startsWith(name + '=')) return item.split(';')[0]!;
    return '';
  }

  const getMe = (token: string, extraHeaders: Record<string, string> = {}) =>
    app.inject({
      method: 'GET',
      url: '/api/v1/developer/auth/me',
      headers: { cookie: cookie(token), ...extraHeaders },
    });

  const getBusinessTenants = (token: string) =>
    app.inject({
      method: 'GET',
      url: '/api/v1/developer/business/tenants',
      headers: { cookie: cookie(token), origin: ORIGIN },
    });

  const setBusinessGrant = async (accountId: string, tenantId: string, companyId: string) => {
    await db.query('DELETE FROM developer_read_grant WHERE account_id = $1', [accountId]);
    await db.query(
      'INSERT INTO developer_read_grant(account_id, tenant_id, company_id) VALUES ($1, $2, $3)',
      [accountId, tenantId, companyId],
    );
  };

  const grantPrimaryToA = async () => {
    await db.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [primaryId]);
    await setBusinessGrant(primaryId, tenantA, companyA);
  };

  async function directBusinessIdentity(
    accountId: string | null,
    sessionId: string | null,
  ): Promise<boolean> {
    const { rows } = await db.query<{ can_read: boolean }>(
      'SELECT public.developer_business_identity($1::uuid, $2::uuid) AS can_read',
      [accountId, sessionId],
    );
    return rows[0]?.can_read === true;
  }

  async function insertOtpCode(phone: string): Promise<void> {
    await db.query('DELETE FROM admin_login_code WHERE phone = $1', [phone]);
    await db.query(
      `INSERT INTO admin_login_code (id, phone, code_hash, expires_at, consumed_at)
       VALUES ($1, $2, $3, now() + interval '5 minutes', NULL)`,
      [
        randomUUID(),
        phone,
        hashLoginCode(`admin:${phone}`, OTP_CODE, CONFIG.loginCodePepper),
      ],
    );
  }

  async function parseMe(token: string) {
    const response = await getMe(token);
    expect(response.statusCode, response.body).toBe(200);
    return AdminIdentitySchema.parse(response.json());
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    db = test.database;

    for (const [id, name] of [
      [tenantA, '合成客户甲'],
      [tenantB, '合成停用客户乙'],
      [tenantC, '合成客户丙'],
    ] as const) {
      await db.query('INSERT INTO tenant (id, name, status) VALUES ($1, $2, $3)', [
        id,
        name,
        id === tenantB ? '停用' : '启用',
      ]);
    }
    for (const [id, tenantId, name, codeValue, status] of [
      [companyA, tenantA, '合成公司甲一', '0001', '启用'],
      [companyB, tenantB, '合成公司乙一', '0001', '启用'],
      [companyC, tenantC, '合成公司丙一', '0001', '停用'],
    ] as const) {
      await db.query(
        'INSERT INTO company (id, tenant_id, name, code, status) VALUES ($1, $2, $3, $4, $5)',
        [id, tenantId, name, codeValue, status],
      );
    }

    for (const [id, name, phone] of [
      [primaryId, '合成预置主账号', primaryPhone],
      [otherId, '合成相邻授权账号', otherPhone],
    ] as const) {
      await db.query(
        `INSERT INTO admin_account
           (id, name, phone, status, can_create, can_update, can_read_customer_accounts,
            can_create_customer_accounts, can_update_customer_accounts, can_create_tenants,
            can_update_tenants, can_read_developer_access, can_update_developer_access,
            can_read_employee_login, can_issue_employee_password, can_read_developer_overview,
            can_read_developer_audit)
         VALUES ($1, $2, $3, 'active', true, true, true, true, true, true, true, true, true, true, true, true, true)`,
        [id, name, phone],
      );
    }
    await insertVerifiedAdminSessionFixture(db, {
      accountId: primaryId,
      tokenHash: hashSessionToken(primaryToken),
      sessionId: primarySessionId,
    });
    await insertVerifiedAdminSessionFixture(db, {
      accountId: otherId,
      tokenHash: hashSessionToken(otherToken),
      sessionId: otherSessionId,
    });

    app = buildApp({
      config: CONFIG,
      database: db,
      tenantWriteDatabase: db,
      logger: false,
    });
    await app.ready();
  }, 60_000);

  beforeEach(async () => {
    await db.query('DELETE FROM developer_read_grant');
    await db.query('DELETE FROM developer_read_primary');
    await db.query("UPDATE tenant SET status = '启用' WHERE id = $1", [tenantA]);
    await db.query("UPDATE tenant SET status = '停用' WHERE id = $1", [tenantB]);
    await db.query("UPDATE tenant SET status = '启用' WHERE id = $1", [tenantC]);
    await db.query("UPDATE company SET status = '启用' WHERE id = $1", [companyA]);
    await db.query("UPDATE company SET status = '启用' WHERE id = $1", [companyB]);
    await db.query("UPDATE company SET status = '停用' WHERE id = $1", [companyC]);
    await db.query("UPDATE admin_account SET status = 'active' WHERE id = ANY($1::uuid[])", [
      [primaryId, otherId],
    ]);
    await ensureSyntheticVerifiedMfaState(db, primaryId);
    await ensureSyntheticVerifiedMfaState(db, otherId);
    await db.query(
      `UPDATE admin_session s
          SET revoked_at = NULL,
              expires_at = now() + interval '1 day',
              mfa_verified_at = now(),
              last_activity_at = now(),
              mfa_credential_version = (
                SELECT credential_version FROM admin_mfa_state st
                 WHERE st.admin_account_id = s.account_id
              )
        WHERE s.id = ANY($1::uuid[])`,
      [[primarySessionId, otherSessionId]],
    );
  });

  afterAll(async () => {
    await app?.close();
    await test?.database.close();
  });

  it('无授权、仅有相邻 scope、非主账号都不投影业务只读，D111 仍拒绝', async () => {
    const primaryMe = await parseMe(primaryToken);
    expect(primaryMe.scopes).toEqual(setScopes(BASE_SCOPES));
    expect(primaryMe.scopes).not.toContain('developer_business.read');

    const otherMe = await parseMe(otherToken);
    expect(otherMe.scopes).toEqual(setScopes(BASE_SCOPES));
    expect(otherMe.scopes).not.toContain('developer_business.read');

    expect((await getBusinessTenants(primaryToken)).statusCode).toBe(403);
    expect((await getBusinessTenants(otherToken)).statusCode).toBe(403);
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    expect(await directBusinessIdentity(otherId, otherSessionId)).toBe(false);

    // 只有唯一主账号、没有任何授权行：仍不投影，D111 返回空列表。
    await db.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [primaryId]);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BASE_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    const tenants = await getBusinessTenants(primaryToken);
    expect(tenants.statusCode, tenants.body).toBe(200);
    expect(tenants.json()).toEqual({ items: [] });
  });

  it('/me 与 OTP 登录、密码登录签会话、强改签会话口径一致；未签会话不返回身份', async () => {
    await grantPrimaryToA();
    const me = await parseMe(primaryToken);
    expect(me.id).toBe(primaryId);
    expect(me.scopes).toEqual(setScopes(BUSINESS_SCOPES));
    expect(Object.keys(me).sort()).toEqual(['id', 'name', 'scopes']);

    const tenants = await getBusinessTenants(primaryToken);
    expect(tenants.statusCode, tenants.body).toBe(200);
    expect(
      (tenants.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    ).toEqual([tenantA]);

    // OTP 登录成功（仅非生产未配置 MFA 的既有兼容路径）：与自己签发的会话 /me 完全一致。
    await insertOtpCode(primaryPhone);
    const legacyApp = buildApp({
      config: testConfig({
        nodeEnv: 'test',
        publicBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
      }),
      database: db,
      tenantWriteDatabase: db,
      logger: false,
    });
    await legacyApp.ready();
    try {
      const otp = await legacyApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone: primaryPhone, code: OTP_CODE },
      });
      expect(otp.statusCode, otp.body).toBe(200);
      const otpIdentity = AdminIdentitySchema.parse(otp.json());
      expect(otpIdentity.id).toBe(primaryId);
      expect(otpIdentity.scopes).toEqual(me.scopes);
      expect(Object.keys(otpIdentity).sort()).toEqual(['id', 'name', 'scopes']);
      const otpToken = cookieOf(otp);
      expect(otpToken).toMatch(/^qingdan_admin_session=[0-9a-f]{64}$/);
      const otpMe = await legacyApp.inject({
        url: '/api/v1/developer/auth/me',
        headers: { cookie: otpToken },
      });
      expect(otpMe.statusCode, otpMe.body).toBe(200);
      expect(AdminIdentitySchema.parse(otpMe.json()).scopes).toEqual(me.scopes);
    } finally {
      await legacyApp.close();
    }

    // 临时密码首登只要求改密：只发挑战 Cookie，不签会话，不返回身份。
    // 清空手工夹具绑定的 MFA 状态，走真实受控初始化首次绑定流程。
    await db.query('DELETE FROM admin_mfa_initialization WHERE admin_account_id = $1', [primaryId]);
    await db.query('DELETE FROM admin_mfa_state WHERE admin_account_id = $1', [primaryId]);
    await resetDeveloperPassword(db, {
      adminAccountId: primaryId,
      password: TEMP_PASSWORD,
      ttlMinutes: 30,
    });
    const sessionsBefore = (
      await db.query<{ n: number }>('SELECT count(*)::int AS n FROM admin_session WHERE account_id = $1', [
        primaryId,
      ])
    ).rows[0]!.n;
    const enrollment = await completeDeveloperPasswordEnrollment({
      app,
      origin: ORIGIN,
      phone: primaryPhone,
      tempPassword: TEMP_PASSWORD,
      finalPassword: FINAL_PASSWORD,
    });
    expect(enrollment.loginResponse.statusCode, enrollment.loginResponse.body).toBe(200);
    expect(enrollment.loginResponse.json()).toEqual({ status: 'password_change_required' });
    expect(
      cookiePairOf(enrollment.loginResponse, ADMIN_SESSION_COOKIE_NAME),
    ).toBe('');
    expect(enrollment.changeResponse.statusCode, enrollment.changeResponse.body).toBe(200);
    expect(enrollment.changeResponse.json()).toEqual({ status: 'enrollment_required' });
    expect(
      cookiePairOf(enrollment.changeResponse, ADMIN_SESSION_COOKIE_NAME),
    ).toBe('');
    expect(enrollment.identity.status).toBe('ok');
    expect(enrollment.identity.id).toBe(primaryId);
    expect(enrollment.identity.scopes).toEqual(me.scopes);
    expect(Object.keys(enrollment.identity).sort()).toEqual(['id', 'name', 'scopes', 'status']);
    expect(enrollment.sessionCookiePair).toMatch(/^qingdan_admin_session=[0-9a-f]{64}$/);
    const changedToken = enrollment.jar.get(ADMIN_SESSION_COOKIE_NAME)!;
    expect((await parseMe(changedToken)).scopes).toEqual(me.scopes);
    expect(
      (
        await db.query<{ n: number }>('SELECT count(*)::int AS n FROM admin_session WHERE account_id = $1', [
          primaryId,
        ])
      ).rows[0]!.n,
    ).toBe(sessionsBefore + 1);

    // 密码登录后必须经原验证器动态码验证才签会话：结算响应与 /me 口径一致。
    const boundLogin = await completeDeveloperBoundLogin({
      app,
      origin: ORIGIN,
      db,
      accountId: primaryId,
      phone: primaryPhone,
      password: FINAL_PASSWORD,
      secret: enrollment.secret,
    });
    expect(boundLogin.loginResponse.statusCode, boundLogin.loginResponse.body).toBe(200);
    expect(boundLogin.loginResponse.json()).toEqual({ status: 'totp_required' });
    expect(
      cookiePairOf(boundLogin.loginResponse, ADMIN_SESSION_COOKIE_NAME),
    ).toBe('');
    const verifiedIdentity = DeveloperMfaVerifiedIdentitySchema.parse(
      boundLogin.verifyResponse.json(),
    );
    expect(verifiedIdentity.status).toBe('ok');
    expect(verifiedIdentity.id).toBe(primaryId);
    expect(verifiedIdentity.scopes).toEqual(me.scopes);
    expect(Object.keys(verifiedIdentity).sort()).toEqual(['id', 'name', 'scopes', 'status']);
    const boundToken = boundLogin.jar.get(ADMIN_SESSION_COOKIE_NAME)!;
    expect((await parseMe(boundToken)).scopes).toEqual(me.scopes);

    // 未签会话 / 失败登录不返回身份：匿名与错误验证码都是 401 且无身份字段。
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/developer/auth/me' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).not.toHaveProperty('id');
    expect(anonymous.json()).not.toHaveProperty('scopes');
    const legacyBadApp = buildApp({
      config: testConfig({
        nodeEnv: 'test',
        publicBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
      }),
      database: db,
      tenantWriteDatabase: db,
      logger: false,
    });
    await legacyBadApp.ready();
    let badOtp;
    try {
      badOtp = await legacyBadApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone: primaryPhone, code: '000000' },
      });
    } finally {
      await legacyBadApp.close();
    }
    if (!badOtp) throw new Error('bad OTP request missing');
    expect(badOtp.statusCode).toBe(401);
    expect(badOtp.headers['set-cookie']).toBeUndefined();
    expect(badOtp.json()).not.toHaveProperty('id');
    expect(badOtp.json()).not.toHaveProperty('scopes');
  });

  it('授权所在租户或公司停用时均不投影；仅精确同户同公司且同时启用才生效', async () => {
    await db.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [primaryId]);

    // 授权在停用租户 B（公司 B 启用）：不投影。
    await setBusinessGrant(primaryId, tenantB, companyB);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BASE_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    expect((await getBusinessTenants(primaryToken)).json()).toEqual({ items: [] });

    // 授权在启用租户 C，但公司 C 停用：不投影。
    await setBusinessGrant(primaryId, tenantC, companyC);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BASE_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    expect((await getBusinessTenants(primaryToken)).json()).toEqual({ items: [] });

    // 精确同户同公司且均启用：投影 + D111 可见。
    await setBusinessGrant(primaryId, tenantA, companyA);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BUSINESS_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(true);
    expect(
      (
        (await getBusinessTenants(primaryToken)).json() as {
          items: Array<{ id: string }>;
        }
      ).items.map((item) => item.id),
    ).toEqual([tenantA]);
  });

  it('撤权、停用公司/租户、停用账号、撤销/过期会话实时生效，跨账号与相邻 scope 不越权', async () => {
    await grantPrimaryToA();
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BUSINESS_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(true);

    // 撤权（删除唯一授权行）后实时移除。
    await db.query('DELETE FROM developer_read_grant WHERE account_id = $1', [primaryId]);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BASE_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    expect((await getBusinessTenants(primaryToken)).json()).toEqual({ items: [] });

    await setBusinessGrant(primaryId, tenantA, companyA);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BUSINESS_SCOPES));

    // 停用公司。
    await db.query("UPDATE company SET status = '停用' WHERE id = $1", [companyA]);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BASE_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    await db.query("UPDATE company SET status = '启用' WHERE id = $1", [companyA]);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BUSINESS_SCOPES));

    // 停用租户。
    await db.query("UPDATE tenant SET status = '停用' WHERE id = $1", [tenantA]);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BASE_SCOPES));
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    await db.query("UPDATE tenant SET status = '启用' WHERE id = $1", [tenantA]);
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BUSINESS_SCOPES));

    // 停用账号：会话不可用（401）且函数 false；恢复后旧会话不复活，新会话重新投影。
    await db.query("UPDATE admin_account SET status = 'disabled' WHERE id = $1", [primaryId]);
    expect((await getMe(primaryToken)).statusCode).toBe(401);
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    await db.query("UPDATE admin_account SET status = 'active' WHERE id = $1", [primaryId]);
    expect((await getMe(primaryToken)).statusCode).toBe(401);
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    const freshToken = randomBytes(32).toString('hex');
    await db.query(
      `UPDATE admin_session s
          SET token_hash = $2,
              revoked_at = NULL,
              expires_at = now() + interval '1 day',
              mfa_verified_at = now(),
              last_activity_at = now(),
              mfa_credential_version = (
                SELECT credential_version FROM admin_mfa_state st
                 WHERE st.admin_account_id = s.account_id
              )
        WHERE s.id = $1`,
      [primarySessionId, hashSessionToken(freshToken)],
    );
    primaryToken = freshToken;
    expect((await parseMe(primaryToken)).scopes).toEqual(setScopes(BUSINESS_SCOPES));

    // 撤销会话：401 且函数 false。
    await db.query('UPDATE admin_session SET revoked_at = now() WHERE id = $1', [primarySessionId]);
    expect((await getMe(primaryToken)).statusCode).toBe(401);
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    await db.query('UPDATE admin_session SET revoked_at = NULL WHERE id = $1', [primarySessionId]);

    // 过期会话：401 且函数 false。
    await db.query("UPDATE admin_session SET expires_at = now() - interval '1 second' WHERE id = $1", [
      primarySessionId,
    ]);
    expect((await getMe(primaryToken)).statusCode).toBe(401);
    expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(false);
    await db.query("UPDATE admin_session SET expires_at = now() + interval '1 day' WHERE id = $1", [
      primarySessionId,
    ]);

    // 不同账号 / 不同会话交叉不成立；相邻 scope 全开也不自动等业务只读。
    expect(await directBusinessIdentity(otherId, primarySessionId)).toBe(false);
    expect(await directBusinessIdentity(primaryId, otherSessionId)).toBe(false);
    expect(await directBusinessIdentity(null, primarySessionId)).toBe(false);
    expect(await directBusinessIdentity(primaryId, null)).toBe(false);
    const otherMe = await parseMe(otherToken);
    expect(otherMe.scopes).toEqual(setScopes(BASE_SCOPES));
    expect((await getBusinessTenants(otherToken)).statusCode).toBe(403);
  });

  it('应用/写角色边界：仅 qingdan_app 可执行布尔函数，无原表权限；返回契约一致', async () => {
    await grantPrimaryToA();

    // 预期在应用角色下再签一份 OTP 会话：先以 owner 写入合成验证码。
    await insertOtpCode(primaryPhone);
    const legacyApp = buildApp({
      config: testConfig({
        nodeEnv: 'test',
        publicBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
      }),
      database: db,
      tenantWriteDatabase: db,
      logger: false,
    });
    await legacyApp.ready();

    await db.query('SET ROLE qingdan_app');
    try {
      const privileges = (
        await db.query<{
          can_exec: boolean;
          context_exec: boolean;
          business_exec: boolean;
          dispatch_exec: boolean;
          primary_select: boolean;
          grant_select: boolean;
          selection_select: boolean;
          primary_insert: boolean;
          grant_insert: boolean;
          selection_insert: boolean;
        }>(
          `SELECT
             has_function_privilege(current_user,'developer_business_identity(uuid,uuid)','EXECUTE') AS can_exec,
             has_function_privilege(current_user,'developer_read_context(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE') AS context_exec,
             has_function_privilege(current_user,'developer_business_read(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int)','EXECUTE') AS business_exec,
             has_function_privilege(current_user,'developer_read_dispatch(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int,text,text)','EXECUTE') AS dispatch_exec,
             has_table_privilege(current_user,'developer_read_primary','SELECT') AS primary_select,
             has_table_privilege(current_user,'developer_read_grant','SELECT') AS grant_select,
             has_table_privilege(current_user,'developer_read_selection','SELECT') AS selection_select,
             has_table_privilege(current_user,'developer_read_primary','INSERT') AS primary_insert,
             has_table_privilege(current_user,'developer_read_grant','INSERT') AS grant_insert,
             has_table_privilege(current_user,'developer_read_selection','INSERT') AS selection_insert`,
        )
      ).rows[0];
      expect(privileges).toEqual({
        can_exec: true,
        context_exec: false,
        business_exec: false,
        dispatch_exec: false,
        primary_select: false,
        grant_select: false,
        selection_select: false,
        primary_insert: false,
        grant_insert: false,
        selection_insert: false,
      });

      for (const table of [
        'developer_read_primary',
        'developer_read_grant',
        'developer_read_selection',
      ]) {
        await expect(db.query(`SELECT * FROM ${table} LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
      }

      expect(await directBusinessIdentity(primaryId, primarySessionId)).toBe(true);
      expect(await directBusinessIdentity(otherId, primarySessionId)).toBe(false);

      // HTTP /me 在应用角色下也拿到一致的投影；OTP 登录签会话同样投影。
      const me = await parseMe(primaryToken);
      expect(me.scopes).toEqual(setScopes(BUSINESS_SCOPES));
      const otp = await legacyApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone: primaryPhone, code: OTP_CODE },
      });
      expect(otp.statusCode, otp.body).toBe(200);
      const otpIdentity = AdminIdentitySchema.parse(otp.json());
      expect(otpIdentity.scopes).toEqual(me.scopes);
    } finally {
      await db.query('RESET ROLE');
    }
    await legacyApp.close();

    await db.query('SET ROLE qingdan_tenant_writer');
    try {
      const writer = (
        await db.query<{
          can_exec: boolean;
          primary_select: boolean;
          grant_select: boolean;
          selection_select: boolean;
        }>(
          `SELECT
             has_function_privilege(current_user,'developer_business_identity(uuid,uuid)','EXECUTE') AS can_exec,
             has_table_privilege(current_user,'developer_read_primary','SELECT') AS primary_select,
             has_table_privilege(current_user,'developer_read_grant','SELECT') AS grant_select,
             has_table_privilege(current_user,'developer_read_selection','SELECT') AS selection_select`,
        )
      ).rows[0];
      expect(writer).toEqual({
        can_exec: false,
        primary_select: false,
        grant_select: false,
        selection_select: false,
      });
      await expect(directBusinessIdentity(primaryId, primarySessionId)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await db.query('RESET ROLE');
    }

    // 函数元数据：SECURITY DEFINER、固定 search_path、只返回 boolean、不调用内部 context/business helper。
    const meta = (
      await db.query<{
        prosecdef: boolean;
        proconfig: string[] | null;
        result: string;
        prosrc: string;
      }>(
        `SELECT p.prosecdef, p.proconfig,
                pg_get_function_result(p.oid) AS result,
                p.prosrc
           FROM pg_proc p
          WHERE p.proname = 'developer_business_identity'
            AND p.pronamespace = 'public'::regnamespace`,
      )
    ).rows;
    expect(meta).toHaveLength(1);
    expect(meta[0]!.prosecdef).toBe(true);
    expect(meta[0]!.result).toBe('boolean');
    expect(meta[0]!.proconfig?.join(',')).toContain('search_path=pg_catalog, public');
    expect(meta[0]!.prosrc).not.toMatch(
      /developer_read_context|developer_business_read|developer_read_dispatch/,
    );
    expect(meta[0]!.prosrc).toContain('public.developer_read_primary');
    expect(meta[0]!.prosrc).toContain('public.developer_read_grant');
    expect(meta[0]!.prosrc).toContain('public.tenant');
    expect(meta[0]!.prosrc).toContain('public.company');
  });
});

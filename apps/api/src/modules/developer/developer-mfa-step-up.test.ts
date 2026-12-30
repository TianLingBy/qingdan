import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROUTES, routesOfModule, type RouteDef } from '@qingdan/contracts';
import { buildApp } from '../../app.js';
import { hashPassword } from '../../platform/auth/password.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import { generateTotpSecret } from './mfa-factors.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  createMfaTestClient,
  createMfaTestKeyRing,
  nextTotpTimestamp,
  totpCode,
  jarCookieHeader,
} from './mfa-test-helpers.js';
import {
  DEVELOPER_STEP_UP_REQUIRED_OPERATIONS,
  assertDeveloperStepUpRegistry,
  classifyDeveloperWriteOperations,
} from './mfa-step-up.js';

const ORIGIN = 'https://admin.example';
const TEMP_PASSWORD = '合成初始密码-StepUp-9';
const FINAL_PASSWORD = '合成正式密码-StepUp-10';
const RING = createMfaTestKeyRing();

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;

function nextPhone(): string {
  phoneSeq += 1;
  return '133' + String(92000000 + phoneSeq).padStart(8, '0');
}

function prodConfig(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  return testConfig({
    nodeEnv: 'production',
    publicBaseUrl: ORIGIN,
    developerBaseUrl: ORIGIN,
    developerPasswordLoginEnabled: true,
    employeePasswordLoginEnabled: true,
    developerMfaKeyRing: RING,
    developerMfaKeyFile: 'synthetic-step-up-key',
    developerMfaKeyStatus: 'ready',
    ...overrides,
  });
}

async function insertAdminAccount(options: {
  readonly phone?: string;
  readonly name?: string;
  readonly canCreate?: boolean;
  readonly canUpdate?: boolean;
  readonly provisionedKind?: 'main' | 'sub' | null;
  readonly status?: 'active' | 'disabled';
} = {}): Promise<{ id: string; phone: string }> {
  const id = randomUUID();
  const phone = options.phone ?? nextPhone();
  await test.database.query(
    `INSERT INTO admin_account
       (id, name, phone, status, provisioned_kind, can_create, can_update,
        can_read_developer_access, can_update_developer_access)
     VALUES ($1, $2, $3, $4, $5, $6, $7, false, false)`,
    [
      id,
      options.name ?? '合成运维',
      phone,
      options.status ?? 'active',
      options.provisionedKind ?? null,
      options.canCreate ?? false,
      options.canUpdate ?? false,
    ],
  );
  return { id, phone };
}

async function seedVerifiedAdmin(options: {
  readonly canCreate?: boolean;
  readonly canUpdate?: boolean;
  readonly password?: string;
} = {}): Promise<{
  readonly id: string;
  readonly phone: string;
  readonly secret: string;
  readonly token: string;
  readonly sessionId: string;
  readonly cookieHeader: string;
}> {
  const account = await insertAdminAccount(options);
  const secret = generateTotpSecret();
  const ciphertext = RING.encryptSecret(secret, { accountId: account.id, version: 1 });
  await test.database.query(
    `INSERT INTO admin_mfa_state
       (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
        totp_binding_version, totp_enabled_at)
     VALUES ($1, 1, $2, 1, 1, now())`,
    [account.id, ciphertext],
  );
  if (options.password !== undefined) {
    const passwordHash = await hashPassword(options.password);
    await test.database.query(
      `INSERT INTO admin_password (admin_account_id, password_hash, must_change_password)
       VALUES ($1, $2, false)`,
      [account.id, passwordHash],
    );
  }
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    `INSERT INTO admin_session
       (id, account_id, token_hash, expires_at, mfa_verified_at, mfa_credential_version, last_activity_at)
     VALUES ($1, $2, $3, now() + interval '8 hours', now(), 1, now())`,
    [sessionId, account.id, hashSessionToken(token)],
  );
  return {
    ...account,
    secret,
    token,
    sessionId,
    cookieHeader: `${ADMIN_SESSION_COOKIE_NAME}=${token}`,
  };
}

async function auditRowsForRequest(requestId: string) {
  return (
    await test.database.query<{
      action: string;
      result: string;
      error_code: string | null;
      changes: string | null;
      actor_id: string;
      credential_id: string | null;
    }>(
      `SELECT action, result, error_code, changes::text AS changes, actor_id, credential_id
         FROM audit_log WHERE request_id = $1 ORDER BY occurred_at, id`,
      [requestId],
    )
  ).rows;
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

describe('#659 运维敏感写动态码再验证（4B）', () => {
  it('精确保护 1B 契约标记的 11 个写操作；未知未分类 developer 写操作拒绝注册', () => {
    const classification = classifyDeveloperWriteOperations();
    expect(classification.stepUp).toEqual(
      [...DEVELOPER_STEP_UP_REQUIRED_OPERATIONS].sort(),
    );
    expect(classification.stepUp).toHaveLength(11);
    expect(classification.unknown).toEqual([]);
    expect(classification.exempt).toEqual(
      expect.arrayContaining([
        'api_integration.admin_auth.login',
        'api_integration.admin_auth.logout',
        'api_integration.admin_auth.mfa_regenerate',
        'developer_business.clear',
        'developer_business.company',
        'developer_business.tenant',
      ]),
    );
    const routes = routesOfModule(ROUTES, 'developer');
    const fakeUnknown = {
      ...routes[0]!,
      operationId: 'developer_unknown.write',
      method: 'POST',
      audit: { kind: 'write', required: true },
      publicAccess: false,
      request: undefined,
    } as RouteDef;
    expect(() => assertDeveloperStepUpRegistry([...routes, fakeUnknown])).toThrow(
      /未分类开发者写操作/,
    );
  });

  it('缺码/错误格式不写业务数据且提交失败审计；错误码计数提交、限流与过期时钟', async () => {
    const admin = await seedVerifiedAdmin({ canCreate: true });
    const missingPhone = nextPhone();
    const missingReq = 'req-stepup-missing-' + randomUUID();
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-request-id': missingReq,
      },
      payload: { name: '缺码不写', phone: missingPhone },
    });
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(missing.body).not.toContain('缺码不写');
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [missingPhone])).rows,
    ).toHaveLength(0);
    const missingAudit = await auditRowsForRequest(missingReq);
    expect(missingAudit).toHaveLength(1);
    expect(missingAudit[0]).toMatchObject({
      action: 'api_integration.admin_account.create',
      result: 'fail',
      error_code: 'VALIDATION_FAILED',
      changes: null,
      actor_id: `platform:${admin.id}`,
    });

    for (const badHeader of ['12345', 'abcdef', '0000000', '']) {
      const bad = await app.inject({
        method: 'POST',
        url: '/api/v1/admin-accounts',
        headers: {
          origin: ORIGIN,
          cookie: admin.cookieHeader,
          'x-developer-totp': badHeader,
        },
        payload: { name: '错格式不写', phone: nextPhone() },
      });
      expect(bad.statusCode, badHeader).toBe(422);
      expect((bad.json() as { code: string }).code).toBe('VALIDATION_FAILED');
    }
    expect(
      (await test.database.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM admin_account WHERE phone=$1',
        [missingPhone],
      )).rows[0]?.n,
    ).toBe(0);

    const code = totpCode(admin.secret);
    const wrong = code === '000000' ? '111111' : '000000';
    const failureRequestIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const requestId = 'req-stepup-wrong-' + index + '-' + randomUUID();
      failureRequestIds.push(requestId);
      const failed = await app.inject({
        method: 'POST',
        url: '/api/v1/admin-accounts',
        headers: {
          origin: ORIGIN,
          cookie: admin.cookieHeader,
          'x-developer-totp': wrong,
          'x-request-id': requestId,
        },
        payload: { name: '错码不写', phone: nextPhone() },
      });
      expect(failed.statusCode, String(index)).toBe(401);
      expect((failed.json() as { code: string }).code).toBe('UNAUTHENTICATED');
      expect(failed.body).not.toContain(wrong);
      const audits = await auditRowsForRequest(requestId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'api_integration.admin_account.create',
        result: 'fail',
        error_code: 'UNAUTHENTICATED',
        changes: null,
        actor_id: `platform:${admin.id}`,
      });
      expect(JSON.stringify(audits)).not.toContain(wrong);
      expect(JSON.stringify(audits)).not.toContain('X-Developer-TOTP');
    }
    const state = await test.database.query<{
      failed_attempts: number;
      locked_until: Date | string | null;
    }>(
      'SELECT failed_attempts, locked_until FROM admin_mfa_state WHERE admin_account_id=$1',
      [admin.id],
    );
    expect(state.rows[0]?.failed_attempts).toBe(5);
    expect(state.rows[0]?.locked_until).not.toBeNull();
    expect(
      (await test.database.query(
        `SELECT 1 FROM admin_mfa_security_event WHERE admin_account_id=$1 AND category='login_failure_burst'`,
        [admin.id],
      )).rows,
    ).toHaveLength(1);

    const lockedReq = 'req-stepup-locked-' + randomUUID();
    const locked = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-developer-totp': code,
        'x-request-id': lockedReq,
      },
      payload: { name: '锁定不写', phone: nextPhone() },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    expect((await auditRowsForRequest(lockedReq))[0]).toMatchObject({
      action: 'api_integration.admin_account.create',
      result: 'fail',
      error_code: 'RATE_LIMITED',
      changes: null,
    });
    expect(
      (await test.database.query<{ failed_attempts: number }>(
        'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
        [admin.id],
      )).rows[0]?.failed_attempts,
    ).toBe(5);
    expect(
      (await test.database.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM admin_account WHERE name LIKE '锁定不写' OR name LIKE '错码不写' OR name LIKE '缺码不写'",
      )).rows[0]?.n,
    ).toBe(0);

    // 过期时钟窗口的码（当前时间前 2 步）同样拒绝并计数，不写业务数据。
    const clockAdmin = await seedVerifiedAdmin({ canCreate: true });
    const expiredCode = totpCode(clockAdmin.secret, Date.now() - 120_000);
    const expired = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: clockAdmin.cookieHeader,
        'x-developer-totp': expiredCode,
      },
      payload: { name: '过期码不写', phone: nextPhone() },
    });
    expect(expired.statusCode).toBe(401);
    expect(
      (await test.database.query<{ failed_attempts: number }>(
        'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
        [clockAdmin.id],
      )).rows[0]?.failed_attempts,
    ).toBe(1);
    expect(
      (await test.database.query("SELECT 1 FROM admin_account WHERE name='过期码不写'")).rows,
    ).toHaveLength(0);
  });

  it('成功写入消费当前时间步；同码重复/并发只成功一次；不同作用域不互借且不代替权限和强 If-Match 复核', async () => {
    const admin = await seedVerifiedAdmin({ canCreate: true, canUpdate: true });
    const code = totpCode(admin.secret);
    const createReq = 'req-stepup-create-' + randomUUID();
    const createdPhone = nextPhone();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-developer-totp': code,
        'x-request-id': createReq,
      },
      payload: { name: '成功创建', phone: createdPhone },
    });
    expect(created.statusCode, created.body).toBe(201);
    const createdId = (created.json() as { id: string }).id;
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE id=$1', [createdId])).rows,
    ).toHaveLength(1);
    const stateAfter = await test.database.query<{
      failed_attempts: number;
      last_used_step: string | number | null;
    }>(
      'SELECT failed_attempts, last_used_step FROM admin_mfa_state WHERE admin_account_id=$1',
      [admin.id],
    );
    expect(stateAfter.rows[0]?.failed_attempts).toBe(0);
    expect(Number(stateAfter.rows[0]?.last_used_step)).toBe(
      Math.floor(Date.now() / 1000 / 30),
    );
    const successAudits = await auditRowsForRequest(createReq);
    expect(successAudits.some((row) => row.result === 'success')).toBe(true);
    expect(JSON.stringify(successAudits)).not.toContain(code);

    // 同时间步同一操作重复使用同一码：失败计数/审计提交，不产生第二份业务数据。
    const replayPhone = nextPhone();
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-developer-totp': code,
      },
      payload: { name: '重放不写', phone: replayPhone },
    });
    expect(replay.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [replayPhone])).rows,
    ).toHaveLength(0);
    expect(
      (await test.database.query<{ failed_attempts: number }>(
        'SELECT failed_attempts FROM admin_mfa_state WHERE admin_account_id=$1',
        [admin.id],
      )).rows[0]?.failed_attempts,
    ).toBe(1);

    // 不同作用域不互借：同一时间步的码不能从 create 借到 update 写入。
    const target = await insertAdminAccount({ name: '待停用', status: 'active' });
    const crossScope = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${target.id}`,
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-developer-totp': code,
        'if-match': '"1"',
      },
      payload: { status: 'disabled' },
    });
    expect(crossScope.statusCode).toBe(401);
    expect(
      (await test.database.query<{ status: string; version: number }>(
        'SELECT status, version FROM admin_account WHERE id=$1',
        [target.id],
      )).rows[0],
    ).toEqual({ status: 'active', version: 1 });

    // 过期 If-Match：有效动态码通过二次确认后，业务强版本冲突仍 409 且不写数据。
    const staleCode = totpCode(admin.secret, await nextTotpTimestamp(test.database, admin.id));
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${target.id}`,
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-developer-totp': staleCode,
        'if-match': '"9"',
      },
      payload: { status: 'disabled' },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { code: string }).code).toBe('VERSION_CONFLICT');
    expect(
      (await test.database.query<{ status: string; version: number }>(
        'SELECT status, version FROM admin_account WHERE id=$1',
        [target.id],
      )).rows[0],
    ).toEqual({ status: 'active', version: 1 });

    // 撤权后旧会话被撤销，即使原动态码仍有效也不能写入。
    const revokedAdmin = await seedVerifiedAdmin({ canCreate: true });
    const revokedCode = totpCode(revokedAdmin.secret);
    await test.database.query('UPDATE admin_account SET can_create=false WHERE id=$1', [
      revokedAdmin.id,
    ]);
    const revoked = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: revokedAdmin.cookieHeader,
        'x-developer-totp': revokedCode,
      },
      payload: { name: '撤权不写', phone: nextPhone() },
    });
    expect(revoked.statusCode).toBe(401);
    expect(
      (await test.database.query("SELECT 1 FROM admin_account WHERE name='撤权不写'")).rows,
    ).toHaveLength(0);

    // 无目标 scope 但动态码有效：权限判断仍由业务执行并 403，不写数据。
    const noScope = await seedVerifiedAdmin({ canCreate: true, canUpdate: false });
    const noScopeCode = totpCode(noScope.secret);
    const noScopeTarget = await insertAdminAccount({ name: '无权限目标' });
    const forbidden = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${noScopeTarget.id}`,
      headers: {
        origin: ORIGIN,
        cookie: noScope.cookieHeader,
        'x-developer-totp': noScopeCode,
        'if-match': '"1"',
      },
      payload: { status: 'disabled' },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(
      (await test.database.query<{ status: string; version: number }>(
        'SELECT status, version FROM admin_account WHERE id=$1',
        [noScopeTarget.id],
      )).rows[0],
    ).toEqual({ status: 'active', version: 1 });

    // 停用账号撤销会话：有效动态码也不能写入。
    const disabledAdmin = await seedVerifiedAdmin({ canCreate: true });
    const disabledCode = totpCode(disabledAdmin.secret);
    await test.database.query("UPDATE admin_account SET status='disabled' WHERE id=$1", [
      disabledAdmin.id,
    ]);
    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: disabledAdmin.cookieHeader,
        'x-developer-totp': disabledCode,
      },
      payload: { name: '停用不写', phone: nextPhone() },
    });
    expect(disabled.statusCode).toBe(401);
    expect(
      (await test.database.query("SELECT 1 FROM admin_account WHERE name='停用不写'")).rows,
    ).toHaveLength(0);

    // 最新绑定版本不匹配（旧密文/旧绑定版本）：事务内核实失败，不写业务数据。
    const bindingAdmin = await seedVerifiedAdmin({ canCreate: true });
    const bindingCode = totpCode(bindingAdmin.secret);
    await test.database.query(
      'UPDATE admin_mfa_state SET totp_binding_version=2 WHERE admin_account_id=$1',
      [bindingAdmin.id],
    );
    const bindingMismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: bindingAdmin.cookieHeader,
        'x-developer-totp': bindingCode,
      },
      payload: { name: '绑定版本不写', phone: nextPhone() },
    });
    expect(bindingMismatch.statusCode).toBe(401);
    expect(
      (await test.database.query("SELECT 1 FROM admin_account WHERE name='绑定版本不写'")).rows,
    ).toHaveLength(0);

    // 凭据版本变化后旧会话无效，不写业务数据。
    const versionAdmin = await seedVerifiedAdmin({ canCreate: true });
    const versionCode = totpCode(versionAdmin.secret);
    await test.database.query(
      'UPDATE admin_mfa_state SET credential_version=2 WHERE admin_account_id=$1',
      [versionAdmin.id],
    );
    const staleCredential = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: versionAdmin.cookieHeader,
        'x-developer-totp': versionCode,
      },
      payload: { name: '凭据版本不写', phone: nextPhone() },
    });
    expect(staleCredential.statusCode).toBe(401);
    expect(
      (await test.database.query("SELECT 1 FROM admin_account WHERE name='凭据版本不写'")).rows,
    ).toHaveLength(0);

    // 并发同一动态码：仅一次成功写入，另一次被原子消费拒绝。
    const concurrentAdmin = await seedVerifiedAdmin({ canCreate: true });
    const concurrentCode = totpCode(concurrentAdmin.secret);
    const concurrentPhones = [nextPhone(), nextPhone()];
    const replies = await Promise.all(
      concurrentPhones.map((phone, index) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/admin-accounts',
          headers: {
            origin: ORIGIN,
            cookie: concurrentAdmin.cookieHeader,
            'x-developer-totp': concurrentCode,
          },
          payload: { name: `并发送达${index}`, phone },
        }),
      ),
    );
    expect(replies.map((reply) => reply.statusCode).sort()).toEqual([201, 401]);
    const concurrentCreated = await test.database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_account WHERE phone = ANY($1::text[])',
      [concurrentPhones],
    );
    expect(concurrentCreated.rows[0]?.n).toBe(1);
  });

  it('登录验证码与恢复码换批时间步不能借给敏感写；成功写入后不能转授复用', async () => {
    // 完整密码+绑定流程：enrollment verify 消费当前时间步，ack 后立即拿同一码做敏感写必须失败。
    const account = await insertAdminAccount({ canCreate: true });
    await resetDeveloperPassword(test.database, {
      adminAccountId: account.id,
      password: TEMP_PASSWORD,
      ttlMinutes: 30,
    });
    const client = createMfaTestClient(app, ORIGIN);
    const login = await client.post('/password/login', {
      phone: account.phone,
      password: TEMP_PASSWORD,
    });
    expect(login.statusCode, login.body).toBe(200);
    expect(login.json()).toEqual({ status: 'password_change_required' });
    const changed = await client.post('/password/change', { newPassword: FINAL_PASSWORD });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json()).toEqual({ status: 'enrollment_required' });
    const setup = await client.post('/mfa/setup', {});
    expect(setup.statusCode, setup.body).toBe(200);
    const { secret } = setup.json() as { secret: string };
    const loginCode = totpCode(secret);
    const verify = await client.post('/mfa/verify', { code: loginCode });
    expect(verify.statusCode, verify.body).toBe(200);
    expect(verify.json()).toMatchObject({ status: 'enrollment_ack_required' });
    const ack = await client.post('/mfa/ack', { confirmed: true });
    expect(ack.statusCode, ack.body).toBe(200);
    const cookie = jarCookieHeader(client.jar);
    expect(cookie).toContain(ADMIN_SESSION_COOKIE_NAME);
    const reusePhone = nextPhone();
    const loginReuse = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-developer-totp': loginCode,
      },
      payload: { name: '登录码不借用', phone: reusePhone },
    });
    expect(loginReuse.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [reusePhone])).rows,
    ).toHaveLength(0);
    const nextCode = totpCode(secret, await nextTotpTimestamp(test.database, account.id));
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-developer-totp': nextCode,
      },
      payload: { name: '新时间步可写', phone: nextPhone() },
    });
    expect(created.statusCode, created.body).toBe(201);

    // 恢复码换批（regenerate）消费时间步后，同一码不能用于敏感写。
    const regenAdmin = await seedVerifiedAdmin({
      canCreate: true,
      password: FINAL_PASSWORD,
    });
    const regenCode = totpCode(regenAdmin.secret);
    const regenerated = await app.inject({
      method: 'POST',
      url: '/api/v1/developer/auth/mfa/regenerate',
      headers: { origin: ORIGIN, cookie: regenAdmin.cookieHeader },
      payload: { password: FINAL_PASSWORD, code: regenCode },
    });
    expect(regenerated.statusCode, regenerated.body).toBe(200);
    expect((regenerated.json() as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(10);
    const regenReusePhone = nextPhone();
    const regenReuse = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: regenAdmin.cookieHeader,
        'x-developer-totp': regenCode,
      },
      payload: { name: '换码不借用', phone: regenReusePhone },
    });
    expect(regenReuse.statusCode).toBe(401);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [regenReusePhone]))
        .rows,
    ).toHaveLength(0);
    const regenNextCode = totpCode(
      regenAdmin.secret,
      await nextTotpTimestamp(test.database, regenAdmin.id),
    );
    const regenWrite = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: regenAdmin.cookieHeader,
        'x-developer-totp': regenNextCode,
      },
      payload: { name: '换码后新步可写', phone: nextPhone() },
    });
    expect(regenWrite.statusCode, regenWrite.body).toBe(201);

    // 成功写一次后，同一响应/会话不产生可转授票据：无头再次写仍拒绝。
    const ticketlessPhone = nextPhone();
    const withoutHeader = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: { origin: ORIGIN, cookie: regenAdmin.cookieHeader },
      payload: { name: '无票据不写', phone: ticketlessPhone },
    });
    expect(withoutHeader.statusCode).toBe(422);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [ticketlessPhone]))
        .rows,
    ).toHaveLength(0);
  });

  it('业务审计失败时整笔回滚不写业务数据，故障排除后用新时间步可成功重试', async () => {
    const admin = await seedVerifiedAdmin({ canCreate: true });
    const code = totpCode(admin.secret);
    const requestId = 'req-stepup-audit-fail-' + randomUUID();
    const failedPhone = nextPhone();
    await test.database.exec(`
      CREATE OR REPLACE FUNCTION public._test_fail_stepup_business_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'api_integration.admin_account.create' THEN
          RAISE EXCEPTION 'AUDIT_FAIL';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER _test_fail_stepup_business_audit_trg BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public._test_fail_stepup_business_audit();
    `);
    try {
      const failed = await app.inject({
        method: 'POST',
        url: '/api/v1/admin-accounts',
        headers: {
          origin: ORIGIN,
          cookie: admin.cookieHeader,
          'x-developer-totp': code,
          'x-request-id': requestId,
        },
        payload: { name: '审计失败不写', phone: failedPhone },
      });
      expect(failed.statusCode).toBe(500);
      expect((failed.json() as { code: string }).code).toBe('INTERNAL_ERROR');
      expect(failed.body).not.toContain(code);
      expect(
        (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [failedPhone]))
          .rows,
      ).toHaveLength(0);
      expect((await auditRowsForRequest(requestId)).some((row) => row.result === 'success')).toBe(
        false,
      );
    } finally {
      await test.database.exec(`
        DROP TRIGGER IF EXISTS _test_fail_stepup_business_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_stepup_business_audit();
      `);
    }
    const retryPhone = nextPhone();
    const retryCode = totpCode(
      admin.secret,
      await nextTotpTimestamp(test.database, admin.id),
    );
    const retry = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: {
        origin: ORIGIN,
        cookie: admin.cookieHeader,
        'x-developer-totp': retryCode,
      },
      payload: { name: '故障排除重试', phone: retryPhone },
    });
    expect(retry.statusCode, retry.body).toBe(201);
    expect(
      (await test.database.query('SELECT 1 FROM admin_account WHERE phone=$1', [retryPhone])).rows,
    ).toHaveLength(1);
  });
});

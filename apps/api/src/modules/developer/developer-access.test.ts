import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DELEGATABLE_DEVELOPER_PERMISSIONS,
  type DelegatableDeveloperPermission,
} from '@qingdan/contracts';
import { buildApp } from '../../app.js';
import { testConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { REQUIRED_MIGRATIONS } from '../../platform/db/schema-guard.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { hashLoginCode } from '../platform/usecases/send-code.js';
import { developerScopes, setAdminAccountStatus } from './accounts.js';
import { changeScopeGrant, parseOperatorCommand } from './accounts-ops.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  completeDeveloperPasswordEnrollment,
  cookiePairOf,
  createMfaTestKeyRing,
  totpCode,
} from './mfa-test-helpers.js';
import { generateTotpSecret } from './mfa-factors.js';

/**
 * #659 第二阶段：运维授权独立域 developer_access、预置停用子账号逐项授权与独立启用。
 *
 * 真实 PGlite + Fastify HTTP + 数据库函数：
 * - 仅预置停用子账号（provisioned_kind='sub'）在管理范围内；主账号/本人/primary/既有普通账号不可改；
 * - 权限 PATCH 需 developer_access.update、强 If-Match、完整 7 项白名单、不得转授自己未拥有权限、
 *   逐项平台审计、不泄露 PII、修改后保持停用并撤销目标旧会话；
 * - 预置子账号启停同时要求 api_integration.update 与 developer_access.update；空权限集禁止启用；
 *   必须先授权、再单独启用；启用不复活旧会话；
 * - 既有默认只读账号与旧普通账号保持兼容；
 * - D111 业务只读不因任何名册权限自动获得；员工权限面不出现 developer_access。
 */

const ORIGIN = 'https://admin.example';
const MFA_RING = createMfaTestKeyRing();
const CONFIG = testConfig({
  nodeEnv: 'test',
  publicBaseUrl: ORIGIN,
  developerPasswordLoginEnabled: true,
  developerMfaKeyRing: MFA_RING,
  developerMfaKeyFile: 'synthetic-test-key-file',
  developerMfaKeyStatus: 'ready',
});
const MIGRATION = '20261229000100_developer_access_control.sql';

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;
const accountTotpSecrets = new Map<string, string>();
const sessionAccountByCookie = new Map<string, string>();

interface Account {
  id: string;
  phone: string;
  name: string;
}

interface AccountSpec {
  status?: 'active' | 'disabled';
  provisioned?: 'main' | 'sub' | null;
  perms?: readonly DelegatableDeveloperPermission[];
  canReadAccess?: boolean;
  canUpdateAccess?: boolean;
  name?: string;
}

const PERMISSION_COLUMNS: Record<DelegatableDeveloperPermission, string> = {
  'api_integration.create': 'can_create',
  'api_integration.update': 'can_update',
  'developer_customer_accounts.read': 'can_read_customer_accounts',
  'developer_customer_accounts.create': 'can_create_customer_accounts',
  'developer_customer_accounts.update': 'can_update_customer_accounts',
  'developer_tenants.create': 'can_create_tenants',
  'developer_tenants.update': 'can_update_tenants',
};

function nextPhone(): string {
  phoneSeq += 1;
  return '137' + String(50000000 + phoneSeq).padStart(8, '0');
}

async function insertAccount(spec: AccountSpec = {}): Promise<Account> {
  const id = randomUUID();
  const phone = nextPhone();
  const name = spec.name ?? '合成运维';
  const perms = new Set(spec.perms ?? []);
  const col = (key: DelegatableDeveloperPermission) => perms.has(key);
  await test.database.query(
    `INSERT INTO admin_account
       (id, name, phone, status, provisioned_kind,
        can_create, can_update, can_read_customer_accounts, can_create_customer_accounts,
        can_update_customer_accounts, can_create_tenants, can_update_tenants,
        can_read_developer_access, can_update_developer_access)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id,
      name,
      phone,
      spec.status ?? 'active',
      spec.provisioned ?? null,
      col('api_integration.create'),
      col('api_integration.update'),
      col('developer_customer_accounts.read'),
      col('developer_customer_accounts.create'),
      col('developer_customer_accounts.update'),
      col('developer_tenants.create'),
      col('developer_tenants.update'),
      spec.canReadAccess ?? false,
      spec.canUpdateAccess ?? false,
    ],
  );
  return { id, phone, name };
}

async function createAccountSession(
  accountId: string,
): Promise<{ sessionId: string; cookie: string }> {
  const token = randomBytes(32).toString('hex');
  let secret = accountTotpSecrets.get(accountId);
  if (!secret) {
    secret = generateTotpSecret();
    accountTotpSecrets.set(accountId, secret);
    const ciphertext = MFA_RING.encryptSecret(secret, { accountId, version: 1 });
    await test.database.query(
      `INSERT INTO admin_mfa_state
         (admin_account_id, credential_version, totp_secret_ciphertext, totp_key_version,
          totp_binding_version, totp_enabled_at)
       VALUES ($1, 1, $2, 1, 1, now())
       ON CONFLICT (admin_account_id) DO NOTHING`,
      [accountId, ciphertext],
    );
  }
  const state = await test.database.query<{ credential_version: number }>(
    'SELECT credential_version FROM admin_mfa_state WHERE admin_account_id=$1',
    [accountId],
  );
  const credentialVersion = Number(state.rows[0]?.credential_version ?? 1);
  const sessionId = randomUUID();
  await test.database.query(
    `INSERT INTO admin_session
       (id, account_id, token_hash, expires_at, mfa_verified_at, mfa_credential_version, last_activity_at)
     VALUES ($1, $2, $3, now() + interval '1 hour', now(), $4, now())`,
    [sessionId, accountId, hashSessionToken(token), credentialVersion],
  );
  const cookie = 'qingdan_admin_session=' + token;
  sessionAccountByCookie.set(cookie, accountId);
  return { sessionId, cookie };
}

async function sessionCookie(accountId: string): Promise<string> {
  return (await createAccountSession(accountId)).cookie;
}

async function asRole<T>(role: 'qingdan_app' | 'qingdan_tenant_writer', fn: () => Promise<T>): Promise<T> {
  await test.database.query(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await test.database.query('RESET ROLE');
  }
}

async function mainAccount(overrides: Partial<AccountSpec> = {}): Promise<Account> {
  return insertAccount({
    provisioned: 'main',
    status: 'active',
    perms: [...DELEGATABLE_DEVELOPER_PERMISSIONS],
    canReadAccess: true,
    canUpdateAccess: true,
    name: '主账号',
    ...overrides,
  });
}

async function subAccount(overrides: Partial<AccountSpec> = {}): Promise<Account> {
  return insertAccount({
    provisioned: 'sub',
    status: 'disabled',
    perms: [],
    name: '子账号',
    ...overrides,
  });
}

async function legacyMaintainer(
  perms: readonly DelegatableDeveloperPermission[] = ['api_integration.update'],
): Promise<Account> {
  return insertAccount({ provisioned: null, status: 'active', perms, name: '旧维护者' });
}

async function api(
  method: 'GET' | 'PATCH' | 'POST',
  url: string,
  options: { cookie?: string; etag?: string; payload?: unknown; origin?: string } = {},
) {
  const headers: Record<string, string> = {
    origin: options.origin ?? ORIGIN,
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.etag ? { 'if-match': options.etag } : {}),
  };
  if (method !== 'GET' && options.cookie) {
    const accountId = sessionAccountByCookie.get(options.cookie);
    const secret = accountId ? accountTotpSecrets.get(accountId) : undefined;
    if (accountId && secret) {
      // 现有权限/审计/并发写用例在同一 30 秒窗口内连续多次写入：测试夹具模拟新时间步，
      // 4B 的同码防重放/并发消费由 developer-mfa-step-up.test.ts 独立严格验证。
      await test.database.query(
        'UPDATE admin_mfa_state SET last_used_step = NULL WHERE admin_account_id = $1',
        [accountId],
      );
      headers['x-developer-totp'] = totpCode(secret);
    }
  }
  return app.inject({
    method,
    url,
    headers,
    ...(options.payload !== undefined ? { payload: options.payload as never } : {}),
  });
}

async function getPermissions(cookie: string, id: string) {
  return api('GET', `/api/v1/admin-accounts/${id}/permissions`, { cookie });
}

async function patchPermissions(
  cookie: string,
  id: string,
  permissions: readonly string[],
  etag?: string,
) {
  return api('PATCH', `/api/v1/admin-accounts/${id}/permissions`, {
    cookie,
    etag,
    payload: { permissions },
  });
}

async function patchStatus(cookie: string, id: string, status: 'active' | 'disabled', etag?: string) {
  return api('PATCH', `/api/v1/admin-accounts/${id}`, {
    cookie,
    etag,
    payload: { status },
  });
}

async function resetAdminState(): Promise<void> {
  accountTotpSecrets.clear();
  sessionAccountByCookie.clear();
  await test.database.query('DELETE FROM developer_read_selection');
  await test.database.query('DELETE FROM admin_session');
  await test.database.query('DELETE FROM admin_password');
  await test.database.query('DELETE FROM admin_login_code');
  await test.database.query('DELETE FROM developer_read_primary');
  await test.database.query('DELETE FROM admin_account');
  await test.database.query('DELETE FROM developer_dual_identity_grant');
  await test.database.query("DELETE FROM developer_phone_claim WHERE domain = 'developer'");
}

async function auditRowsFor(
  objectId: string,
  action?: string,
): Promise<Array<{ action: string; result: string; error_code: string | null; changes: string | null; actor_id: string }>> {
  return (
    await test.database.query<{
      action: string;
      result: string;
      error_code: string | null;
      changes: string | null;
      actor_id: string;
    }>(
      `SELECT action, result, error_code, changes::text AS changes, actor_id
         FROM audit_log WHERE object_id = $1
        ORDER BY occurred_at, id`,
      [objectId],
    )
  ).rows.filter((row) => (action ? row.action === action : true));
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = buildApp({ config: CONFIG, database: test.database, tenantWriteDatabase: test.database });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await test?.database.close();
});

beforeEach(async () => {
  await resetAdminState();
});

describe('developer_access 权限派生、受控授予与最小权限边界', () => {
  it('新域只由独立列派生；既有账号保持默认只读；不派生业务只读或员工权限', () => {
    const legacy = developerScopes({
      can_create: false,
      can_update: false,
      can_read_customer_accounts: false,
      can_create_customer_accounts: false,
      can_update_customer_accounts: false,
      can_create_tenants: false,
      can_update_tenants: false,
      can_read_developer_access: false,
      can_update_developer_access: false,
    });
    expect(legacy).toEqual([{ domain: 'api_integration', actions: ['read'] }]);

    const all = developerScopes({
      can_create: true,
      can_update: true,
      can_read_customer_accounts: true,
      can_create_customer_accounts: true,
      can_update_customer_accounts: true,
      can_create_tenants: true,
      can_update_tenants: true,
      can_read_developer_access: true,
      can_update_developer_access: true,
    });
    const flat = all.flatMap((entry) => entry.actions.map((action) => `${entry.domain}.${action}`));
    expect(flat).toContain('developer_access.read');
    expect(flat).toContain('developer_access.update');
    expect(flat).not.toContain('developer_business.read');
    expect(flat.some((scope) => scope.startsWith('employee.'))).toBe(false);

    const accessOnly = developerScopes({
      can_create: false,
      can_update: false,
      can_read_customer_accounts: false,
      can_create_customer_accounts: false,
      can_update_customer_accounts: false,
      can_create_tenants: false,
      can_update_tenants: false,
      can_read_developer_access: true,
      can_update_developer_access: true,
    });
    expect(accessOnly).toEqual([
      { domain: 'api_integration', actions: ['read'] },
      { domain: 'developer_access', actions: ['read', 'update'] },
    ]);
  });

  it('受控 CLI grant-scope 支持 developer_access.read/update；拒绝业务只读与员工权限；应用角色不能直写授权列', async () => {
    expect(
      parseOperatorCommand(
        JSON.stringify({ op: 'grant-scope', id: randomUUID(), scope: 'developer_access.read', granted: true }),
      ),
    ).toMatchObject({ scope: 'developer_access.read' });
    expect(
      parseOperatorCommand(
        JSON.stringify({ op: 'grant-scope', id: randomUUID(), scope: 'developer_access.update', granted: true }),
      ),
    ).toMatchObject({ scope: 'developer_access.update' });
    for (const scope of ['developer_business.read', 'employee.update', 'api_integration.read']) {
      expect(() =>
        parseOperatorCommand(
          JSON.stringify({ op: 'grant-scope', id: randomUUID(), scope, granted: true }),
        ),
      ).toThrow(/运维命令不合法/);
    }

    const target = await legacyMaintainer([]);
    await changeScopeGrant(test.database, target.id, 'developer_access.read', true);
    await changeScopeGrant(test.database, target.id, 'developer_access.update', true);
    const row = (
      await test.database.query<{ r: boolean; u: boolean }>(
        'SELECT can_read_developer_access AS r, can_update_developer_access AS u FROM admin_account WHERE id=$1',
        [target.id],
      )
    ).rows[0];
    expect(row).toEqual({ r: true, u: true });

    await test.database.query('SET ROLE qingdan_app');
    try {
      const privileges = (
        await test.database.query<{ r: boolean; u: boolean; execFn: boolean }>(
          `SELECT has_column_privilege(current_user,'admin_account','can_read_developer_access','UPDATE') AS r,
                  has_column_privilege(current_user,'admin_account','can_update_developer_access','UPDATE') AS u,
                  has_function_privilege(current_user,'developer_set_account_permissions(uuid,uuid,uuid,text[],integer,text,text)','EXECUTE') AS "execFn"`,
        )
      ).rows[0];
      expect(privileges).toEqual({ r: false, u: false, execFn: false });
      await expect(
        test.database.query('UPDATE admin_account SET can_read_developer_access=true WHERE id=$1', [target.id]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await test.database.query('RESET ROLE');
    }

    // 数据库级兜底：空显式权限的预置子账号即使直写 status 也不能启用（基础 read 不计入）。
    const emptySub = await subAccount();
    await test.database.query('SET ROLE qingdan_app');
    try {
      await expect(
        test.database.query("UPDATE admin_account SET status='active', version=version+1 WHERE id=$1", [
          emptySub.id,
        ]),
      ).rejects.toMatchObject({ code: 'P6006' });
    } finally {
      await test.database.query('RESET ROLE');
    }

    await test.database.query('SET ROLE qingdan_tenant_writer');
    try {
      await expect(
        test.database.query('UPDATE admin_account SET can_update=true WHERE id=$1', [target.id]),
      ).rejects.toMatchObject({ code: '42501' });
      const grants = (
        await test.database.query<{ fn: boolean }>(
          `SELECT has_function_privilege(current_user,'developer_set_account_permissions(uuid,uuid,uuid,text[],integer,text,text)','EXECUTE') AS fn`,
        )
      ).rows[0];
      expect(grants).toEqual({ fn: true });
    } finally {
      await test.database.query('RESET ROLE');
    }
    expect(REQUIRED_MIGRATIONS).toContain(MIGRATION);
  });
});

describe('运维权限读取（GET /admin-accounts/{id}/permissions）', () => {
  it('持 developer_access.read 可读预置子账号的最小权限快照，回 ETag、不泄露姓名手机号并记敏感读审计', async () => {
    const main = await mainAccount({ name: '主账号甲' });
    const sub = await subAccount({ name: '子账号甲' });
    const cookie = await sessionCookie(main.id);

    const res = await getPermissions(cookie, sub.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 1,
      permissions: [],
      canIssueEmployeePassword: false,
    });
    expect(res.headers.etag).toBe('"1"');
    expect(res.body).not.toContain(sub.phone);
    expect(res.body).not.toContain(sub.name);
    expect(res.body).not.toContain(main.phone);
    expect(res.body).not.toContain(main.name);

    // 只读访问权即可读取（无需名册 update 或 access.update）。
    const reader = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: [],
      canReadAccess: true,
      canUpdateAccess: false,
    });
    expect((await getPermissions(await sessionCookie(reader.id), sub.id)).statusCode).toBe(200);

    // 没有 read 授权的旧维护者拒绝。
    const old = await legacyMaintainer();
    expect((await getPermissions(await sessionCookie(old.id), sub.id)).statusCode).toBe(403);

    const audits = await auditRowsFor(
      sub.id,
      'developer_access.account.permissions.read',
    );
    expect(audits).toHaveLength(3);
    const successAudits = audits.filter((row) => row.result === 'success');
    expect(successAudits).toHaveLength(2);
    for (const audit of successAudits) {
      expect(audit.result).toBe('success');
      expect(audit.changes).toContain('"version"');
      expect(audit.changes).not.toContain(sub.phone);
      expect(audit.changes).not.toContain(sub.name);
    }
    const denied = audits.find((row) => row.result === 'fail');
    expect(denied).toMatchObject({ error_code: 'FORBIDDEN', changes: null });
  });

  it('GET 只管理预置子账号：既有普通账号与预置主账号不可读；不存在 404', async () => {
    const main = await mainAccount();
    const legacy = await legacyMaintainer();
    const cookie = await sessionCookie(main.id);
    expect((await getPermissions(cookie, legacy.id)).statusCode).toBe(403);
    expect((await getPermissions(cookie, main.id)).statusCode).toBe(403);
    expect((await getPermissions(cookie, randomUUID())).statusCode).toBe(404);

    // 允许读取其他启用中的预置子账号当前权限快照。
    const activeSub = await subAccount({
      status: 'active',
      perms: ['developer_tenants.create'],
    });
    const res = await getPermissions(cookie, activeSub.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().permissions).toEqual(['developer_tenants.create']);

    // 本人即使标记为 sub 且持有访问权，也不能读取自身权限快照。
    const selfReader = await subAccount({
      status: 'active',
      canReadAccess: true,
      canUpdateAccess: false,
    });
    const selfRes = await getPermissions(await sessionCookie(selfReader.id), selfReader.id);
    expect(selfRes.statusCode).toBe(403);
    expect((selfRes.json() as { code: string }).code).toBe('FORBIDDEN');

    // developer_read_primary 即使标记为 sub 也不能被当作普通授权目标读取。
    const primarySub = await subAccount();
    await test.database.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [
      primarySub.id,
    ]);
    const primaryRes = await getPermissions(cookie, primarySub.id);
    expect(primaryRes.statusCode).toBe(403);
    expect((primaryRes.json() as { code: string }).code).toBe('FORBIDDEN');
  });
});

describe('运维权限修改（PATCH /admin-accounts/{id}/permissions）与强版本', () => {
  it('完整权限集写入、规范顺序、保持停用、撤销目标旧会话、逐项脱敏审计', async () => {
    const main = await mainAccount();
    const sub = await subAccount();
    const cookie = await sessionCookie(main.id);
    // 目标已有旧会话：权限变化必须全部撤销。
    await sessionCookie(sub.id);

    const res = await patchPermissions(
      cookie,
      sub.id,
      ['developer_customer_accounts.read', 'api_integration.create'],
      '"1"',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 2,
      permissions: ['api_integration.create', 'developer_customer_accounts.read'],
      canIssueEmployeePassword: false,
    });
    expect(res.headers.etag).toBe('"2"');
    expect(res.body).not.toContain(sub.phone);
    expect(res.body).not.toContain(sub.name);

    const row = (
      await test.database.query<{
        status: string;
        version: number;
        can_create: boolean;
        can_read_customer_accounts: boolean;
        can_update: boolean;
      }>(
        `SELECT status, version, can_create, can_read_customer_accounts, can_update
           FROM admin_account WHERE id=$1`,
        [sub.id],
      )
    ).rows[0];
    expect(row).toEqual({
      status: 'disabled',
      version: 2,
      can_create: true,
      can_read_customer_accounts: true,
      can_update: false,
    });
    expect(
      (
        await test.database.query(
          'SELECT 1 FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL',
          [sub.id],
        )
      ).rows,
    ).toHaveLength(0);

    const audits = await auditRowsFor(sub.id, 'developer_access.account.permissions.update');
    expect(audits).toHaveLength(2);
    expect(audits.map((row) => row.changes).join('\n')).toContain('api_integration.create');
    expect(audits.map((row) => row.changes).join('\n')).toContain(
      'developer_customer_accounts.read',
    );
    for (const audit of audits) {
      expect(audit.result).toBe('success');
      expect(audit.actor_id).toBe('platform:' + main.id);
      expect(audit.changes).not.toContain(sub.phone);
      expect(audit.changes).not.toContain(sub.name);
      expect(audit.changes).not.toContain(main.phone);
    }

    // 同集合重复提交是幂等 no-op：不涨版本、不重复撤销、仍记成功审计。
    const unchanged = await patchPermissions(
      cookie,
      sub.id,
      ['developer_customer_accounts.read', 'api_integration.create'],
      '"2"',
    );
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.json().version).toBe(2);
    expect(unchanged.headers.etag).toBe('"2"');

    // 清空七项显式权限是允许的撤权，但保持停用。
    const revoked = await patchPermissions(cookie, sub.id, [], '"2"');
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 3,
      permissions: [],
      canIssueEmployeePassword: false,
    });
    const deltas = (await auditRowsFor(sub.id, 'developer_access.account.permissions.update'))
      .filter((row) => row.result === 'success')
      .map((row) => row.changes ?? '')
      .join('\n');
    expect(deltas).toMatch(/"granted":\s*false/);
    expect(deltas).toContain('api_integration.create');
  });

  it('缺 If-Match 428、格式/过期版本 409、白名单外/重复/多余字段 422，均不修改目标', async () => {
    const main = await mainAccount();
    const sub = await subAccount();
    const cookie = await sessionCookie(main.id);
    expect((await patchPermissions(cookie, sub.id, ['developer_tenants.create'])).statusCode).toBe(428);
    expect((await patchPermissions(cookie, sub.id, ['developer_tenants.create'], 'W/"1"')).statusCode).toBe(409);
    expect((await patchPermissions(cookie, sub.id, ['developer_tenants.create'], '"9"')).statusCode).toBe(409);

    for (const payload of [
      { permissions: ['developer_access.update'] },
      { permissions: ['developer_access.read'] },
      { permissions: ['developer_business.read'] },
      { permissions: ['developer_employee_login.read'] },
      { permissions: ['developer_employee_password.update'] },
      { permissions: ['api_integration.read'] },
      { permissions: ['employee.update'] },
      { permissions: ['developer_tenants.create', 'developer_tenants.create'] },
      { permissions: ['developer_tenants.create'], status: 'active' },
    ]) {
      const res = await api('PATCH', `/api/v1/admin-accounts/${sub.id}/permissions`, {
        cookie,
        etag: '"1"',
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(422);
    }
    const row = (
      await test.database.query('SELECT version, status FROM admin_account WHERE id=$1', [sub.id])
    ).rows[0];
    expect(row).toEqual({ version: 1, status: 'disabled' });
  });

  it('不得转授操作者自己没有的权限；不能改本人/主账号/primary/既有普通账号/启用中子账号', async () => {
    const main = await mainAccount();
    const mainCookie = await sessionCookie(main.id);
    const sub = await subAccount();

    // 仅有部分权限与 access.update 的维护者越权转授自己不拥有的 api_integration.create。
    const limited = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: ['developer_customer_accounts.create'],
      canUpdateAccess: true,
    });
    const limitedCookie = await sessionCookie(limited.id);
    const over = await patchPermissions(limitedCookie, sub.id, ['api_integration.create'], '"1"');
    expect(over.statusCode).toBe(403);
    expect((over.json() as { code: string }).code).toBe('FORBIDDEN');
    const failedAudit = await auditRowsFor(
      sub.id,
      'developer_access.account.permissions.update',
    );
    expect(failedAudit).toHaveLength(1);
    expect(failedAudit[0]).toMatchObject({
      result: 'fail',
      error_code: 'FORBIDDEN',
      changes: null,
      actor_id: 'platform:' + limited.id,
    });
    expect((await test.database.query('SELECT version FROM admin_account WHERE id=$1', [sub.id])).rows).toEqual([
      { version: 1 },
    ]);

    // 自己拥有的子集可以委派。
    const ok = await patchPermissions(
      limitedCookie,
      sub.id,
      ['developer_customer_accounts.create'],
      '"1"',
    );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().permissions).toEqual(['developer_customer_accounts.create']);

    // 仅有 access.read 的账号不能改。
    const reader = await insertAccount({ provisioned: null, status: 'active', canReadAccess: true });
    expect(
      (await patchPermissions(await sessionCookie(reader.id), sub.id, [], '"2"')).statusCode,
    ).toBe(403);

    // 本人（即使是预置子账号）不可改自身权限。
    const selfSub = await subAccount({
      status: 'active',
      perms: ['developer_customer_accounts.read'],
      canUpdateAccess: true,
    });
    const selfCookie = await sessionCookie(selfSub.id);
    expect((await patchPermissions(selfCookie, selfSub.id, [], '"1"')).statusCode).toBe(403);
    // 自身已停用子账号无法建立有效会话，同样不能改自身权限。
    const selfDisabledSub = await subAccount({
      status: 'disabled',
      canReadAccess: true,
      canUpdateAccess: true,
    });
    expect(
      (await patchPermissions(await sessionCookie(selfDisabledSub.id), selfDisabledSub.id, [], '"1"'))
        .statusCode,
    ).toBe(401);

    // 预置主账号与既有普通账号不可改。
    const legacy = await legacyMaintainer();
    expect((await patchPermissions(mainCookie, main.id, [], '"1"')).statusCode).toBe(403);
    expect((await patchPermissions(mainCookie, legacy.id, [], '"1"')).statusCode).toBe(403);

    // developer_read_primary 账号即使被标记为子账号也不可改。
    const primarySub = await subAccount();
    await test.database.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [
      primarySub.id,
    ]);
    expect((await patchPermissions(mainCookie, primarySub.id, [], '"1"')).statusCode).toBe(403);

    // 启用中的子账号必须先停用再改权限。
    await test.database.query('DELETE FROM developer_read_primary');
    const activeSub = await subAccount({
      status: 'active',
      perms: ['developer_customer_accounts.read'],
    });
    const activeRes = await patchPermissions(mainCookie, activeSub.id, [], '"1"');
    expect(activeRes.statusCode).toBe(409);
    expect((activeRes.json() as { code: string }).code).toBe('STATE_CONFLICT');

    // 不存在的目标 404。
    expect((await patchPermissions(mainCookie, randomUUID(), [], '"1"')).statusCode).toBe(404);
  });
});

describe('预置子账号启停、独立启用与兼容规则', () => {
  it('未授权/空权限集不能启用；先调整权限、再单独启用，旧会话不复活且新会话获得权限快照', async () => {
    const main = await mainAccount();
    const mainCookie = await sessionCookie(main.id);
    const sub = await subAccount();
    const oldSubCookie = await sessionCookie(sub.id);

    // 空集禁止启用：即使操作者同时有名册 update + developer_access.update。
    const emptyEnable = await patchStatus(mainCookie, sub.id, 'active', '"1"');
    expect(emptyEnable.statusCode).toBe(409);
    expect((emptyEnable.json() as { code: string }).code).toBe('STATE_CONFLICT');
    expect(
      (await test.database.query('SELECT status, version FROM admin_account WHERE id=$1', [sub.id])).rows,
    ).toEqual([{ status: 'disabled', version: 1 }]);

    // 仅有名册 update、没有 developer_access.update 的旧维护者：启停都拒绝。
    const oldMaint = await legacyMaintainer(['api_integration.update']);
    const oldCookie = await sessionCookie(oldMaint.id);
    // 先由主账号授予显式权限（子账号仍停用）。
    expect((await patchPermissions(mainCookie, sub.id, ['developer_tenants.create'], '"1"')).statusCode).toBe(200);
    for (const status of ['active', 'disabled'] as const) {
      const res = await patchStatus(oldCookie, sub.id, status, '"2"');
      expect(res.statusCode, status).toBe(403);
      expect((res.json() as { code: string }).code).toBe('FORBIDDEN');
    }
    // 仅有 developer_access.update、没有名册 update 的账号也不能走状态路由。
    const accessOnly = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: ['developer_tenants.create'],
      canUpdateAccess: true,
    });
    const accessOnlyCookie = await sessionCookie(accessOnly.id);
    expect((await patchStatus(accessOnlyCookie, sub.id, 'active', '"2"')).statusCode).toBe(403);

    // 具两项授权的维护者单独启用成功；权限 PATCH 没有自动启用。
    const enabled = await patchStatus(mainCookie, sub.id, 'active', '"2"');
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json()).toMatchObject({ id: sub.id, status: 'active', version: 3 });
    expect(enabled.headers.etag).toBe('"3"');

    // 旧会话在权限变化时已被撤销，启用不复活。
    const oldMe = await app.inject({
      url: '/api/v1/developer/auth/me',
      headers: { cookie: oldSubCookie },
    });
    expect(oldMe.statusCode).toBe(401);
    // 新会话身份包含被授予的权限与基础 read，但不含 developer_access/业务只读。
    const newCookie = await sessionCookie(sub.id);
    const me = await app.inject({
      url: '/api/v1/developer/auth/me',
      headers: { cookie: newCookie },
    });
    expect(me.statusCode).toBe(200);
    const scopes = (me.json() as { scopes: string[] }).scopes;
    expect(scopes).toContain('api_integration.read');
    expect(scopes).toContain('developer_tenants.create');
    expect(scopes).not.toContain('developer_access.read');
    expect(scopes).not.toContain('developer_business.read');

    // 启用中改权限必须先后停用；停用同样需要两项授权并撤销旧会话。
    expect((await patchPermissions(mainCookie, sub.id, [], '"3"')).statusCode).toBe(409);
    const disabled = await patchStatus(mainCookie, sub.id, 'disabled', '"3"');
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ id: sub.id, status: 'disabled', version: 4 });
    expect(
      (await test.database.query('SELECT 1 FROM admin_session WHERE account_id=$1 AND revoked_at IS NULL', [sub.id]))
        .rows,
    ).toHaveLength(0);

    // 停用后可清空权限（撤权）；空集再次禁止启用。
    expect((await patchPermissions(mainCookie, sub.id, [], '"4"')).statusCode).toBe(200);
    const blocked = await patchStatus(mainCookie, sub.id, 'active', '"5"');
    expect(blocked.statusCode).toBe(409);
    expect((blocked.json() as { code: string }).code).toBe('STATE_CONFLICT');
  });

  it('本人、预置主账号、developer_read_primary 的启停一律禁止通过后台修改（含原有状态路由）', async () => {
    const main = await mainAccount();
    const mainCookie = await sessionCookie(main.id);
    // 本人（含主账号）不可改状态。
    const self = await patchStatus(mainCookie, main.id, 'disabled', '"1"');
    expect(self.statusCode).toBe(409);
    expect((self.json() as { code: string }).code).toBe('STATE_CONFLICT');

    // 另一名具备名册 update + developer_access.update 的维护者也不能改主账号/primary 状态。
    const other = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: [...DELEGATABLE_DEVELOPER_PERMISSIONS],
      canUpdateAccess: true,
      canReadAccess: true,
    });
    const otherCookie = await sessionCookie(other.id);
    const mainTarget = await patchStatus(otherCookie, main.id, 'disabled', '"1"');
    expect(mainTarget.statusCode).toBe(403);
    expect((mainTarget.json() as { code: string }).code).toBe('FORBIDDEN');

    await test.database.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [main.id]);
    const primarySub = await subAccount({
      status: 'active',
      perms: ['developer_tenants.create'],
    });
    await test.database.query('DELETE FROM developer_read_primary');
    await test.database.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [
      primarySub.id,
    ]);
    const primaryTarget = await patchStatus(otherCookie, primarySub.id, 'disabled', '"1"');
    expect(primaryTarget.statusCode).toBe(403);
    expect((primaryTarget.json() as { code: string }).code).toBe('FORBIDDEN');
  });

  it('既有普通账号保持原兼容：仅凭 api_integration.update 可停用/启用默认只读账号（空权限集）', async () => {
    const maintainer = await legacyMaintainer(['api_integration.update']);
    const cookie = await sessionCookie(maintainer.id);
    const legacy = await insertAccount({ provisioned: null, status: 'active', perms: [], name: '默认只读' });
    const disabled = await patchStatus(cookie, legacy.id, 'disabled', '"1"');
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(disabled.json()).toMatchObject({ id: legacy.id, status: 'disabled', version: 2 });
    const enabled = await patchStatus(cookie, legacy.id, 'active', '"2"');
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json()).toMatchObject({ id: legacy.id, status: 'active', version: 3 });
  });

  it('最后维护者保护：撤销最后一名可管理运维授权者被拒，状态变更同事务串行', async () => {
    const only = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: ['api_integration.update'],
      canUpdateAccess: true,
    });
    await expect(
      changeScopeGrant(test.database, only.id, 'developer_access.update', false),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    const row = (
      await test.database.query('SELECT can_update_developer_access AS u FROM admin_account WHERE id=$1', [only.id])
    ).rows[0];
    expect(row).toEqual({ u: true });
  });
});

describe('运维会话 me、短信/密码与权限快照兼容', () => {
  it('短信登录与 /me 身份快照包含 developer_access 新 scopes 和全部显式权限', async () => {
    const account = await mainAccount();
    const code = '000000';
    const legacyApp = buildApp({
      config: testConfig({
        nodeEnv: 'test',
        publicBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
      }),
      database: test.database,
      tenantWriteDatabase: test.database,
    });
    await legacyApp.ready();
    await test.database.query(
      `INSERT INTO admin_login_code (id, phone, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '5 minutes')`,
      [randomUUID(), account.phone, hashLoginCode(`admin:${account.phone}`, code, CONFIG.loginCodePepper)],
    );
    let login;
    let me;
    try {
      login = await legacyApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/login',
        headers: { origin: ORIGIN },
        payload: { phone: account.phone, code },
      });
      expect(login.statusCode, login.body).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    me = await legacyApp.inject({ url: '/api/v1/developer/auth/me', headers: { cookie } });
    } finally {
      await legacyApp.close();
    }
    if (!login || !me) throw new Error('legacy sms login flow missing');
    const expected = [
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
    ];
    expect([(login.json() as { scopes: string[] }).scopes].flat().sort()).toEqual([...expected].sort());
    expect(me.statusCode).toBe(200);
    expect((me.json() as { scopes: string[] }).scopes.sort()).toEqual([...expected].sort());
  });

  it('内测密码登录/改密后的身份快照同样包含 developer_access 新 scopes', async () => {
    const account = await mainAccount();
    const temp = '合成临时密码-9a';
    const final = '合成新密码-9b';
    await resetDeveloperPassword(test.database, {
      adminAccountId: account.id,
      password: temp,
      ttlMinutes: 30,
    });
    const flow = await completeDeveloperPasswordEnrollment({
      app,
      origin: ORIGIN,
      phone: account.phone,
      tempPassword: temp,
      finalPassword: final,
    });
    expect(flow.loginResponse.statusCode, flow.loginResponse.body).toBe(200);
    expect(flow.loginResponse.json()).toEqual({ status: 'password_change_required' });
    // 首登只发独立挑战 Cookie，不签会话。
    expect(cookiePairOf(flow.loginResponse, ADMIN_SESSION_COOKIE_NAME)).toBe('');
    expect(flow.changeResponse.statusCode, flow.changeResponse.body).toBe(200);
    expect(flow.changeResponse.json()).toEqual({ status: 'enrollment_required' });
    expect(flow.identity.status).toBe('ok');
    const scopes = flow.identity.scopes;
    expect(scopes).toContain('developer_access.read');
    expect(scopes).toContain('developer_access.update');
    expect(scopes).toContain('api_integration.read');
    const me = await app.inject({
      url: '/api/v1/developer/auth/me',
      headers: { cookie: flow.sessionCookiePair },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect((me.json() as { scopes: string[] }).scopes.sort()).toEqual([...scopes].sort());
  });
});

describe('低权限数据库回归（qingdan_app / qingdan_tenant_writer）', () => {
  it('qingdan_app 不获 developer_read_primary 任何权限，受保护判定函数仅返回布尔且需真实授权', async () => {
    const main = await mainAccount();
    const sub = await subAccount();
    await asRole('qingdan_app', async () => {
      const privileges = (
        await test.database.query<{
          primarySelect: boolean;
          primaryUpdate: boolean;
          helperExec: boolean;
          accessHelperExec: boolean;
          writerFnExec: boolean;
        }>(
          `SELECT has_table_privilege(current_user,'developer_read_primary','SELECT') AS "primarySelect",
                  has_table_privilege(current_user,'developer_read_primary','UPDATE') AS "primaryUpdate",
                  has_function_privilege(current_user,'developer_account_status_protected(uuid,uuid,uuid)','EXECUTE') AS "helperExec",
                  has_function_privilege(current_user,'developer_account_access_read_protected(uuid,uuid,uuid)','EXECUTE') AS "accessHelperExec",
                  has_function_privilege(current_user,'developer_set_account_permissions(uuid,uuid,uuid,text[],integer,text,text)','EXECUTE') AS "writerFnExec"`,
        )
      ).rows[0];
      expect(privileges).toEqual({
        primarySelect: false,
        primaryUpdate: false,
        helperExec: true,
        accessHelperExec: true,
        writerFnExec: false,
      });
      await expect(
        test.database.query('SELECT * FROM developer_read_primary'),
      ).rejects.toMatchObject({ code: '42501' });
      // 未授权/无效会话不能借布尔判定探测目标是否受保护。
      await expect(
        test.database.query(
          'SELECT developer_account_status_protected($1::uuid,$2::uuid,$3::uuid) AS protected',
          [randomUUID(), randomUUID(), sub.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        test.database.query(
          'SELECT developer_account_access_read_protected($1::uuid,$2::uuid,$3::uuid) AS protected',
          [randomUUID(), randomUUID(), sub.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
    await asRole('qingdan_tenant_writer', async () => {
      await expect(
        test.database.query('SELECT * FROM developer_read_primary'),
      ).rejects.toMatchObject({ code: '42501' });
      const writerHelper = (
        await test.database.query<{ s: boolean; a: boolean }>(
          `SELECT has_function_privilege(current_user,'developer_account_status_protected(uuid,uuid,uuid)','EXECUTE') AS s,
                  has_function_privilege(current_user,'developer_account_access_read_protected(uuid,uuid,uuid)','EXECUTE') AS a`,
        )
      ).rows[0];
      expect(writerHelper).toEqual({ s: false, a: false });
    });
    expect(main.id).toBeTruthy();
  });

  it('qingdan_app 实际角色：普通账号兼容、主账号/本人受保护、空权限拦截、单独授权后启停成功且失败零副作用', async () => {
    const main = await mainAccount();
    const actor = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: ['api_integration.update', 'developer_tenants.create'],
      canReadAccess: true,
      canUpdateAccess: true,
      name: '低权维护',
    });
    const legacy = await insertAccount({
      provisioned: null,
      status: 'active',
      perms: [],
      name: '普通只读',
    });
    const sub = await subAccount();
    const actorSession = await createAccountSession(actor.id);
    const actorRef = {
      accountId: actor.id,
      sessionId: actorSession.sessionId,
      requestId: 'lowpriv-status',
    };
    const adminState = async () =>
      (
        await test.database.query(
          'SELECT id, status, version, provisioned_kind FROM admin_account ORDER BY id',
        )
      ).rows;
    const auditCount = async () =>
      (await test.database.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log')).rows[0]!
        .n;

    // 失败场景全部由 qingdan_app 实际角色执行：不再因直读受保护表 500，且不留副作用。
    const stateBeforeFailures = await adminState();
    const auditsBeforeFailures = await auditCount();
    await asRole('qingdan_app', async () => {
      await expect(
        setAdminAccountStatus(test.database, actorRef, main.id, 'disabled', 1),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        setAdminAccountStatus(test.database, actorRef, actor.id, 'disabled', 1),
      ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
      await expect(
        setAdminAccountStatus(test.database, actorRef, sub.id, 'active', 1),
      ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
      await expect(
        test.database.query("UPDATE admin_account SET status='active', version=version+1 WHERE id=$1", [
          sub.id,
        ]),
      ).rejects.toMatchObject({ code: 'P6006' });
    });
    expect(await adminState()).toEqual(stateBeforeFailures);
    expect(await auditCount()).toBe(auditsBeforeFailures);

    // 普通名册账号兼容：仅凭 api_integration.update 可停用/启用默认只读账号。
    await asRole('qingdan_app', async () => {
      const disabled = await setAdminAccountStatus(test.database, actorRef, legacy.id, 'disabled', 1);
      expect(disabled).toMatchObject({ id: legacy.id, status: 'disabled', version: 2 });
      const enabled = await setAdminAccountStatus(
        test.database,
        actorRef,
        legacy.id,
        'active',
        2,
      );
      expect(enabled).toMatchObject({ id: legacy.id, status: 'active', version: 3 });
    });

    // 子账号旧会话存在时，单独授权由 qingdan_tenant_writer 固定函数完成（不自动启用）。
    const subOldSession = await createAccountSession(sub.id);
    await asRole('qingdan_tenant_writer', async () => {
      // 受保护的预置主账号同样拒绝且无副作用。
      await expect(
        test.database.query(
          `SELECT developer_set_account_permissions(
             $1::uuid,$2::uuid,$3::uuid,$4::text[],$5::int,$6::text,$7::text
           ) AS result`,
          [actor.id, actorSession.sessionId, main.id, ['developer_tenants.create'], 1, 'req-lowpriv-deny', 'api'],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      const {
        rows: [row],
      } = await test.database.query<{
        result: {
          accountId: string;
          status: string;
          version: number;
          permissions: string[];
          canIssueEmployeePassword: boolean;
        };
      }>(
        `SELECT developer_set_account_permissions(
           $1::uuid,$2::uuid,$3::uuid,$4::text[],$5::int,$6::text,$7::text
         ) AS result`,
        [
          actor.id,
          actorSession.sessionId,
          sub.id,
          ['developer_tenants.create'],
          1,
          'req-lowpriv-grant',
          'api',
        ],
      );
      expect(row!.result).toEqual({
        accountId: sub.id,
        status: 'disabled',
        version: 2,
        permissions: ['developer_tenants.create'],
        canIssueEmployeePassword: false,
      });
    });
    expect(
      (
        await test.database.query<{ revoked_at: string | null }>(
          'SELECT revoked_at FROM admin_session WHERE id=$1',
          [subOldSession.sessionId],
        )
      ).rows[0]!.revoked_at,
    ).not.toBeNull();
    expect(
      (await test.database.query('SELECT status, version FROM admin_account WHERE id=$1', [sub.id]))
        .rows[0],
    ).toEqual({ status: 'disabled', version: 2 });
    expect(
      (await test.database.query('SELECT status, version FROM admin_account WHERE id=$1', [main.id]))
        .rows[0],
    ).toEqual({ status: 'active', version: 1 });

    // 单独授权后由 qingdan_app 分别启用、再停用成功。
    await asRole('qingdan_app', async () => {
      const enabled = await setAdminAccountStatus(test.database, actorRef, sub.id, 'active', 2);
      expect(enabled).toMatchObject({ id: sub.id, status: 'active', version: 3 });
      const disabled = await setAdminAccountStatus(test.database, actorRef, sub.id, 'disabled', 3);
      expect(disabled).toMatchObject({ id: sub.id, status: 'disabled', version: 4 });
    });
  });
});

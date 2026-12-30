import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { changeScopeGrant } from './accounts-ops.js';
import { setOpsSummaryReaderForTests } from './ops-summary.js';

/**
 * #659 第四阶段：admin-accounts DTO 最小可操作性元数据（不暴露原始权限/主账号类型/手机号）。
 *
 * 普通只读账号看到全 false 能力，不能推断主账号标识；有管理能力的调用者按行得到
 * 可查看权限快照 / 可管理启停 / 可配置签发权，与后端权威操作校验一致。
 */

const ORIGIN = 'https://qingdan.example';
let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;

const accounts: Record<string, { id: string; phone: string; cookie: string; sessionId: string }> = {};

const ALL_CAPABILITY_KEYS = [
  'canConfigureEmployeePasswordGrant',
  'canManageStatus',
  'canViewPermissions',
].sort();

function nextPhone(): string {
  phoneSeq += 1;
  return '132' + String(91000000 + phoneSeq).padStart(8, '0');
}

async function insertAccount(input: {
  name: string;
  provisionedKind?: 'main' | 'sub' | null;
  status?: 'active' | 'disabled';
  canCreate?: boolean;
  canUpdate?: boolean;
  canReadAccess?: boolean;
  canUpdateAccess?: boolean;
  canIssuePassword?: boolean;
  canReadEmployeeLogin?: boolean;
  canReadOverview?: boolean;
  canReadAudit?: boolean;
}): Promise<{ id: string; phone: string; cookie: string; sessionId: string }> {
  const id = randomUUID();
  const phone = nextPhone();
  await test.database.query(
    `INSERT INTO admin_account
     (id, name, phone, status, provisioned_kind, can_create, can_update,
        can_read_developer_access, can_update_developer_access,
        can_issue_employee_password, can_read_employee_login,
        can_read_developer_overview, can_read_developer_audit)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      input.name,
      phone,
      input.status ?? 'active',
      input.provisionedKind ?? null,
      input.canCreate ?? false,
      input.canUpdate ?? false,
      input.canReadAccess ?? false,
      input.canUpdateAccess ?? false,
      input.canIssuePassword ?? false,
      input.canReadEmployeeLogin ?? false,
      input.canReadOverview ?? false,
      input.canReadAudit ?? false,
    ],
  );
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, id, hashSessionToken(token)],
  );
  return { id, phone, cookie: 'qingdan_admin_session=' + token, sessionId };
}

async function listAccounts(cookie: string) {
  return app.inject({
    method: 'GET',
    url: '/api/v1/admin-accounts?limit=200',
    headers: { cookie },
  });
}

function itemOf(body: { items: Array<{ id: string }> }, id: string) {
  return body.items.find((item) => item.id === id) as Record<string, unknown>;
}

function expectCapabilities(
  value: unknown,
  expected: { view: boolean; manage: boolean; configure: boolean },
) {
  expect(value).toEqual({
    canViewPermissions: expected.view,
    canManageStatus: expected.manage,
    canConfigureEmployeePasswordGrant: expected.configure,
  });
}

beforeAll(async () => {
  test = await createTestDatabase();
  accounts.main = await insertAccount({
    name: '主账号本人',
    provisionedKind: 'main',
    canCreate: true,
    canUpdate: true,
    canReadAccess: true,
    canUpdateAccess: true,
    canIssuePassword: true,
    canReadEmployeeLogin: true,
    canReadOverview: true,
    canReadAudit: true,
  });
  accounts.subDisabled = await insertAccount({
    name: '预置子账号停用',
    provisionedKind: 'sub',
    status: 'disabled',
  });
  accounts.subActive = await insertAccount({
    name: '预置子账号启用',
    provisionedKind: 'sub',
    status: 'active',
  });
  accounts.legacyOther = await insertAccount({ name: '普通旧账号' });
  accounts.legacyPrimary = await insertAccount({ name: '历史唯一主账号' });
  await test.database.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [
    accounts.legacyPrimary!.id,
  ]);
  accounts.readOnly = await insertAccount({ name: '普通只读账号' });
  accounts.updateOnly = await insertAccount({ name: '仅名册维护', canUpdate: true });
  accounts.viewOnly = await insertAccount({ name: '仅权限快照读', canReadAccess: true });
  accounts.otherAccess = await insertAccount({
    name: '另一维护者',
    canUpdate: true,
    canReadAccess: true,
    canUpdateAccess: true,
  });

  app = buildApp({
    config: testConfig({ publicBaseUrl: ORIGIN }),
    database: test.database,
  });
  await app.ready();
  setOpsSummaryReaderForTests(async () => ({ status: 'missing' }));
});

async function rotateAdminSession(ref: {
  id: string;
  phone: string;
  cookie: string;
  sessionId: string;
}): Promise<{ id: string; phone: string; cookie: string; sessionId: string }> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, ref.id, hashSessionToken(token)],
  );
  return { ...ref, cookie: 'qingdan_admin_session=' + token, sessionId };
}

afterAll(async () => {
  setOpsSummaryReaderForTests(null);
  await app?.close();
  await test?.database.close();
});

describe('admin-accounts DTO 可操作性元数据', () => {
  it('主账号调用者按行得到可查看权限/可管理启停/可配置签发权；不暴露原始权限、主账号类型或明文手机号', async () => {
    const beforeRows = (
      await test.database.query(
        `SELECT id, status, version, provisioned_kind, can_update, can_update_developer_access,
                can_read_developer_access, can_issue_employee_password
           FROM admin_account ORDER BY id`,
      )
    ).rows;
    const res = await listAccounts(accounts.main!.cookie);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { items: Array<Record<string, unknown>> };

    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(
        ['capabilities', 'createdAt', 'id', 'name', 'phone', 'status', 'version'].sort(),
      );
      expect(Object.keys(item.capabilities as object).sort()).toEqual(ALL_CAPABILITY_KEYS);
      expect(String(item.phone)).toMatch(/^1\d{2}\*{4}\d{4}$/);
    }

    expectCapabilities(itemOf(body, accounts.main!.id)!.capabilities, {
      view: false,
      manage: false,
      configure: false,
    });
    expectCapabilities(itemOf(body, accounts.subDisabled!.id)!.capabilities, {
      view: true,
      manage: true,
      configure: true,
    });
    expectCapabilities(itemOf(body, accounts.subActive!.id)!.capabilities, {
      view: true,
      manage: true,
      configure: false,
    });
    expectCapabilities(itemOf(body, accounts.legacyOther!.id)!.capabilities, {
      view: false,
      manage: true,
      configure: false,
    });
    expectCapabilities(itemOf(body, accounts.legacyPrimary!.id)!.capabilities, {
      view: false,
      manage: false,
      configure: false,
    });
    expectCapabilities(itemOf(body, accounts.readOnly!.id)!.capabilities, {
      view: false,
      manage: true,
      configure: false,
    });

    // 不暴露原始权限列/内置类型/主账号标识/手机号明文。
    for (const forbidden of [
      'provisionedKind',
      'provisioned_kind',
      'can_update',
      'canUpdate',
      'can_read_developer_access',
      'can_update_developer_access',
      'can_issue_employee_password',
      'permissions',
      'primary',
      'developer_read_primary',
      'scopes',
    ]) {
      expect(res.body).not.toContain(forbidden);
    }
    for (const account of Object.values(accounts)) {
      expect(res.body).not.toContain(account.phone);
    }
    // 只读元数据不改权限/状态。
    expect(
      (
        await test.database.query(
          `SELECT id, status, version, provisioned_kind, can_update, can_update_developer_access,
                  can_read_developer_access, can_issue_employee_password
             FROM admin_account ORDER BY id`,
        )
      ).rows,
    ).toEqual(beforeRows);
  });

  it('普通只读账号全 false 无法推断主账号；仅更新权/仅权限读各自只见对应可操作性', async () => {
    const readOnly = await listAccounts(accounts.readOnly!.cookie);
    expect(readOnly.statusCode, readOnly.body).toBe(200);
    const readOnlyBody = readOnly.json() as { items: Array<{ id: string; capabilities: unknown }> };
    expect(readOnlyBody.items.length).toBeGreaterThan(0);
    for (const item of readOnlyBody.items) {
      expectCapabilities(item.capabilities, { view: false, manage: false, configure: false });
    }

    const updateOnly = await listAccounts(accounts.updateOnly!.cookie);
    expect(updateOnly.statusCode, updateOnly.body).toBe(200);
    const updateBody = updateOnly.json() as { items: Array<{ id: string }> };
    for (const id of [accounts.main!.id, accounts.subDisabled!.id, accounts.subActive!.id, accounts.legacyPrimary!.id]) {
      expectCapabilities(itemOf(updateBody, id)!.capabilities, {
        view: false,
        manage: false,
        configure: false,
      });
    }
    expectCapabilities(itemOf(updateBody, accounts.legacyOther!.id)!.capabilities, {
      view: false,
      manage: true,
      configure: false,
    });
    expectCapabilities(itemOf(updateBody, accounts.readOnly!.id)!.capabilities, {
      view: false,
      manage: true,
      configure: false,
    });

    const viewOnly = await listAccounts(accounts.viewOnly!.cookie);
    expect(viewOnly.statusCode, viewOnly.body).toBe(200);
    const viewBody = viewOnly.json() as { items: Array<{ id: string }> };
    for (const id of [accounts.subDisabled!.id, accounts.subActive!.id]) {
      expectCapabilities(itemOf(viewBody, id)!.capabilities, {
        view: true,
        manage: false,
        configure: false,
      });
    }
    for (const id of [
      accounts.main!.id,
      accounts.legacyOther!.id,
      accounts.legacyPrimary!.id,
      accounts.viewOnly!.id,
    ]) {
      expectCapabilities(itemOf(viewBody, id)!.capabilities, {
        view: false,
        manage: false,
        configure: false,
      });
    }
  });

  it('权限变化即时反映：撤销签发权或 developer_access.update 后能力收缩；权威状态接口仍拒绝越权', async () => {
    const initialMain = accounts.main!;
    const initialCookie = initialMain.cookie;
    try {
      await changeScopeGrant(test.database, accounts.main!.id, 'developer_employee_password.update', false);
      // 权限变化撤销旧会话且不复活；用最终权限下的新会话验证 DTO 能力收缩。
      expect((await listAccounts(initialCookie)).statusCode).toBe(401);
      accounts.main = await rotateAdminSession(initialMain);
      let res = await listAccounts(accounts.main!.cookie);
      expect(res.statusCode, res.body).toBe(200);
      let body = res.json() as { items: Array<{ id: string }> };
      expectCapabilities(itemOf(body, accounts.subDisabled!.id)!.capabilities, {
        view: true,
        manage: true,
        configure: false,
      });

      const afterFirstChange = accounts.main!;
      await changeScopeGrant(test.database, accounts.main!.id, 'developer_access.update', false);
      expect((await listAccounts(afterFirstChange.cookie)).statusCode).toBe(401);
      expect((await listAccounts(initialCookie)).statusCode).toBe(401);
      accounts.main = await rotateAdminSession(afterFirstChange);
      res = await listAccounts(accounts.main!.cookie);
      body = res.json() as { items: Array<{ id: string }> };
      expectCapabilities(itemOf(body, accounts.subDisabled!.id)!.capabilities, {
        view: true,
        manage: false,
        configure: false,
      });
      expectCapabilities(itemOf(body, accounts.legacyOther!.id)!.capabilities, {
        view: false,
        manage: true,
        configure: false,
      });
    } finally {
      await changeScopeGrant(test.database, accounts.main!.id, 'developer_access.update', true);
      await changeScopeGrant(test.database, accounts.main!.id, 'developer_employee_password.update', true);
      // 恢复权限同样撤销旧会话；为后续原断言建立最终权限配置下的新会话。
      const staleBeforeRestore = accounts.main!;
      accounts.main = await rotateAdminSession(staleBeforeRestore);
      expect((await listAccounts(staleBeforeRestore.cookie)).statusCode).toBe(401);
    }

    // 权威操作端保持保护：对历史唯一主账号改状态仍 403；主账号自身状态仍 409。
    const protectedPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${accounts.legacyPrimary!.id}`,
      headers: { origin: ORIGIN, cookie: accounts.main!.cookie, 'if-match': '"1"' },
      payload: { status: 'disabled' },
    });
    expect(protectedPatch.statusCode).toBe(403);
    const selfPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${accounts.main!.id}`,
      headers: { origin: ORIGIN, cookie: accounts.main!.cookie, 'if-match': '"1"' },
      payload: { status: 'disabled' },
    });
    expect(selfPatch.statusCode).toBe(409);
  });

  it('创建/状态更新响应同样带 capabilities；低权限 SET ROLE 可读且不能改新授权列/绕过固定函数', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/v1/admin-accounts',
      headers: { origin: ORIGIN, cookie: accounts.main!.cookie },
      payload: { name: '新建普通号', phone: nextPhone() },
    });
    expect(create.statusCode, create.body).toBe(201);
    const created = create.json() as { id: string; version: number; capabilities: unknown };
    expect(create.json().capabilities).toEqual({
      canViewPermissions: false,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    });
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${created.id}`,
      headers: { origin: ORIGIN, cookie: accounts.main!.cookie, 'if-match': '"1"' },
      payload: { status: 'disabled' },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().capabilities).toEqual({
      canViewPermissions: false,
      canManageStatus: true,
      canConfigureEmployeePasswordGrant: false,
    });

    await test.database.query('SET ROLE qingdan_app');
    try {
      const lowPriv = await listAccounts(accounts.main!.cookie);
      expect(lowPriv.statusCode, lowPriv.body).toBe(200);
      const lowBody = lowPriv.json() as { items: Array<{ id: string }> };
      expectCapabilities(itemOf(lowBody, accounts.subDisabled!.id)!.capabilities, {
        view: true,
        manage: true,
        configure: true,
      });
      const privileges = (
        await test.database.query<{
          opFn: boolean;
          primarySelect: boolean;
          overviewUpdate: boolean;
          auditUpdate: boolean;
        }>(
          `SELECT has_function_privilege(current_user,'developer_account_operability(uuid,uuid,uuid[])','EXECUTE') AS "opFn",
                  has_table_privilege(current_user,'developer_read_primary','SELECT') AS "primarySelect",
                  has_column_privilege(current_user,'admin_account','can_read_developer_overview','UPDATE') AS "overviewUpdate",
                  has_column_privilege(current_user,'admin_account','can_read_developer_audit','UPDATE') AS "auditUpdate"`,
        )
      ).rows[0];
      expect(privileges).toEqual({
        opFn: true,
        primarySelect: false,
        overviewUpdate: false,
        auditUpdate: false,
      });
      await expect(
        test.database.query('UPDATE admin_account SET can_read_developer_overview=true WHERE id=$1', [
          accounts.main!.id,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await test.database.query('RESET ROLE');
    }
    await test.database.query('SET ROLE qingdan_tenant_writer');
    try {
      const writer = (
        await test.database.query<{ opFn: boolean }>(
          `SELECT has_function_privilege(current_user,'developer_account_operability(uuid,uuid,uuid[])','EXECUTE') AS "opFn"`,
        )
      ).rows[0];
      expect(writer).toEqual({ opFn: false });
    } finally {
      await test.database.query('RESET ROLE');
    }
  });
});

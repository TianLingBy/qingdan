import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { requireAdminScope } from './auth.js';
import {
  changeAdminGrant,
  changeBusinessCompanyGrant,
  changeScopeGrant,
  designateReadPrimary,
  OPERATOR_SCOPE_COLUMNS,
  parseOperatorCommand,
} from './accounts-ops.js';

/**
 * 运维 CLI 的独立域授权白名单（既有五项 + developer_access.read/update +
 * developer_employee_login.read + developer_employee_password.update）。
 *
 * 固定白名单：developer_customer_accounts.read/create/update + developer_tenants.create/update。
 * 旧 `grant`（api_integration.create/update）保持兼容；不提供在线自助授权、不默认升级。
 */

let test: TestDatabase;
const ALL_SCOPES = Object.keys(OPERATOR_SCOPE_COLUMNS) as (keyof typeof OPERATOR_SCOPE_COLUMNS)[];
let phoneSeq = 0;

async function adminSession(accountId: string): Promise<FastifyRequest> {
  const token = randomBytes(32).toString('hex');
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), accountId, hashSessionToken(token)],
  );
  return { headers: { cookie: 'qingdan_admin_session=' + token } } as unknown as FastifyRequest;
}

async function accountWithScopes(scopes: readonly string[]): Promise<string> {
  const id = randomUUID();
  phoneSeq += 1;
  const phone = '139' + String(70000000 + phoneSeq).padStart(8, '0');
  const columns = new Set(scopes.map((scope) => OPERATOR_SCOPE_COLUMNS[scope as keyof typeof OPERATOR_SCOPE_COLUMNS]));
  await test.database.query(
    `INSERT INTO admin_account(id,name,phone,can_create,can_update,can_read_customer_accounts,
        can_create_customer_accounts,can_update_customer_accounts,can_create_tenants,can_update_tenants)
     VALUES ($1,'合成运维账号',$2,false,false,$3,$4,$5,$6,$7)`,
    [
      id,
      phone,
      columns.has('can_read_customer_accounts'),
      columns.has('can_create_customer_accounts'),
      columns.has('can_update_customer_accounts'),
      columns.has('can_create_tenants'),
      columns.has('can_update_tenants'),
    ],
  );
  return id;
}

async function tenantWithCompany(): Promise<{ tenantId: string; companyId: string }> {
  const tenantId = randomUUID();
  const companyId = randomUUID();
  await test.database.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成只读客户','启用',1)", [
    tenantId,
  ]);
  await test.database.query("INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'合成只读公司','0001')", [
    companyId,
    tenantId,
  ]);
  return { tenantId, companyId };
}

async function grantGenerations(accountId: string): Promise<string[]> {
  return (
    await test.database.query<{ generation: string }>(
      'SELECT generation FROM developer_read_grant WHERE account_id=$1 ORDER BY company_id',
      [accountId],
    )
  ).rows.map((row) => row.generation);
}

/** 直接调用读入口的 assert：验证选择仍绑定当前有效的主账号/公司/授权 generation。 */
async function assertSelection(
  accountId: string,
  sessionId: string,
  tenantId: string,
  companyId: string,
  selectionId: string,
) {
  return test.database.query("SELECT developer_read_context($1,$2,'assert',$3,$4,$5)", [
    accountId,
    sessionId,
    tenantId,
    companyId,
    selectionId,
  ]);
}

beforeAll(async () => {
  test = await createTestDatabase();
});

afterAll(async () => {
  await test?.database.close();
});

describe('运维命令解析（固定 schema，不做任意字段拼接）', () => {
  const id = randomUUID();

  it('接受 bootstrap / 旧 grant / 全部白名单 grant-scope', () => {
    expect(parseOperatorCommand(JSON.stringify({ op: 'bootstrap', name: '某人', phone: '13900000702' })).op).toBe('bootstrap');
    expect(
      parseOperatorCommand(JSON.stringify({ op: 'grant', id, action: 'update', granted: true })).op,
    ).toBe('grant');
    for (const scope of ALL_SCOPES) {
      const command = parseOperatorCommand(JSON.stringify({ op: 'grant-scope', id, scope, granted: true }));
      expect(command).toEqual({ op: 'grant-scope', id, scope, granted: true });
    }
  });

  it('未知 scope / 任意列名 / 多余字段 / 非法 JSON / 超长命令都拒绝', () => {
    expect(() =>
      parseOperatorCommand(JSON.stringify({ op: 'grant-scope', id, scope: 'can_create', granted: true })),
    ).toThrow(/运维命令不合法/);
    expect(() =>
      parseOperatorCommand(JSON.stringify({ op: 'grant-scope', id, scope: 'developer_tenants.drop', granted: true })),
    ).toThrow(/运维命令不合法/);
    expect(() =>
      parseOperatorCommand(JSON.stringify({ op: 'grant-scope', id, scope: ALL_SCOPES[0], granted: true, column: 'x' })),
    ).toThrow(/运维命令不合法/);
    expect(() => parseOperatorCommand('{not json')).toThrow(/合法 JSON/);
    expect(() => parseOperatorCommand('x'.repeat(3000))).toThrow(/超长/);
  });

  it('#612 两个命令只接受固定字段', () => {
    const tenantId = randomUUID();
    const companyId = randomUUID();
    expect(parseOperatorCommand(JSON.stringify({ op: 'designate-read-primary', id }))).toEqual({
      op: 'designate-read-primary',
      id,
    });
    expect(
      parseOperatorCommand(
        JSON.stringify({ op: 'business-company-grant', id, tenantId, companyId, granted: true }),
      ),
    ).toEqual({ op: 'business-company-grant', id, tenantId, companyId, granted: true });
    // 多余字段、缺 granted、非 UUID、非布尔值都拒绝。
    expect(() =>
      parseOperatorCommand(JSON.stringify({ op: 'designate-read-primary', id, name: '某人' })),
    ).toThrow(/运维命令不合法/);
    expect(() =>
      parseOperatorCommand(JSON.stringify({ op: 'business-company-grant', id, tenantId, companyId })),
    ).toThrow(/运维命令不合法/);
    expect(() =>
      parseOperatorCommand(
        JSON.stringify({ op: 'business-company-grant', id: 'not-a-uuid', tenantId, companyId, granted: true }),
      ),
    ).toThrow(/运维命令不合法/);
  });
});

describe('独立域白名单授权的授予/撤销与真实会话', () => {
  it('夹具最终授权后建立会话可用；授权/撤权使旧会话失效且不复活，新会话按实际 scope 放行或 403', async () => {
    const id = await accountWithScopes(['developer_customer_accounts.read']);
    const others = ALL_SCOPES.filter((scope) => scope !== 'developer_customer_accounts.read');
    const preGrantRequest = await adminSession(id);
    for (const scope of others) {
      await changeScopeGrant(test.database, id, scope, true);
    }
    // 授权变化撤销旧会话且旧会话不可复活。
    for (const scope of ALL_SCOPES) {
      await expect(requireAdminScope(test.database, preGrantRequest, scope)).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
      });
    }
    const request = await adminSession(id);
    for (const scope of ALL_SCOPES) {
      await expect(requireAdminScope(test.database, request, scope)).resolves.toMatchObject({ id });
    }

    // 撤销其中一项：先断言旧会话失效且不可复活，再用新会话验证实际 scope。
    await changeScopeGrant(test.database, id, 'developer_customer_accounts.update', false);
    await expect(
      requireAdminScope(test.database, request, 'developer_customer_accounts.update'),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const afterRevokeRequest = await adminSession(id);
    await expect(
      requireAdminScope(test.database, afterRevokeRequest, 'developer_customer_accounts.update'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // 其他四项保持实际 scope。
    for (const scope of ALL_SCOPES.filter((entry) => entry !== 'developer_customer_accounts.update')) {
      await expect(requireAdminScope(test.database, afterRevokeRequest, scope)).resolves.toMatchObject({ id });
    }
    // 重新授予也不复活此前旧会话。
    await changeScopeGrant(test.database, id, 'developer_customer_accounts.update', true);
    await expect(
      requireAdminScope(test.database, request, 'developer_customer_accounts.update'),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(
      requireAdminScope(test.database, afterRevokeRequest, 'developer_customer_accounts.update'),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const regrantedRequest = await adminSession(id);
    await expect(
      requireAdminScope(test.database, regrantedRequest, 'developer_customer_accounts.update'),
    ).resolves.toMatchObject({ id });
    // 旧名册授权没有被连带改动。
    const row = (
      await test.database.query<{ can_create: boolean; can_update: boolean }>(
        'SELECT can_create,can_update FROM admin_account WHERE id=$1',
        [id],
      )
    ).rows[0];
    expect(row).toEqual({ can_create: false, can_update: false });

    // 其他人保持：另一名持同一授权的账号不受本次撤销影响。
    const otherId = await accountWithScopes(['developer_customer_accounts.update']);
    const otherRequest = await adminSession(otherId);
    await expect(
      requireAdminScope(test.database, otherRequest, 'developer_customer_accounts.update'),
    ).resolves.toMatchObject({ id: otherId });
  });

  it('白名单逐项授予/撤销生效，未知 id 404', async () => {
    const id = await accountWithScopes([]);
    for (const scope of ALL_SCOPES) {
      await changeScopeGrant(test.database, id, scope, true);
      const granted = (
        await test.database.query<{ v: boolean }>(
          `SELECT ${OPERATOR_SCOPE_COLUMNS[scope]} AS v FROM admin_account WHERE id=$1`,
          [id],
        )
      ).rows[0];
      expect(granted).toEqual({ v: true });
      await changeScopeGrant(test.database, id, scope, false);
      const revoked = (
        await test.database.query<{ v: boolean }>(
          `SELECT ${OPERATOR_SCOPE_COLUMNS[scope]} AS v FROM admin_account WHERE id=$1`,
          [id],
        )
      ).rows[0];
      expect(revoked).toEqual({ v: false });
    }
    await expect(changeScopeGrant(test.database, randomUUID(), 'developer_tenants.read', false)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(changeScopeGrant(test.database, randomUUID(), 'developer_tenants.create', true)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('兼容与保护', () => {
  it('旧 grant=create/update 仍然可用，且不改独立域授权', async () => {
    const first = await accountWithScopes(['developer_tenants.update']);
    await changeAdminGrant(test.database, first, 'create', true);
    await changeAdminGrant(test.database, first, 'update', true);
    const row = (
      await test.database.query<{ can_create: boolean; can_update: boolean; can_update_tenants: boolean }>(
        'SELECT can_create,can_update,can_update_tenants FROM admin_account WHERE id=$1',
        [first],
      )
    ).rows[0];
    expect(row).toEqual({ can_create: true, can_update: true, can_update_tenants: true });
    // 撤销独立域不碰名册授权。
    await changeScopeGrant(test.database, first, 'developer_tenants.update', false);
    const after = (
      await test.database.query<{ can_create: boolean; can_update: boolean }>(
        'SELECT can_create,can_update FROM admin_account WHERE id=$1',
        [first],
      )
    ).rows[0];
    expect(after).toEqual({ can_create: true, can_update: true });
  });

  it('最后一名可启停维护者保护不退化', async () => {
    // 先清掉此前用例造出的维护者，只留这一名，保护才有确定性。
    await test.database.query('UPDATE admin_account SET can_update=false');
    const id = await accountWithScopes([]);
    await test.database.query('UPDATE admin_account SET can_update=true WHERE id=$1', [id]);
    await expect(changeAdminGrant(test.database, id, 'update', false)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    // 撤销独立域不误触发/绕过维护者保护。
    await changeScopeGrant(test.database, id, 'developer_customer_accounts.update', false);
    await expect(changeAdminGrant(test.database, id, 'update', false)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
  });
});

describe('审计与低权限身份', () => {
  it('审计记录授权项与结果，但不含手机号或凭据明文', async () => {
    const id = await accountWithScopes([]);
    await changeScopeGrant(test.database, id, 'developer_tenants.create', true);
    const audit = (
      await test.database.query<{ action: string; changes: string; actor_type: string }>(
        "SELECT action,changes::text AS changes,actor_type FROM audit_log WHERE action='api_integration.admin_account.grant_scope' AND object_id=$1",
        [id],
      )
    ).rows[0];
    expect(audit).toMatchObject({
      action: 'api_integration.admin_account.grant_scope',
      actor_type: 'platform',
    });
    expect(audit!.changes).toContain('developer_tenants.create');
    expect(audit!.changes).not.toMatch(/139\d{8}/);
  });

  it('低权限应用角色不能改授权列（共享角色 UPDATE 被拒）', async () => {
    const id = await accountWithScopes([]);
    await test.database.query('SET ROLE qingdan_app');
    try {
      await expect(
        changeScopeGrant(test.database, id, 'developer_tenants.create', true),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await test.database.query('RESET ROLE');
    }
    const row = (
      await test.database.query<{ v: boolean }>(
        'SELECT can_create_tenants AS v FROM admin_account WHERE id=$1',
        [id],
      )
    ).rows[0];
    expect(row).toEqual({ v: false });
  });
});

describe('#612 唯一主账号与逐公司授权', () => {
  it('只允许首次明确指定 active 账号；同一人重复幂等，另一人拒绝且绝不覆盖', async () => {
    await test.database.query('DELETE FROM developer_read_primary');
    await expect(designateReadPrimary(test.database, randomUUID())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const disabled = await accountWithScopes([]);
    await test.database.query("UPDATE admin_account SET status='disabled' WHERE id=$1", [disabled]);
    await expect(designateReadPrimary(test.database, disabled)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });

    const id = await accountWithScopes([]);
    await expect(designateReadPrimary(test.database, id)).resolves.toBe(id);
    const primaryRows = async () =>
      (await test.database.query<{ account_id: string }>('SELECT account_id FROM developer_read_primary')).rows;
    expect(await primaryRows()).toEqual([{ account_id: id }]);

    // 同一人重复指定是幂等 no-op，不产生第二行。
    await expect(designateReadPrimary(test.database, id)).resolves.toBe(id);
    expect(await primaryRows()).toEqual([{ account_id: id }]);

    // 已有另一人时拒绝，原主账号保持不变（不是转移）。
    const other = await accountWithScopes([]);
    await expect(designateReadPrimary(test.database, other)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    expect(await primaryRows()).toEqual([{ account_id: id }]);

    const audit = (
      await test.database.query<{ object_type: string; changes: string }>(
        `SELECT object_type,changes::text AS changes FROM audit_log
          WHERE action='api_integration.admin_account.designate_read_primary' AND object_id=$1
          ORDER BY created_at DESC,id DESC LIMIT 1`,
        [id],
      )
    ).rows[0];
    expect(audit).toMatchObject({ object_type: 'admin_account' });
    expect(audit!.changes).toContain(id);
    expect(audit!.changes).not.toMatch(/139\d{8}/);
  });

  it('只给主账号与同户公司授权；撤销删行，重授换 generation 且旧选择不复活', async () => {
    await test.database.query('DELETE FROM developer_read_primary');
    const primary = await accountWithScopes([]);
    const outsider = await accountWithScopes([]);
    const { tenantId, companyId } = await tenantWithCompany();
    const { companyId: foreignCompanyId } = await tenantWithCompany();

    // 尚未指定主账号、或不是主账号，都不能先攒授权。
    await expect(
      changeBusinessCompanyGrant(test.database, outsider, tenantId, companyId, true),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      changeBusinessCompanyGrant(test.database, primary, tenantId, companyId, true),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await designateReadPrimary(test.database, primary);

    // 同户校验：他户公司即使存在也拒绝，且不落授权行。
    await expect(
      changeBusinessCompanyGrant(test.database, primary, tenantId, foreignCompanyId, true),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await grantGenerations(primary)).toHaveLength(0);

    await changeBusinessCompanyGrant(test.database, primary, tenantId, companyId, true);
    const [first] = await grantGenerations(primary);
    expect(first).toBeTruthy();

    // 本次选择绑定第一次授权的 generation，撤销前可 assert。
    const sessionId = randomUUID();
    await test.database.query(
      "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
      [sessionId, primary, randomBytes(32).toString('hex')],
    );
    const selectionId = randomUUID();
    await test.database.query(
      `INSERT INTO developer_read_selection(session_id,account_id,tenant_id,company_id,selection_id,grant_generation)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [sessionId, primary, tenantId, companyId, selectionId, first],
    );
    await expect(assertSelection(primary, sessionId, tenantId, companyId, selectionId)).resolves.toBeDefined();

    // 重复 granted:true 对同一已授权公司是幂等 no-op：不换 generation，已选会话不被无故失效。
    await changeBusinessCompanyGrant(test.database, primary, tenantId, companyId, true);
    expect(await grantGenerations(primary)).toEqual([first]);
    await expect(assertSelection(primary, sessionId, tenantId, companyId, selectionId)).resolves.toBeDefined();

    // 撤销即删行，旧选择立即失效。
    await changeBusinessCompanyGrant(test.database, primary, tenantId, companyId, false);
    expect(await grantGenerations(primary)).toHaveLength(0);
    await expect(assertSelection(primary, sessionId, tenantId, companyId, selectionId)).rejects.toMatchObject({
      code: '42501',
    });

    // 重授不复活旧选择：新 generation 与旧选择记录不一致。
    await changeBusinessCompanyGrant(test.database, primary, tenantId, companyId, true);
    const [second] = await grantGenerations(primary);
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    await expect(assertSelection(primary, sessionId, tenantId, companyId, selectionId)).rejects.toMatchObject({
      code: '42501',
    });

    const audit = (
      await test.database.query<{ object_type: string; changes: string }>(
        `SELECT object_type,changes::text AS changes FROM audit_log
          WHERE action='api_integration.admin_account.grant_business_company' AND object_id=$1
          ORDER BY created_at DESC,id DESC LIMIT 1`,
        [primary],
      )
    ).rows[0];
    expect(audit).toMatchObject({ object_type: 'developer_read_grant' });
    expect(audit!.changes).toContain(companyId);
    expect(audit!.changes).toContain(tenantId);
    expect(audit!.changes).not.toContain('generation');
    expect(audit!.changes).not.toMatch(/139\d{8}/);
  });
});

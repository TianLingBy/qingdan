import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { requireAdminScope } from './auth.js';
import { changeAdminGrant, changeScopeGrant, OPERATOR_SCOPE_COLUMNS, parseOperatorCommand } from './accounts-ops.js';

/**
 * #600 收尾：运维 CLI 的五项独立域授权。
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

beforeAll(async () => {
  test = await createTestDatabase();
});

afterAll(async () => {
  await test?.database.close();
});

describe('运维命令解析（固定 schema，不做任意字段拼接）', () => {
  const id = randomUUID();

  it('接受 bootstrap / 旧 grant / 五项 grant-scope', () => {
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
});

describe('五项授权的授予/撤销与真实会话', () => {
  it('授权后当前会话下一次请求可用；撤销后下一次请求 403；其他四项保持', async () => {
    const id = await accountWithScopes(['developer_customer_accounts.read']);
    const request = await adminSession(id);
    const others = ALL_SCOPES.filter((scope) => scope !== 'developer_customer_accounts.read');
    for (const scope of others) {
      await changeScopeGrant(test.database, id, scope, true);
    }
    for (const scope of ALL_SCOPES) {
      await expect(requireAdminScope(test.database, request, scope)).resolves.toMatchObject({ id });
    }

    // 撤销其中一项：同一会话（未重登）下一次请求必须被拒。
    await changeScopeGrant(test.database, id, 'developer_customer_accounts.update', false);
    await expect(
      requireAdminScope(test.database, request, 'developer_customer_accounts.update'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // 其他四项不受影响。
    for (const scope of ALL_SCOPES.filter((entry) => entry !== 'developer_customer_accounts.update')) {
      await expect(requireAdminScope(test.database, request, scope)).resolves.toMatchObject({ id });
    }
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

  it('五项逐项授予/撤销生效，未知 id 404', async () => {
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
  it('旧 grant=create/update 仍然可用，且不改五项独立域', async () => {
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

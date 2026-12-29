import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { grantDualIdentity } from './dual-identity-ops.js';
import {
  PROVISION_COMMAND_MAX_BYTES,
  parseProvisionCommand,
  provisionOps,
  runProvisionCli,
  type ProvisionCommand,
  type ProvisionSummary,
} from './provision-ops.js';

/**
 * #659 第一阶段：单次受控 CLI 原子预置「独立运维主账号 + 7 个插入即停用子账号」。
 *
 * 所有用例都在真实 PGlite（已跑完全部迁移）里执行数据库逻辑：
 * - 只允许空运维名册 / 未指定主账号 / 无冲突；
 * - 逐一核对同一租户、在职、未变号、唯一 owner、子账号非 owner、无重号重人、租户公司正确；
 * - 主账号 active 且 7 项权限显式授予 + 唯一主账号 + 单一公司只读授权 + 双身份绑定；
 * - 7 子账号 INSERT 即 disabled、无授权、无密码、无会话、不复制员工密码；
 * - 任一失败（含中途失败）整笔回滚零副作用；审计脱敏；
 * - CLI 只回显汇总计数与固定错误码。
 */

let test: TestDatabase;
let phoneSeq = 0;
let employeeNoSeq = 0;

interface Target {
  employeeId: string;
  phone: string;
}

interface World {
  tenantId: string;
  companyId: string;
  owner: Target;
  subs: Target[];
  ownerName: string;
  subNames: string[];
  phones: string[];
  command: ProvisionCommand;
}

function nextPhone(): string {
  phoneSeq += 1;
  return '135' + String(20000000 + phoneSeq).padStart(8, '0');
}

function nextEmployeeNo(): string {
  employeeNoSeq += 1;
  return String(employeeNoSeq).padStart(6, '0');
}

async function insertEmployee(input: {
  tenantId: string;
  name: string;
  phone: string;
  isOwner: boolean;
  status?: '在职' | '停用';
}): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO employee (id, tenant_id, employee_no, name, phone, status, is_owner)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.tenantId,
      nextEmployeeNo(),
      input.name,
      input.phone,
      input.status ?? '在职',
      input.isOwner,
    ],
  );
  return id;
}

async function insertTenantWithCompany(input?: {
  tenantStatus?: '启用' | '停用';
  companyStatus?: '启用' | '停用';
}): Promise<{ tenantId: string; companyId: string }> {
  const tenantId = randomUUID();
  const companyId = randomUUID();
  await test.database.query(
    `INSERT INTO tenant (id, name, status, version) VALUES ($1, '合成预置客户', $2, 1)`,
    [tenantId, input?.tenantStatus ?? '启用'],
  );
  await test.database.query(
    `INSERT INTO company (id, tenant_id, name, code, status) VALUES ($1, $2, '合成预置公司', '0001', $3)`,
    [companyId, tenantId, input?.companyStatus ?? '启用'],
  );
  const positionId = randomUUID();
  await test.database.query(
    `INSERT INTO position (id, tenant_id, name, kind) VALUES ($1, $2, '普通员工', '自定义')`,
    [positionId, tenantId],
  );
  return { tenantId, companyId };
}

async function bindEmployee(
  tenantId: string,
  companyId: string,
  employeeId: string,
): Promise<void> {
  const position = await test.database.query<{ id: string }>(
    `SELECT id FROM position WHERE tenant_id = $1 ORDER BY created_at, id LIMIT 1`,
    [tenantId],
  );
  await test.database.query(
    `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
     VALUES ($1, $2, $3, $4)`,
    [tenantId, employeeId, companyId, position.rows[0]!.id],
  );
}

function buildCommand(
  tenantId: string,
  companyId: string,
  owner: Target,
  subs: Target[],
): ProvisionCommand {
  return {
    op: 'provision-ops',
    tenantId,
    companyId,
    owner,
    subAccounts: subs,
  };
}

async function createWorld(
  input?: {
    tenantStatus?: '启用' | '停用';
    companyStatus?: '启用' | '停用';
  },
): Promise<World> {
  const { tenantId, companyId } = await insertTenantWithCompany(input);
  const ownerName = '合成老板';
  const owner: Target = { employeeId: await insertEmployee({ tenantId, name: ownerName, phone: nextPhone(), isOwner: true }), phone: '' };
  owner.phone = (
    await test.database.query<{ phone: string }>('SELECT phone FROM employee WHERE id = $1', [owner.employeeId])
  ).rows[0]!.phone;
  await bindEmployee(tenantId, companyId, owner.employeeId);
  await test.database.query('UPDATE tenant SET primary_owner_employee_id = $1 WHERE id = $2', [
    owner.employeeId,
    tenantId,
  ]);

  const subs: Target[] = [];
  const subNames: string[] = [];
  for (let index = 0; index < 7; index += 1) {
    const name = `合成员工${index + 1}`;
    const phone = nextPhone();
    const employeeId = await insertEmployee({ tenantId, name, phone, isOwner: false });
    await bindEmployee(tenantId, companyId, employeeId);
    subs.push({ employeeId, phone });
    subNames.push(name);
  }
  const phones = [owner.phone, ...subs.map((sub) => sub.phone)];
  return {
    tenantId,
    companyId,
    owner,
    subs,
    ownerName,
    subNames,
    phones,
    command: buildCommand(tenantId, companyId, owner, subs),
  };
}

async function resetOpsState(): Promise<void> {
  await test.database.query('DELETE FROM developer_read_selection');
  await test.database.query('DELETE FROM admin_session');
  await test.database.query('DELETE FROM admin_password');
  await test.database.query('DELETE FROM admin_login_code');
  await test.database.query('DELETE FROM developer_read_primary');
  await test.database.query('DELETE FROM admin_account');
  await test.database.query('DELETE FROM developer_dual_identity_grant');
  await test.database.query("DELETE FROM developer_phone_claim WHERE domain = 'developer'");
  await test.database.query('DELETE FROM provision_test_fail_phone');
  await test.database.query('TRUNCATE provision_test_account_events');
}

interface AdminRow {
  id: string;
  name: string;
  phone: string;
  status: string;
  can_create: boolean;
  can_update: boolean;
  can_read_customer_accounts: boolean;
  can_create_customer_accounts: boolean;
  can_update_customer_accounts: boolean;
  can_create_tenants: boolean;
  can_update_tenants: boolean;
  can_read_developer_access: boolean;
  can_update_developer_access: boolean;
  can_read_employee_login: boolean;
  can_issue_employee_password: boolean;
  can_read_developer_overview: boolean;
  can_read_developer_audit: boolean;
  provisioned_kind: string | null;
  version: number;
}

async function listAdmins(): Promise<AdminRow[]> {
  return (
    await test.database.query<AdminRow>(
      `SELECT id, name, phone, status, can_create, can_update,
              can_read_customer_accounts, can_create_customer_accounts, can_update_customer_accounts,
              can_create_tenants, can_update_tenants,
              can_read_developer_access, can_update_developer_access, can_read_employee_login,
              can_issue_employee_password, can_read_developer_overview,
              can_read_developer_audit, provisioned_kind, version
         FROM admin_account ORDER BY created_at, id`,
    )
  ).rows;
}

async function auditCount(): Promise<number> {
  return (
    await test.database.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log')
  ).rows[0]!.n;
}

interface SideEffectSnapshot {
  admins: number;
  sessions: number;
  passwords: number;
  primary: number;
  readGrants: number;
  dualGrants: number;
  audits: number;
  events: number;
}

async function snapshot(): Promise<SideEffectSnapshot> {
  const count = async (sql: string) =>
    (await test.database.query<{ n: number }>(sql)).rows[0]!.n;
  return {
    admins: await count('SELECT count(*)::int AS n FROM admin_account'),
    sessions: await count('SELECT count(*)::int AS n FROM admin_session'),
    passwords: await count('SELECT count(*)::int AS n FROM admin_password'),
    primary: await count('SELECT count(*)::int AS n FROM developer_read_primary'),
    readGrants: await count('SELECT count(*)::int AS n FROM developer_read_grant'),
    dualGrants: await count('SELECT count(*)::int AS n FROM developer_dual_identity_grant'),
    audits: await auditCount(),
    events: await count('SELECT count(*)::int AS n FROM provision_test_account_events'),
  };
}

const EMPTY_SIDE_EFFECTS: SideEffectSnapshot = {
  admins: 0,
  sessions: 0,
  passwords: 0,
  primary: 0,
  readGrants: 0,
  dualGrants: 0,
  audits: 0,
  events: 0,
};

async function expectNoSideEffects(baseline: SideEffectSnapshot): Promise<void> {
  expect(await snapshot()).toEqual(baseline);
}

async function employeeRows(tenantId: string): Promise<unknown[]> {
  return (
    await test.database.query(
      `SELECT id, tenant_id, employee_no, name, phone, status, is_owner, version, disabled_at
         FROM employee WHERE tenant_id = $1 ORDER BY id`,
      [tenantId],
    )
  ).rows;
}

beforeAll(async () => {
  test = await createTestDatabase();
  // 真实行为观测：记录 admin_account 的 INSERT/UPDATE 状态变化，验证「子账号从 INSERT 起即停用」。
  await test.database.query(`CREATE TABLE provision_test_account_events (
    seq bigserial PRIMARY KEY,
    op text NOT NULL,
    account_id uuid NOT NULL,
    old_status text,
    new_status text
  )`);
  await test.database.query(`CREATE FUNCTION provision_test_record_account() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        INSERT INTO provision_test_account_events (op, account_id, old_status, new_status)
        VALUES ('INSERT', NEW.id, NULL, NEW.status);
      ELSE
        INSERT INTO provision_test_account_events (op, account_id, old_status, new_status)
        VALUES ('UPDATE', NEW.id, OLD.status, NEW.status);
      END IF;
      RETURN NULL;
    END;
  $$`);
  await test.database.query(`CREATE TRIGGER provision_test_account_events_trg
    AFTER INSERT OR UPDATE ON admin_account
    FOR EACH ROW EXECUTE FUNCTION provision_test_record_account()`);
  // 真实中途失败注入：仅对测试表里指定的手机号在 INSERT 时抛错，验证整笔回滚。
  await test.database.query('CREATE TABLE provision_test_fail_phone (phone text PRIMARY KEY)');
  await test.database.query(`CREATE FUNCTION provision_test_fail_account() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM provision_test_fail_phone WHERE phone = NEW.phone) THEN
        RAISE EXCEPTION 'simulated mid-flight failure' USING ERRCODE = 'P0001';
      END IF;
      RETURN NEW;
    END;
  $$`);
  await test.database.query(`CREATE TRIGGER provision_test_fail_account_trg
    BEFORE INSERT ON admin_account
    FOR EACH ROW EXECUTE FUNCTION provision_test_fail_account()`);
});

afterAll(async () => {
  await test?.database.close();
});

describe('受控预置命令解析（严格 schema，不接受权限/状态/凭据）', () => {
  const tenantId = randomUUID();
  const companyId = randomUUID();
  const makeTargets = () =>
    [0, 1, 2, 3, 4, 5, 6, 7].map((index) => ({
      employeeId: randomUUID(),
      phone: '136' + String(30000000 + index).padStart(8, '0'),
    }));

  it('接受固定 1+7 字段；拒绝缺字段、多余字段和自行传权限/状态', () => {
    const [owner, ...subs] = makeTargets();
    const valid = { op: 'provision-ops', tenantId, companyId, owner, subAccounts: subs };
    expect(parseProvisionCommand(JSON.stringify(valid))).toEqual(valid);
    expect(Object.keys(parseProvisionCommand(JSON.stringify(valid))).sort()).toEqual([
      'companyId',
      'op',
      'owner',
      'subAccounts',
      'tenantId',
    ]);
    const invalidPayloads: unknown[] = [
      { ...valid, op: 'provision' },
      { ...valid, owner: { ...owner!, phone: '1360000000' } },
      { ...valid, owner: { ...owner!, extra: true } },
      { ...valid, owner: { ...owner!, status: 'active' } },
      { ...valid, subAccounts: subs.slice(0, 6) },
      { ...valid, subAccounts: [...subs, { ...subs[0], employeeId: randomUUID(), phone: '13600000099' }] },
      { ...valid, permissions: ['developer_tenants.create'] },
      { ...valid, status: 'disabled' },
      { ...valid, password: 'synthetic-password' },
      { ...valid, adminAccountId: randomUUID() },
      { ...valid, tenantId: 'not-a-uuid' },
      { ...valid, companyId: 'not-a-uuid' },
    ];
    for (const payload of invalidPayloads) {
      expect(() => parseProvisionCommand(JSON.stringify(payload))).toThrow(/运维命令/);
    }
  });

  it('拒绝重号、重人、非法 JSON、超长输入，且错误不回显原手机号', () => {
    const [owner, ...subs] = makeTargets();
    const duplicatePhone = { ...subs[0]!, phone: owner!.phone };
    const duplicateEmployee = { ...subs[0]!, employeeId: owner!.employeeId };
    for (const payload of [
      { op: 'provision-ops', tenantId, companyId, owner, subAccounts: [duplicatePhone, ...subs.slice(1)] },
      { op: 'provision-ops', tenantId, companyId, owner, subAccounts: [duplicateEmployee, ...subs.slice(1)] },
    ]) {
      let message = '';
      try {
        parseProvisionCommand(JSON.stringify(payload));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('运维命令');
      expect(message).not.toContain(owner!.phone);
    }
    expect(() => parseProvisionCommand('{not-json')).toThrow(/合法 JSON/);
    expect(() =>
      parseProvisionCommand('x'.repeat(PROVISION_COMMAND_MAX_BYTES + 1)),
    ).toThrow(/超长/);
  });
});

describe('正常预置：原子创建主账号与 7 个插入即停用子账号', () => {
  it('数据库真实执行：主账号启用并显式授予全部权限，7 子账号 INSERT 即 disabled、无授权无密码无会话', async () => {
    await resetOpsState();
    const world = await createWorld();
    // 员工侧已有密码数据，预置后不得复制到开发者侧，且员工数据完全不变。
    const employeePasswordBefore = 'synthetic-employee-hash-do-not-copy';
    await test.database.query(
      `INSERT INTO employee_password (employee_id, tenant_id, password_hash)
       VALUES ($1, $2, $3)`,
      [world.subs[0]!.employeeId, world.tenantId, employeePasswordBefore],
    );
    const employeesBefore = await employeeRows(world.tenantId);
    const passwordRowsBefore = (
      await test.database.query(
        'SELECT employee_id, tenant_id, password_hash FROM employee_password ORDER BY employee_id',
      )
    ).rows;
    const loginCodesBefore = (
      await test.database.query('SELECT count(*)::int AS n FROM login_code')
    ).rows[0]!.n;

    const summary: ProvisionSummary = await provisionOps(test.database, world.command);

    // CLI 汇总只含计数。
    expect(summary).toEqual({ mainAccounts: 1, disabledAccounts: 7 });
    expect(Object.keys(summary).sort()).toEqual(['disabledAccounts', 'mainAccounts']);

    const admins = await listAdmins();
    expect(admins).toHaveLength(8);
    const main = admins.find((row) => row.phone === world.owner.phone);
    expect(main).toBeDefined();
    expect(main).toEqual({
      id: main!.id,
      name: world.ownerName,
      phone: world.owner.phone,
      status: 'active',
      can_create: true,
      can_update: true,
      can_read_customer_accounts: true,
      can_create_customer_accounts: true,
      can_update_customer_accounts: true,
      can_create_tenants: true,
      can_update_tenants: true,
      can_read_developer_access: true,
      can_update_developer_access: true,
      can_read_employee_login: true,
      can_issue_employee_password: true,
      can_read_developer_overview: true,
      can_read_developer_audit: true,
      provisioned_kind: 'main',
      version: expect.any(Number),
    });

    for (let index = 0; index < 7; index += 1) {
      const sub = world.subs[index]!;
      const row = admins.find((entry) => entry.phone === sub.phone);
      expect(row).toEqual({
        id: row!.id,
        name: world.subNames[index],
        phone: sub.phone,
        status: 'disabled',
        can_create: false,
        can_update: false,
        can_read_customer_accounts: false,
        can_create_customer_accounts: false,
        can_update_customer_accounts: false,
        can_create_tenants: false,
        can_update_tenants: false,
        can_read_developer_access: false,
        can_update_developer_access: false,
        can_read_employee_login: false,
        can_issue_employee_password: false,
        can_read_developer_overview: false,
        can_read_developer_audit: false,
        provisioned_kind: 'sub',
        version: 1,
      });
    }

    // 关联正确：双身份按 employee/admin 成对绑定；主账号唯一；只授权指定租户的单一公司。
    const grants = (
      await test.database.query<{
        phone: string;
        employee_id: string | null;
        admin_account_id: string | null;
      }>('SELECT phone, employee_id, admin_account_id FROM developer_dual_identity_grant ORDER BY phone')
    ).rows;
    expect(grants).toHaveLength(8);
    const adminByPhone = new Map(admins.map((row) => [row.phone, row.id]));
    for (const target of [world.owner, ...world.subs]) {
      expect(grants.find((grant) => grant.phone === target.phone)).toEqual({
        phone: target.phone,
        employee_id: target.employeeId,
        admin_account_id: adminByPhone.get(target.phone),
      });
    }
    const claims = (
      await test.database.query<{ phone: string; domain: string }>(
        'SELECT phone, domain FROM developer_phone_claim WHERE domain = $1 ORDER BY phone',
        ['developer'],
      )
    ).rows;
    expect(claims.map((row) => row.phone).sort()).toEqual([...world.phones].sort());

    const primary = (
      await test.database.query<{ account_id: string }>('SELECT account_id FROM developer_read_primary')
    ).rows;
    expect(primary).toEqual([{ account_id: main!.id }]);
    const readGrants = (
      await test.database.query<{ account_id: string; tenant_id: string; company_id: string; generation: string }>(
        'SELECT account_id, tenant_id, company_id, generation FROM developer_read_grant',
      )
    ).rows;
    expect(readGrants).toHaveLength(1);
    expect(readGrants[0]).toMatchObject({
      account_id: main!.id,
      tenant_id: world.tenantId,
      company_id: world.companyId,
    });
    expect(readGrants[0]!.generation).toBeTruthy();

    // 插入时即停用：子账号只有 INSERT，INSERT 时就是 disabled；不存在先 active 再停用。
    const events = (
      await test.database.query<{
        op: string;
        account_id: string;
        old_status: string | null;
        new_status: string;
      }>('SELECT op, account_id, old_status, new_status FROM provision_test_account_events ORDER BY seq')
    ).rows;
    const subIds = new Set(admins.filter((row) => row.status === 'disabled').map((row) => row.id));
    for (const subId of subIds) {
      const subEvents = events.filter((event) => event.account_id === subId);
      expect(subEvents).toEqual([{ op: 'INSERT', account_id: subId, old_status: null, new_status: 'disabled' }]);
    }
    expect(events.find((event) => event.account_id === main!.id && event.op === 'INSERT')).toMatchObject({
      op: 'INSERT',
      new_status: 'active',
    });
    expect(events.some((event) => event.new_status === 'active' && subIds.has(event.account_id))).toBe(false);

    // 不签发密码、不生成会话、不复制员工密码、不改员工与其他员工侧数据。
    expect((await listAdmins()).every((row) => true)).toBe(true);
    expect((await test.database.query('SELECT count(*)::int AS n FROM admin_password')).rows[0]).toEqual({ n: 0 });
    expect((await test.database.query('SELECT count(*)::int AS n FROM admin_session')).rows[0]).toEqual({ n: 0 });
    expect((await test.database.query('SELECT count(*)::int AS n FROM admin_login_code')).rows[0]).toEqual({ n: 0 });
    expect(await employeeRows(world.tenantId)).toEqual(employeesBefore);
    expect(
      (
        await test.database.query(
          'SELECT employee_id, tenant_id, password_hash FROM employee_password ORDER BY employee_id',
        )
      ).rows,
    ).toEqual(passwordRowsBefore);
    expect(
      (await test.database.query('SELECT count(*)::int AS n FROM login_code')).rows[0]!.n,
    ).toBe(loginCodesBefore);
    expect(
      (
        await test.database.query(
          'SELECT employee_id, company_id FROM employee_company_position WHERE tenant_id = $1 ORDER BY employee_id, company_id',
          [world.tenantId],
        )
      ).rows,
    ).toHaveLength(8);
  });

  it('审计逐项落库且脱敏：写平台审计，不出现手机号、员工姓名或连接串', async () => {
    await resetOpsState();
    const world = await createWorld();
    const beforeIds = new Set(
      (await test.database.query<{ id: string }>('SELECT id FROM audit_log')).rows.map((row) => row.id),
    );
    await provisionOps(test.database, world.command);

    const main = (await listAdmins()).find((row) => row.phone === world.owner.phone)!;
    const subIds = (await listAdmins())
      .filter((row) => row.status === 'disabled')
      .map((row) => row.id);
    const allEmployeeIds = [world.owner.employeeId, ...world.subs.map((sub) => sub.employeeId)];

    const created = (
      await test.database.query<{ id: string; action: string; actor_type: string; source: string; object_id: string; changes: string }>(
        'SELECT id, action, actor_type, source, object_id, changes::text AS changes FROM audit_log ORDER BY id',
      )
    ).rows.filter((row) => !beforeIds.has(row.id));
    expect(created.length).toBeGreaterThan(0);
    expect(created.every((row) => row.actor_type === 'platform' && row.source === 'cli')).toBe(true);

    const countAction = (action: string) => created.filter((row) => row.action === action).length;
    expect(countAction('api_integration.admin_account.bootstrap')).toBe(1);
    expect(countAction('api_integration.admin_account.grant_dual_identity')).toBe(8);
    expect(countAction('api_integration.admin_account.grant_scope')).toBe(11);
    expect(countAction('api_integration.admin_account.designate_read_primary')).toBe(1);
    expect(countAction('api_integration.admin_account.grant_business_company')).toBe(1);
    expect(countAction('api_integration.admin_account.provision_disabled')).toBe(7);
    expect(countAction('api_integration.admin_account.provision_ops')).toBe(1);

    expect(
      created.filter(
        (row) =>
          row.action === 'api_integration.admin_account.grant_dual_identity' &&
          allEmployeeIds.includes(row.object_id),
      ),
    ).toHaveLength(8);
    expect(
      created.filter(
        (row) =>
          row.action === 'api_integration.admin_account.provision_disabled' &&
          subIds.includes(row.object_id),
      ),
    ).toHaveLength(7);
    const scopeChanges = created
      .filter((row) => row.action === 'api_integration.admin_account.grant_scope')
      .map((row) => row.changes);
    for (const scope of [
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
    ]) {
      expect(scopeChanges.some((changes) => changes.includes(scope))).toBe(true);
    }

    const auditText = created.map((row) => row.changes).join('\n');
    for (const phone of world.phones) expect(auditText).not.toContain(phone);
    for (const name of [world.ownerName, ...world.subNames]) expect(auditText).not.toContain(name);
    expect(auditText).not.toMatch(/1[0-9]{10}/);
    expect(auditText).not.toMatch(/postgres(ql)?:\/\//i);
    // 新权限点 scope 名含 password 字样；仍禁止任何密码字段/哈希值出现在审计中。
    expect(auditText).not.toMatch(/"password"\s*:|password_hash|passwordHash|scrypt\$/i);
    expect(created.every((row) => row.object_id === main.id || allEmployeeIds.includes(row.object_id) || subIds.includes(row.object_id))).toBe(true);
  });

  it('RLS 使用本事务 set_config 指定租户，不改 DB 角色；SQL 文本不含手机号', async () => {
    await resetOpsState();
    const world = await createWorld();
    const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
    const wrap = (client: { query: Function; exec: Function }): any => ({
      query: async (sql: string, params?: readonly unknown[]) => {
        statements.push({ sql, params: params ?? [] });
        return client.query(sql, params);
      },
      exec: async (sql: string) => {
        statements.push({ sql, params: [] });
        return client.exec(sql);
      },
    });
    const spyDb = {
      query: (sql: string, params?: readonly unknown[]) => {
        statements.push({ sql, params: params ?? [] });
        return test.database.query(sql, params);
      },
      exec: (sql: string) => {
        statements.push({ sql, params: [] });
        return test.database.exec(sql);
      },
      transaction: <T>(fn: (tx: any) => Promise<T>) =>
        test.database.transaction((tx) => fn(wrap(tx as any))),
      close: () => test.database.close(),
    };

    await provisionOps(spyDb as any, world.command);

    const tenantSets = statements.filter((entry) => entry.sql.includes('set_config') && entry.sql.includes('app.tenant_id'));
    expect(tenantSets.length).toBeGreaterThanOrEqual(1);
    expect(tenantSets.some((entry) => entry.params.length === 1 && entry.params[0] === world.tenantId)).toBe(true);
    expect(tenantSets.some((entry) => /set_config\('app\.tenant_id',\s*\$1,\s*true\)/i.test(entry.sql))).toBe(true);
    expect(statements.some((entry) => /\b(SET|RESET)\s+ROLE\b/i.test(entry.sql))).toBe(false);
    for (const phone of world.phones) {
      expect(statements.some((entry) => entry.sql.includes(phone))).toBe(false);
    }
  });
});

describe('负向校验：目标不合法一律拒绝且零副作用', () => {
  const cases: Array<{
    name: string;
    code: string;
    mutate: (world: World) => Promise<ProvisionCommand | void>;
    expected?: 'refused';
  }> = [
    {
      name: '跨租户子账号（人员属于其他租户）',
      code: 'NOT_FOUND',
      mutate: async (world) => {
        const other = await insertTenantWithCompany();
        const foreignPhone = nextPhone();
        const foreignId = await insertEmployee({
          tenantId: other.tenantId,
          name: '外户员工',
          phone: foreignPhone,
          isOwner: false,
        });
        const subs = [...world.subs];
        subs[3] = { employeeId: foreignId, phone: foreignPhone };
        return buildCommand(world.tenantId, world.companyId, world.owner, subs);
      },
    },
    {
      name: '跨租户 owner（指定的所有者属于其他租户）',
      code: 'NOT_FOUND',
      mutate: async (world) => {
        const other = await insertTenantWithCompany();
        const foreignPhone = nextPhone();
        const foreignId = await insertEmployee({
          tenantId: other.tenantId,
          name: '外户老板',
          phone: foreignPhone,
          isOwner: true,
        });
        return buildCommand(world.tenantId, world.companyId, { employeeId: foreignId, phone: foreignPhone }, world.subs);
      },
    },
    {
      name: '错误 owner（指定的人不是 owner）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query('UPDATE employee SET is_owner = false WHERE id = $1', [world.owner.employeeId]);
      },
    },
    {
      name: 'owner 不唯一（同户存在第二个 owner）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await insertEmployee({
          tenantId: world.tenantId,
          name: '第二老板',
          phone: nextPhone(),
          isOwner: true,
        });
      },
    },
    {
      name: 'owner 在职状态异常（停用）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query("UPDATE employee SET status = '停用' WHERE id = $1", [world.owner.employeeId]);
      },
    },
    {
      name: 'owner 已变号（输入手机号与当前员工不一致）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        const newPhone = nextPhone();
        await test.database.query('UPDATE employee SET phone = $1 WHERE id = $2', [
          newPhone,
          world.owner.employeeId,
        ]);
      },
    },
    {
      name: '子账号在职状态异常（停用）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query("UPDATE employee SET status = '停用' WHERE id = $1", [world.subs[2]!.employeeId]);
      },
    },
    {
      name: '子账号已变号（输入手机号与当前员工不一致）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query('UPDATE employee SET phone = $1 WHERE id = $2', [
          nextPhone(),
          world.subs[5]!.employeeId,
        ]);
      },
    },
    {
      name: '子账号被标记为 owner（不允许指定为停用子账号）',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query('UPDATE employee SET is_owner = true WHERE id = $1', [world.subs[6]!.employeeId]);
      },
    },
    {
      name: '员工姓名不符合运维名册长度要求',
      code: 'VALIDATION_FAILED',
      mutate: async (world) => {
        await test.database.query('UPDATE employee SET name = $1 WHERE id = $2', [
          '这是一个超过二十个字符的员工姓名用于校验长度限制',
          world.subs[0]!.employeeId,
        ]);
      },
    },
    {
      name: '租户已停用',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query("UPDATE tenant SET status = '停用' WHERE id = $1", [world.tenantId]);
      },
    },
    {
      name: '公司属于其他租户',
      code: 'NOT_FOUND',
      mutate: async (world) => {
        const other = await insertTenantWithCompany();
        return buildCommand(world.tenantId, other.companyId, world.owner, world.subs);
      },
    },
    {
      name: '公司已停用',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        await test.database.query("UPDATE company SET status = '停用' WHERE id = $1", [world.companyId]);
      },
    },
    {
      name: '公司不存在',
      code: 'NOT_FOUND',
      mutate: async (world) => buildCommand(world.tenantId, randomUUID(), world.owner, world.subs),
    },
    {
      name: '目标员工不存在',
      code: 'NOT_FOUND',
      mutate: async (world) => {
        const subs = [...world.subs];
        subs[4] = { employeeId: randomUUID(), phone: nextPhone() };
        return buildCommand(world.tenantId, world.companyId, world.owner, subs);
      },
    },
    {
      name: '租户永久所有者归属指向其他员工',
      code: 'STATE_CONFLICT',
      mutate: async (world) => {
        const otherId = await insertEmployee({
          tenantId: world.tenantId,
          name: '临时老板',
          phone: nextPhone(),
          isOwner: true,
        });
        // 先以合法 owner 身份写入归属，再取消其 owner 标记：唯一 owner 回到原 owner，
        // 但持久化归属仍指向他人，预置必须拒绝而不猜。
        await test.database.query('UPDATE tenant SET primary_owner_employee_id = $1 WHERE id = $2', [
          otherId,
          world.tenantId,
        ]);
        await test.database.query('UPDATE employee SET is_owner = false WHERE id = $1', [otherId]);
      },
    },
  ];

  for (const item of cases) {
    it(`${item.name} → ${item.code}，零副作用`, async () => {
      await resetOpsState();
      const world = await createWorld();
      const baseline = await snapshot();
      const override = await item.mutate(world);
      const command = override ?? world.command;
      // 触发变更类用例自身可能产生 employees 变化；以变更后的员工数据为基准证明预置不改员工。
      const employeesAfterMutation = await employeeRows(world.tenantId);
      await expect(provisionOps(test.database, command)).rejects.toMatchObject({ code: item.code });
      await expectNoSideEffects(baseline);
      expect(await employeeRows(world.tenantId)).toEqual(employeesAfterMutation);
    });
  }
});

describe('名册/主账号前置条件、重复、目标变更与中途失败', () => {
  it('已有运维名册（已预置过一次）重复执行被拒且不改动既有数据', async () => {
    await resetOpsState();
    const world = await createWorld();
    await provisionOps(test.database, world.command);
    const adminsBefore = await listAdmins();
    const baseline = await snapshot();
    await expect(provisionOps(test.database, world.command)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    await expectNoSideEffects(baseline);
    expect(await listAdmins()).toEqual(adminsBefore);
  });

  it('未指定主账号为空但已有其他管理员账号时拒绝', async () => {
    await resetOpsState();
    const world = await createWorld();
    await test.database.query(
      `INSERT INTO admin_account (id, name, phone, status) VALUES ($1, '既有运维', $2, 'active')`,
      [randomUUID(), nextPhone()],
    );
    const baseline = await snapshot();
    await expect(provisionOps(test.database, world.command)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    await expectNoSideEffects(baseline);
  });

  it('目标已存在双身份授权（名册仍空）时拒绝且不产生半成品', async () => {
    await resetOpsState();
    const world = await createWorld();
    await grantDualIdentity(test.database, {
      phone: world.subs[0]!.phone,
      employeeId: world.subs[0]!.employeeId,
    });
    const dualBefore = (
      await test.database.query(
        'SELECT phone, employee_id, admin_account_id FROM developer_dual_identity_grant ORDER BY phone',
      )
    ).rows;
    const baseline = await snapshot();
    await expect(provisionOps(test.database, world.command)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    await expectNoSideEffects(baseline);
    expect(
      (
        await test.database.query(
          'SELECT phone, employee_id, admin_account_id FROM developer_dual_identity_grant ORDER BY phone',
        )
      ).rows,
    ).toEqual(dualBefore);
  });

  it('目标变更：输入准备后被改动则拒绝且零副作用；修复后重试成功（失败不残留）', async () => {
    await resetOpsState();
    const world = await createWorld();
    const baseline = await snapshot();
    const changedPhone = nextPhone();
    await test.database.query('UPDATE employee SET phone = $1 WHERE id = $2', [
      changedPhone,
      world.subs[2]!.employeeId,
    ]);
    await expect(provisionOps(test.database, world.command)).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    await expectNoSideEffects(baseline);
    // 修复目标（恢复原号），重试应整体成功，说明失败未留下任何半成品或授权残留。
    await test.database.query('UPDATE employee SET phone = $1 WHERE id = $2', [
      world.subs[2]!.phone,
      world.subs[2]!.employeeId,
    ]);
    await expect(provisionOps(test.database, world.command)).resolves.toEqual({
      mainAccounts: 1,
      disabledAccounts: 7,
    });
    expect(await listAdmins()).toHaveLength(8);
  });

  it('中途失败（最后一步 INSERT 抛错）整笔回滚：零账号/授权/主账号/审计/密码/会话', async () => {
    await resetOpsState();
    const world = await createWorld();
    const employeesBefore = await employeeRows(world.tenantId);
    const baseline = await snapshot();
    await test.database.query('INSERT INTO provision_test_fail_phone (phone) VALUES ($1)', [
      world.subs[6]!.phone,
    ]);
    try {
      await expect(provisionOps(test.database, world.command)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      await expectNoSideEffects(baseline);
      expect(await employeeRows(world.tenantId)).toEqual(employeesBefore);
      expect(
        (await test.database.query('SELECT count(*)::int AS n FROM admin_account')).rows[0],
      ).toEqual({ n: 0 });
      expect(
        (await test.database.query('SELECT count(*)::int AS n FROM developer_read_primary')).rows[0],
      ).toEqual({ n: 0 });
      expect(
        (await test.database.query('SELECT count(*)::int AS n FROM developer_read_grant')).rows[0],
      ).toEqual({ n: 0 });
      expect(
        (await test.database.query('SELECT count(*)::int AS n FROM developer_dual_identity_grant')).rows[0],
      ).toEqual({ n: 0 });
    } finally {
      await test.database.query('DELETE FROM provision_test_fail_phone');
    }
    // 故障排除后重试成功。
    await expect(provisionOps(test.database, world.command)).resolves.toEqual({
      mainAccounts: 1,
      disabledAccounts: 7,
    });
  });
});

describe('CLI 只回显汇总计数与固定错误码，不泄露敏感信息', () => {
  async function runCli(deps: {
    argv?: string[];
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    openDatabase?: (url: string) => { database: typeof test.database; close: () => Promise<void> };
  }) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runProvisionCli({
      argv: deps.argv ?? ['node', 'provision-ops.js'],
      env: deps.env ?? { ADMIN_OPS_DATABASE_URL: 'postgres://user:secret@example.invalid/db' },
      readStdin: async () => deps.stdin ?? '',
      openDatabase:
        deps.openDatabase ??
        (() => ({ database: test.database, close: async () => undefined })),
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    });
    return { code, out, err };
  }

  it('成功时只输出汇总计数，不含手机号、姓名、租户、连接或原始错误', async () => {
    await resetOpsState();
    const world = await createWorld();
    const result = await runCli({ stdin: JSON.stringify(world.command) });
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toEqual([JSON.stringify({ mainAccounts: 1, disabledAccounts: 7 })]);
    const text = result.out.join('\n');
    for (const phone of world.phones) expect(text).not.toContain(phone);
    for (const name of [world.ownerName, ...world.subNames]) expect(text).not.toContain(name);
    expect(text).not.toContain(world.tenantId);
    expect(text).not.toContain(world.companyId);
    expect(text).not.toContain('postgres');
    expect(text).not.toContain('secret');
  });

  it('冲突与非法输入只输出固定错误码；拒绝命令行凭据/多余参数', async () => {
    await resetOpsState();
    const world = await createWorld();
    await provisionOps(test.database, world.command);
    const conflict = await runCli({ stdin: JSON.stringify(world.command) });
    expect(conflict.code).not.toBe(0);
    expect(conflict.out).toEqual([]);
    expect(conflict.err).toEqual(['STATE_CONFLICT']);
    for (const phone of world.phones) expect(conflict.err.join('')).not.toContain(phone);

    const badJson = await runCli({ stdin: JSON.stringify({ phone: world.phones[0] }) + 'not-json' });
    expect(badJson.code).not.toBe(0);
    expect(badJson.out).toEqual([]);
    expect(badJson.err).toEqual(['VALIDATION_FAILED']);
    expect(badJson.err.join('')).not.toContain(world.phones[0]!);

    const extraArg = await runCli({
      argv: ['node', 'provision-ops.js', '--password', 'synthetic-secret'],
      stdin: JSON.stringify(world.command),
    });
    expect(extraArg.code).not.toBe(0);
    expect(extraArg.out).toEqual([]);
    expect(extraArg.err).toEqual(['VALIDATION_FAILED']);
    expect(extraArg.err.join('')).not.toContain('synthetic-secret');

    const missingUrl = await runCli({ env: {}, stdin: JSON.stringify(world.command) });
    expect(missingUrl.code).not.toBe(0);
    expect(missingUrl.out).toEqual([]);
    expect(missingUrl.err).toEqual(['VALIDATION_FAILED']);
  });

  it('连接或数据库原始异常不回显连接串/原始错误，只输出固定错误码', async () => {
    const validCommand = {
      op: 'provision-ops',
      tenantId: randomUUID(),
      companyId: randomUUID(),
      owner: { employeeId: randomUUID(), phone: '13600000001' },
      subAccounts: [0, 1, 2, 3, 4, 5, 6].map((index) => ({
        employeeId: randomUUID(),
        phone: '136' + String(40000000 + index).padStart(8, '0'),
      })),
    };
    const connection = await runCli({
      stdin: JSON.stringify(validCommand),
      openDatabase: () => {
        throw new Error('connect ECONNREFUSED postgres://user:secret@example.invalid/db');
      },
    });
    expect(connection.code).not.toBe(0);
    expect(connection.out).toEqual([]);
    expect(connection.err).toEqual(['INTERNAL_ERROR']);
    expect(connection.err.join('')).not.toContain('secret');
    expect(connection.err.join('')).not.toContain('example.invalid');
    expect(connection.err.join('')).not.toContain('ECONNREFUSED');
  });

  it('超大 stdin 被拒绝且不回显内容', async () => {
    const oversized = JSON.stringify({ huge: 'x'.repeat(PROVISION_COMMAND_MAX_BYTES + 10) });
    const result = await runCli({ stdin: oversized });
    expect(result.code).not.toBe(0);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual(['VALIDATION_FAILED']);
  });
});

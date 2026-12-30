import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { changeScopeGrant } from './accounts-ops.js';
import { grantDualIdentity } from './dual-identity-ops.js';

/**
 * #659 第三阶段 B：普通员工单人 24 小时临时密码签发与主账号逐人单独授予签发权限。
 *
 * 真实 PGlite + Fastify + 低权限 SET ROLE：
 * - 新 developer-only 权限点只由受控 CLI / 主账号单独开关授予，七项可委派权限保持原样；
 * - 只有唯一预置主账号本人（持 developer_access.update + 该签发权限）可对单个已停用预置子账号开关；
 * - 签发仅普通在职非 owner、primary_owner_employee_id 未命中的同户员工；仅开启员工密码开关时可用；
 * - 响应仅本次交付临时密码（安全随机、固定 24h、首登强改），no-store；不进入审计/日志/缓存/重放；
 * - 签发事务内锁序、强版本、会话撤销、密码落库、平台脱敏审计同事务回滚；双身份互不影响。
 */

const ORIGIN = 'https://qingdan.example';
const ISSUE_ACTION = 'developer_employee_password.employee.issue';
const GRANT_ACTION = 'developer_employee_password.grant.update';
const FINAL_PASSWORD = '合成最终密码Z9';

let test: TestDatabase;
let app: FastifyInstance;
let disabledApp: FastifyInstance;
let phoneSeq = 0;
let sessionSeq = 0;

const T1 = randomUUID();
const T2 = randomUUID();
const T_DISABLED = randomUUID();
const T_PRIMARY = randomUUID();

interface Emp {
  id: string;
  tenantId: string;
  phone: string;
  name: string;
}
interface Adm {
  id: string;
  phone: string;
  token: string;
  sessionId: string;
  cookie: string;
}

const E: Record<string, Emp> = {};
const A: Record<string, Adm> = {};

const ALL_SEVEN = [
  'api_integration.create',
  'api_integration.update',
  'developer_customer_accounts.read',
  'developer_customer_accounts.create',
  'developer_customer_accounts.update',
  'developer_tenants.create',
  'developer_tenants.update',
] as const;

const SEVEN_COLUMNS = {
  'api_integration.create': 'can_create',
  'api_integration.update': 'can_update',
  'developer_customer_accounts.read': 'can_read_customer_accounts',
  'developer_customer_accounts.create': 'can_create_customer_accounts',
  'developer_customer_accounts.update': 'can_update_customer_accounts',
  'developer_tenants.create': 'can_create_tenants',
  'developer_tenants.update': 'can_update_tenants',
} as const;

function nextPhone(): string {
  phoneSeq += 1;
  return '135' + String(65000000 + phoneSeq).padStart(8, '0');
}

async function insertTenant(id: string, name: string, status: '启用' | '停用' = '启用'): Promise<void> {
  await test.database.query('INSERT INTO tenant(id,name,status,version) VALUES ($1,$2,$3,1)', [
    id,
    name,
    status,
  ]);
}

async function insertEmployee(input: {
  tenantId: string;
  no: string;
  name: string;
  phone: string;
  status?: '在职' | '停用';
  isOwner?: boolean;
  version?: number;
}): Promise<Emp> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      input.tenantId,
      input.no,
      input.name,
      input.phone,
      input.status ?? '在职',
      input.isOwner ?? false,
      input.version ?? 1,
    ],
  );
  return { id, tenantId: input.tenantId, phone: input.phone, name: input.name };
}

async function insertAdmin(input: {
  phone?: string;
  name?: string;
  status?: 'active' | 'disabled';
  provisionedKind?: 'main' | 'sub' | null;
  perms?: readonly string[];
  canReadCustomerAccounts?: boolean;
  canReadAccess?: boolean;
  canUpdateAccess?: boolean;
  canReadEmployeeLogin?: boolean;
  canIssueEmployeePassword?: boolean;
}): Promise<Adm> {
  const id = randomUUID();
  const phone = input.phone ?? nextPhone();
  const perms = new Set(input.perms ?? []);
  const col = (key: string) => perms.has(key);
  await test.database.query(
    `INSERT INTO admin_account
       (id, name, phone, status, provisioned_kind,
        can_create, can_update, can_read_customer_accounts, can_create_customer_accounts,
        can_update_customer_accounts, can_create_tenants, can_update_tenants,
        can_read_developer_access, can_update_developer_access, can_read_employee_login,
        can_issue_employee_password)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      id,
      input.name ?? '合成运维',
      phone,
      input.status ?? 'active',
      input.provisionedKind ?? null,
      col('api_integration.create'),
      col('api_integration.update'),
      col('developer_customer_accounts.read') || (input.canReadCustomerAccounts ?? false),
      col('developer_customer_accounts.create'),
      col('developer_customer_accounts.update'),
      col('developer_tenants.create'),
      col('developer_tenants.update'),
      input.canReadAccess ?? false,
      input.canUpdateAccess ?? false,
      input.canReadEmployeeLogin ?? false,
      input.canIssueEmployeePassword ?? false,
    ],
  );
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, id, hashSessionToken(token)],
  );
  return { id, phone, token, sessionId, cookie: 'qingdan_admin_session=' + token };
}

async function adminSessionFor(accountId: string, opts?: { revoked?: boolean; expires?: string }): Promise<{ cookie: string; sessionId: string; token: string }> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    `INSERT INTO admin_session(id,account_id,token_hash,expires_at,revoked_at)
     VALUES ($1,$2,$3, $4::timestamptz, $5::timestamptz)`,
    [
      sessionId,
      accountId,
      hashSessionToken(token),
      opts?.expires ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      opts?.revoked ? new Date().toISOString() : null,
    ],
  );
  return { cookie: 'qingdan_admin_session=' + token, sessionId, token };
}

async function rotateAdminSession(ref: Adm): Promise<Adm> {
  const session = await adminSessionFor(ref.id);
  return { ...ref, ...session };
}

async function insertEmployeeSession(input: {
  tenantId: string;
  employeeId: string;
  issuedAt?: string;
  expiresAt?: string;
  revokedAt?: string | null;
  lastSeenAt?: string | null;
  ip?: string;
  userAgent?: string;
  token?: string;
}): Promise<{ id: string; token: string }> {
  const id = randomUUID();
  sessionSeq += 1;
  const token = input.token ?? `emp-session-token-${sessionSeq}`;
  await test.database.query(
    `INSERT INTO session
       (id, tenant_id, employee_id, token_hash, issued_at, expires_at, revoked_at, last_seen_at, ip, user_agent)
     VALUES ($1,$2,$3,$4, $5::timestamptz, $6::timestamptz, $7::timestamptz, $8,
             $9, $10)`,
    [
      id,
      input.tenantId,
      input.employeeId,
      hashSessionToken(token),
      input.issuedAt ?? '2026-01-10T08:00:00.000Z',
      input.expiresAt ?? '2027-01-10T08:00:00.000Z',
      input.revokedAt ?? null,
      input.lastSeenAt ?? null,
      input.ip ?? '203.0.113.70',
      input.userAgent ?? 'SyntheticUA-PasswordB/1.0',
    ],
  );
  return { id, token };
}

function postIssue(
  cookie: string | undefined,
  tenantId: string,
  employeeId: string,
  etag: string | undefined,
  body: unknown = { confirm: true },
  requestId?: string,
  targetApp: FastifyInstance = app,
) {
  return targetApp.inject({
    method: 'POST',
    url: `/api/v1/developer/customers/${tenantId}/employees/${employeeId}/temporary-password`,
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
      ...(etag ? { 'if-match': etag } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
    payload: body as never,
  });
}

function grantIssuePermission(
  cookie: string | undefined,
  accountId: string,
  etag: string | undefined,
  granted: boolean,
  requestId?: string,
) {
  return app.inject({
    method: 'PATCH',
    url: `/api/v1/admin-accounts/${accountId}/employee-password-grant`,
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
      ...(etag ? { 'if-match': etag } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
    payload: { granted },
  });
}

function patchSevenPermissions(cookie: string, accountId: string, permissions: string[], etag: string) {
  return app.inject({
    method: 'PATCH',
    url: `/api/v1/admin-accounts/${accountId}/permissions`,
    headers: { origin: ORIGIN, cookie, 'if-match': etag },
    payload: { permissions },
  });
}

function patchAdminStatus(cookie: string, accountId: string, status: 'active' | 'disabled', etag: string) {
  return app.inject({
    method: 'PATCH',
    url: `/api/v1/admin-accounts/${accountId}`,
    headers: { origin: ORIGIN, cookie, 'if-match': etag },
    payload: { status },
  });
}

function getLoginStatuses(cookie: string, tenantId: string) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/developer/customers/${tenantId}/employee-login-statuses`,
    headers: { cookie },
  });
}

async function employeeRow(id: string) {
  return (
    await test.database.query<{
      version: number;
      status: string;
      name: string;
      phone: string;
      is_owner: boolean;
    }>('SELECT version, status, name, phone, is_owner FROM employee WHERE id=$1', [id])
  ).rows[0]!;
}

async function passwordRow(employeeId: string) {
  return (
    await test.database.query<{
      password_hash: string;
      must_change_password: boolean;
      password_expires_at: Date | string | null;
      password_changed_at: Date | string;
    }>(
      `SELECT password_hash, must_change_password, password_expires_at, password_changed_at
         FROM employee_password WHERE employee_id=$1`,
      [employeeId],
    )
  ).rows[0];
}

async function activeSessionRows(tenantId: string, employeeId: string) {
  return (
    await test.database.query<{ id: string }>(
      'SELECT id FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL ORDER BY id',
      [tenantId, employeeId],
    )
  ).rows;
}

async function auditFor(requestId: string, action = ISSUE_ACTION) {
  return (
    await test.database.query<{
      action: string;
      result: string;
      error_code: string | null;
      actor_type: string;
      actor_id: string;
      credential_id: string | null;
      object_id: string | null;
      changes: string | null;
    }>(
      `SELECT action, result, error_code, actor_type, actor_id, credential_id, object_id,
              changes::text AS changes
         FROM audit_log WHERE request_id=$1 AND action=$2`,
      [requestId, action],
    )
  ).rows;
}

beforeEach(async () => {
  // 权限/状态变化会撤销旧会话：每个用例开始前按夹具最终配置重建共享账号会话。
  for (const key of Object.keys(A)) {
    A[key] = await rotateAdminSession(A[key]!);
  }
});

async function assertNoIssueSideEffects(requestId: string, employeeId: string, exp: string) {
  const employee = await employeeRow(employeeId);
  expect(employee.version, 'rejected request must not bump employee version').toBe(exp);
  const audits = await auditFor(requestId);
  expect(audits.some((row) => row.result === 'success')).toBe(false);
}

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  await insertTenant(T1, '合成客户甲');
  await insertTenant(T2, '合成客户乙');
  await insertTenant(T_DISABLED, '停用客户', '停用');
  await insertTenant(T_PRIMARY, '首主绑定客户');

  E.normal = await insertEmployee({ tenantId: T1, no: '100001', name: '李普通', phone: nextPhone() });
  E.normalOther = await insertEmployee({ tenantId: T1, no: '100002', name: '周旁邻', phone: nextPhone() });
  E.rand = await insertEmployee({ tenantId: T1, no: '100003', name: '钱随机', phone: nextPhone() });
  E.expire = await insertEmployee({ tenantId: T1, no: '100004', name: '孙过期', phone: nextPhone() });
  E.dual = await insertEmployee({ tenantId: T1, no: '100005', name: '吴双身份', phone: nextPhone() });
  E.owner = await insertEmployee({
    tenantId: T1,
    no: '100006',
    name: '郑老板',
    phone: nextPhone(),
    isOwner: true,
  });
  E.stopped = await insertEmployee({
    tenantId: T1,
    no: '100007',
    name: '王停用',
    phone: nextPhone(),
    status: '停用',
  });
  E.stale = await insertEmployee({ tenantId: T1, no: '100008', name: '冯旧版', phone: nextPhone() });
  E.fail = await insertEmployee({ tenantId: T1, no: '100009', name: '陈回滚', phone: nextPhone() });
  E.low = await insertEmployee({ tenantId: T1, no: '100010', name: '褚低权', phone: nextPhone() });
  E.authTarget = await insertEmployee({ tenantId: T1, no: '100011', name: '卫授权', phone: nextPhone() });
  E.dynamic = await insertEmployee({ tenantId: T1, no: '100012', name: '蒋撤权', phone: nextPhone() });
  E.other = await insertEmployee({ tenantId: T2, no: '100001', name: '沈外户', phone: nextPhone() });
  E.tenantDisabled = await insertEmployee({
    tenantId: T_DISABLED,
    no: '100001',
    name: '韩停户',
    phone: nextPhone(),
  });
  E.primaryMismatch = await insertEmployee({
    tenantId: T_PRIMARY,
    no: '100001',
    name: '杨首主',
    phone: nextPhone(),
    isOwner: true,
  });
  // 让 primary_owner_employee_id 命中一个 is_owner=false 的员工（模拟脏/历史归属仍必须拒绝）。
  await db.query('UPDATE tenant SET primary_owner_employee_id=$1 WHERE id=$2', [
    E.primaryMismatch!.id,
    T_PRIMARY,
  ]);
  await db.query('UPDATE employee SET is_owner=false WHERE id=$1', [E.primaryMismatch!.id]);
  // T1 的有效主账号历史：owner 为张老板。
  await db.query('UPDATE tenant SET primary_owner_employee_id=$1 WHERE id=$2', [
    E.owner!.id,
    T1,
  ]);

  // 普通员工已有旧密码与旧业务会话（一活一已撤销）；旁邻员工会话用于验证不受影响。
  await db.query(
    `INSERT INTO employee_password
       (employee_id, tenant_id, password_hash, must_change_password, password_expires_at,
        password_changed_at, updated_at)
     VALUES ($1,$2,'old-hash-normal-marker',false,NULL,now(),now())`,
    [E.normal!.id, T1],
  );
  await insertEmployeeSession({
    tenantId: T1,
    employeeId: E.normal!.id,
    issuedAt: '2026-01-10T08:00:00.000Z',
    lastSeenAt: '2026-01-10T08:05:00.000Z',
    token: 'employee-token-normal-active',
  });
  await insertEmployeeSession({
    tenantId: T1,
    employeeId: E.normal!.id,
    issuedAt: '2026-01-01T08:00:00.000Z',
    revokedAt: '2026-01-02T08:00:00.000Z',
  });
  await insertEmployeeSession({
    tenantId: T1,
    employeeId: E.normalOther!.id,
    issuedAt: '2026-01-10T09:00:00.000Z',
    token: 'employee-token-normal-other',
  });

  // 双身份普通员工：同号管理员侧密码/会话/授权与员工权限数据都必须不受签发影响。
  await db.query("INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'甲公司','0001')", [
    randomUUID(),
    T1,
  ]);
  const c1 = randomUUID();
  const p1 = randomUUID();
  await db.query("INSERT INTO company(id,tenant_id,name,code) VALUES ($1,$2,'双身份公司','0002')", [
    c1,
    T1,
  ]);
  await db.query("INSERT INTO position(id,tenant_id,name) VALUES ($1,$2,'双身份岗位')", [p1, T1]);
  await db.query(
    "INSERT INTO employee_company_position(tenant_id,employee_id,company_id,position_id) VALUES ($1,$2,$3,$4)",
    [T1, E.dual!.id, c1, p1],
  );
  await db.query(
    `INSERT INTO position_permission(tenant_id,position_id,domain,action,granted)
     VALUES ($1,$2,'sales','read',true)`,
    [T1, p1],
  );
  await db.query(
    `INSERT INTO employee_permission_override(tenant_id,employee_id,domain,action,granted,operator_id)
     VALUES ($1,$2,'sales','delete',false,$2)`,
    [T1, E.dual!.id],
  );
  await grantDualIdentity(db, { phone: E.dual!.phone, employeeId: E.dual!.id });
  const dualSessionToken = randomBytes(32).toString('hex');
  const dualAdminId = randomUUID();
  await db.query(
    `INSERT INTO admin_account(id,name,phone,status,can_create,can_update)
     VALUES ($1,'双身份管理员',$2,'active',false,false)`,
    [dualAdminId, E.dual!.phone],
  );
  await db.query(
    `INSERT INTO admin_password(admin_account_id,password_hash,must_change_password,password_changed_at,created_at,updated_at)
     VALUES ($1,'admin-password-hash-marker',false,now(),now(),now())`,
    [dualAdminId],
  );
  await db.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), dualAdminId, hashSessionToken(dualSessionToken)],
  );
  A.dualAdmin = {
    id: dualAdminId,
    phone: E.dual!.phone,
    token: dualSessionToken,
    sessionId: randomUUID(),
    cookie: 'qingdan_admin_session=' + dualSessionToken,
  };
  await insertEmployeeSession({
    tenantId: T1,
    employeeId: E.dual!.id,
    issuedAt: '2026-01-12T08:00:00.000Z',
    token: 'employee-token-dual-active',
    ip: '203.0.113.81',
    userAgent: 'DualEmpUA/1.0',
  });

  // 旧密码/旧会话初始状态（回滚与随机性测试）。
  await db.query(
    `INSERT INTO employee_password
       (employee_id, tenant_id, password_hash, must_change_password, password_expires_at,
        password_changed_at, updated_at)
     VALUES ($1,$2,'old-hash-fail-marker',false,NULL,now(),now())`,
    [E.fail!.id, T1],
  );
  await insertEmployeeSession({
    tenantId: T1,
    employeeId: E.fail!.id,
    issuedAt: '2026-01-11T08:00:00.000Z',
  });

  A.main = await insertAdmin({
    name: '预置主账号',
    provisionedKind: 'main',
    perms: ALL_SEVEN,
    canReadCustomerAccounts: true,
    canReadAccess: true,
    canUpdateAccess: true,
    canReadEmployeeLogin: true,
    canIssueEmployeePassword: true,
  });
  A.legacyAll = await insertAdmin({
    name: '旧全权维护',
    provisionedKind: null,
    perms: ALL_SEVEN,
    canReadCustomerAccounts: true,
    canReadAccess: true,
    canUpdateAccess: true,
    canReadEmployeeLogin: true,
    canIssueEmployeePassword: true,
  });
  A.issuanceOnly = await insertAdmin({
    name: '仅签发权',
    provisionedKind: null,
    canIssueEmployeePassword: true,
  });
  A.customerOnly = await insertAdmin({
    name: '仅目录读',
    provisionedKind: null,
    canReadCustomerAccounts: true,
  });
  A.loginReadOnly = await insertAdmin({
    name: '仅登录读',
    provisionedKind: null,
    canReadCustomerAccounts: true,
    canReadEmployeeLogin: true,
  });
  A.dynamic = await insertAdmin({
    name: '动态签发',
    provisionedKind: null,
    canReadCustomerAccounts: true,
    canIssueEmployeePassword: true,
  });
  A.disabled = await insertAdmin({
    name: '停用运维',
    provisionedKind: null,
    status: 'disabled',
    canReadCustomerAccounts: true,
    canIssueEmployeePassword: true,
  });
  A.otherAccess = await insertAdmin({
    name: '另维护者',
    provisionedKind: null,
    canReadCustomerAccounts: true,
    canReadAccess: true,
    canUpdateAccess: true,
  });

  app = buildApp({
    config: testConfig({
      publicBaseUrl: ORIGIN,
      employeePasswordLoginEnabled: true,
    }),
    database: db,
    tenantWriteDatabase: db,
  });
  await app.ready();
  disabledApp = buildApp({
    config: testConfig({
      publicBaseUrl: ORIGIN,
      employeePasswordLoginEnabled: false,
    }),
    database: db,
    tenantWriteDatabase: db,
  });
  await disabledApp.ready();
});

afterAll(async () => {
  await app?.close();
  await disabledApp?.close();
  await test?.database.close();
});

describe('签发权限独立开关：主账号逐人授予预置停用子账号', () => {
  it('只有预置主账号本人可开关；强 If-Match、停用前提、逐项审计、会话撤销、七项互不影响', async () => {
    const sub = await insertAdmin({
      name: '预置子账号甲',
      provisionedKind: 'sub',
      status: 'disabled',
      canReadCustomerAccounts: false,
      canIssueEmployeePassword: false,
    });
    const staleSubSession = await adminSessionFor(sub.id);
    const snapshotBefore = await app.inject({
      url: `/api/v1/admin-accounts/${sub.id}/permissions`,
      headers: { cookie: A.main!.cookie },
    });
    expect(snapshotBefore.statusCode, snapshotBefore.body).toBe(200);
    expect(snapshotBefore.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 1,
      permissions: [],
      canIssueEmployeePassword: false,
    });

    // 校验/版本/体严格。
    expect((await grantIssuePermission(A.main!.cookie, sub.id, undefined, true)).statusCode).toBe(428);
    expect((await grantIssuePermission(A.main!.cookie, sub.id, 'W/"1"', true)).statusCode).toBe(409);
    expect((await grantIssuePermission(A.main!.cookie, sub.id, '"9"', true)).statusCode).toBe(409);
    const invalidBody = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${sub.id}/employee-password-grant`,
      headers: { origin: ORIGIN, cookie: A.main!.cookie, 'if-match': '"1"' },
      payload: { granted: true, permissions: [] },
    });
    expect(invalidBody.statusCode).toBe(422);

    const requestId = 'req-grant-' + randomUUID();
    const granted = await grantIssuePermission(A.main!.cookie, sub.id, '"1"', true, requestId);
    expect(granted.statusCode, granted.body).toBe(200);
    expect(granted.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 2,
      permissions: [],
      canIssueEmployeePassword: true,
    });
    expect(granted.headers.etag).toBe('"2"');
    expect(granted.headers['cache-control']).toBe('no-store');
    expect(
      (
        await test.database.query('SELECT revoked_at FROM admin_session WHERE id=$1', [
          staleSubSession.sessionId,
        ])
      ).rows[0]!.revoked_at,
    ).not.toBeNull();
    const grantAudit = await auditFor(requestId, GRANT_ACTION);
    expect(grantAudit).toHaveLength(1);
    expect(grantAudit[0]).toMatchObject({
      action: GRANT_ACTION,
      result: 'success',
      actor_type: 'platform',
      actor_id: 'platform:' + A.main!.id,
      object_id: sub.id,
    });
    expect(grantAudit[0]!.changes).toContain('developer_employee_password.update');
    expect(grantAudit[0]!.changes).toContain('"granted": true');
    expect(grantAudit[0]!.changes).toContain('"version": 2');
    expect(grantAudit[0]!.changes).not.toMatch(/1\d{10}/);
    expect(grantAudit[0]!.changes).not.toContain(sub.phone);
    expect(grantAudit[0]!.changes).not.toContain(sub.name);

    // 同值重复为幂等 no-op；已有读快照准确反映状态。
    const unchanged = await grantIssuePermission(A.main!.cookie, sub.id, '"2"', true);
    expect(unchanged.statusCode, unchanged.body).toBe(200);
    expect(unchanged.json().version).toBe(2);
    expect(unchanged.json().canIssueEmployeePassword).toBe(true);
    const snapshotAfter = await app.inject({
      url: `/api/v1/admin-accounts/${sub.id}/permissions`,
      headers: { cookie: A.main!.cookie },
    });
    expect(snapshotAfter.json()).toMatchObject({
      version: 2,
      permissions: [],
      canIssueEmployeePassword: true,
    });

    // 七项授权接口不会透传/开关此权限：修改七项后签发开关保持 true。
    const seven = await patchSevenPermissions(A.main!.cookie, sub.id, ['developer_tenants.create'], '"2"');
    expect(seven.statusCode, seven.body).toBe(200);
    expect(seven.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 3,
      permissions: ['developer_tenants.create'],
      canIssueEmployeePassword: true,
    });
    // 开关回 false 不改七项。
    const off = await grantIssuePermission(A.main!.cookie, sub.id, '"3"', false);
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 4,
      permissions: ['developer_tenants.create'],
      canIssueEmployeePassword: false,
    });
    // 原七项 PATCH 带签发权限字段/scope 一律拒绝。
    const rejectNewScope = await patchSevenPermissions(
      A.main!.cookie,
      sub.id,
      ['developer_employee_password.update'],
      '"4"',
    );
    expect(rejectNewScope.statusCode).toBe(422);
    const rejectExtraField = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin-accounts/${sub.id}/permissions`,
      headers: { origin: ORIGIN, cookie: A.main!.cookie, 'if-match': '"4"' },
      payload: { permissions: [], canIssueEmployeePassword: true },
    });
    expect(rejectExtraField.statusCode).toBe(422);

    // 启用规则：空七项即使已授签发权也不能启用；先停用再授再单独启用。
    const clearSeven = await patchSevenPermissions(A.main!.cookie, sub.id, [], '"4"');
    expect(clearSeven.statusCode, clearSeven.body).toBe(200);
    expect(clearSeven.json()).toEqual({
      accountId: sub.id,
      status: 'disabled',
      version: 5,
      permissions: [],
      canIssueEmployeePassword: false,
    });
    const emptyEnable = await patchAdminStatus(A.main!.cookie, sub.id, 'active', '"5"');
    expect(emptyEnable.statusCode).toBe(409);
    const setSeven = await patchSevenPermissions(
      A.main!.cookie,
      sub.id,
      ['developer_customer_accounts.read', 'developer_tenants.create'],
      '"5"',
    );
    expect(setSeven.statusCode, setSeven.body).toBe(200);
    expect(setSeven.json().canIssueEmployeePassword).toBe(false);
    expect(setSeven.json().version).toBe(6);
    const enabled = await patchAdminStatus(A.main!.cookie, sub.id, 'active', '"6"');
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json()).toMatchObject({ id: sub.id, status: 'active', version: 7 });
    // 启用中不能改开关（必须先停用）。
    const activeGrant = await grantIssuePermission(A.main!.cookie, sub.id, '"7"', true);
    expect(activeGrant.statusCode).toBe(409);
    expect((activeGrant.json() as { code: string }).code).toBe('STATE_CONFLICT');
    const disabled = await patchAdminStatus(A.main!.cookie, sub.id, 'disabled', '"7"');
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(disabled.json().version).toBe(8);
    const grantOnDisabled = await grantIssuePermission(A.main!.cookie, sub.id, '"8"', true);
    expect(grantOnDisabled.statusCode, grantOnDisabled.body).toBe(200);
    expect(grantOnDisabled.json().version).toBe(9);
    expect(grantOnDisabled.json().permissions).toEqual([
      'developer_customer_accounts.read',
      'developer_tenants.create',
    ]);
    expect(grantOnDisabled.json().canIssueEmployeePassword).toBe(true);
  });

  it('非主账号/缺授权/本人/主账号/primary/普通运维/不存在/启用中/旧版本全部拒绝且无副作用', async () => {
    const target = await insertAdmin({
      name: '预置子账号乙',
      provisionedKind: 'sub',
      status: 'disabled',
    });
    const activeSub = await insertAdmin({
      name: '预置子账号丙',
      provisionedKind: 'sub',
      status: 'active',
      perms: ['developer_customer_accounts.read'],
    });
    const legacy = await insertAdmin({
      name: '普通运维丁',
      provisionedKind: null,
      status: 'disabled',
    });
    const primarySub = await insertAdmin({
      name: '预置子账号戊',
      provisionedKind: 'sub',
      status: 'disabled',
    });
    await test.database.query('INSERT INTO developer_read_primary(account_id) VALUES ($1)', [
      primarySub.id,
    ]);

    const cases: Array<{ cookie?: string; targetId: string; etag?: string; expected: number }> = [
      { cookie: A.main!.cookie, targetId: A.main!.id, etag: '"1"', expected: 403 },
      { cookie: A.main!.cookie, targetId: legacy.id, etag: '"1"', expected: 403 },
      { cookie: A.main!.cookie, targetId: primarySub.id, etag: '"1"', expected: 403 },
      { cookie: A.main!.cookie, targetId: activeSub.id, etag: '"1"', expected: 409 },
      { cookie: A.main!.cookie, targetId: randomUUID(), etag: '"1"', expected: 404 },
      { cookie: A.main!.cookie, targetId: target.id, etag: '"9"', expected: 409 },
      { cookie: A.legacyAll!.cookie, targetId: target.id, etag: '"1"', expected: 403 },
      { cookie: A.otherAccess!.cookie, targetId: target.id, etag: '"1"', expected: 403 },
      { cookie: A.issuanceOnly!.cookie, targetId: target.id, etag: '"1"', expected: 403 },
      { cookie: A.customerOnly!.cookie, targetId: target.id, etag: '"1"', expected: 403 },
      { cookie: undefined, targetId: target.id, etag: '"1"', expected: 401 },
    ];
    for (const item of cases) {
      const response = await grantIssuePermission(
        item.cookie,
        item.targetId,
        item.etag,
        true,
        'req-grant-deny-' + randomUUID(),
      );
      expect(response.statusCode, JSON.stringify(item)).toBe(item.expected);
    }
    await test.database.query('DELETE FROM developer_read_primary');
    // 子账号即使自身拥有全部权限也不是预置主账号本人，不能转授/自授。
    const subWithAll = await insertAdmin({
      name: '全权子账号',
      provisionedKind: 'sub',
      status: 'active',
      perms: ALL_SEVEN,
      canReadCustomerAccounts: true,
      canReadAccess: true,
      canUpdateAccess: true,
      canIssueEmployeePassword: true,
    });
    expect(
      (await grantIssuePermission(subWithAll.cookie, target.id, '"1"', true)).statusCode,
    ).toBe(403);
    // 目标与审计状态零副作用。
    const targetRow = (
      await test.database.query('SELECT status, version, can_issue_employee_password FROM admin_account WHERE id=$1', [
        target.id,
      ])
    ).rows[0];
    expect(targetRow).toEqual({ status: 'disabled', version: 1, can_issue_employee_password: false });

    // 主账号缺少 developer_access.update 或该签发权限时不得开关（CLI 撤/补）。
    let currentMain = A.main!;
    try {
      const beforeRevoke = currentMain;
      await changeScopeGrant(test.database, A.main!.id, 'developer_access.update', false);
      // 权限变化撤销旧会话且不可复活；用新会话说实际 403。
      expect(
        (await grantIssuePermission(beforeRevoke.cookie, target.id, '"1"', true)).statusCode,
      ).toBe(401);
      currentMain = await rotateAdminSession(beforeRevoke);
      expect(
        (await grantIssuePermission(currentMain.cookie, target.id, '"1"', true)).statusCode,
      ).toBe(403);
      await changeScopeGrant(test.database, A.main!.id, 'developer_access.update', true);
      expect(
        (await grantIssuePermission(currentMain.cookie, target.id, '"1"', true)).statusCode,
      ).toBe(401);
      currentMain = await rotateAdminSession(currentMain);
      await changeScopeGrant(test.database, A.main!.id, 'developer_employee_password.update', false);
      expect(
        (await grantIssuePermission(currentMain.cookie, target.id, '"1"', true)).statusCode,
      ).toBe(401);
      currentMain = await rotateAdminSession(currentMain);
      expect(
        (await grantIssuePermission(currentMain.cookie, target.id, '"1"', true)).statusCode,
      ).toBe(403);
    } finally {
      await changeScopeGrant(test.database, A.main!.id, 'developer_employee_password.update', true);
      await changeScopeGrant(test.database, A.main!.id, 'developer_access.update', true);
      // 恢复权限也会撤销旧会话；重建最终配置下的新会话并确认旧会话不可复活。
      const stale = currentMain;
      A.main = await rotateAdminSession(stale);
      expect(
        (await grantIssuePermission(stale.cookie, target.id, '"1"', true)).statusCode,
      ).toBe(401);
    }
    const still = (
      await test.database.query('SELECT status, version, can_issue_employee_password FROM admin_account WHERE id=$1', [
        target.id,
      ])
    ).rows[0];
    expect(still).toEqual({ status: 'disabled', version: 1, can_issue_employee_password: false });
  });

  it('被授予签发权的预置子账号可单独启用并签发；无目录读或未授签发权仍拒绝', async () => {
    const sub = await insertAdmin({
      name: '可签发子账号',
      provisionedKind: 'sub',
      status: 'disabled',
    });
    const g1 = await grantIssuePermission(A.main!.cookie, sub.id, '"1"', true);
    expect(g1.statusCode, g1.body).toBe(200);
    // 七项仍空不能启用。
    expect((await patchAdminStatus(A.main!.cookie, sub.id, 'active', '"2"')).statusCode).toBe(409);
    // 只给目录读 + 其他七项，不含签发权限时启用后也不能签发。
    const seven = await patchSevenPermissions(
      A.main!.cookie,
      sub.id,
      ['developer_customer_accounts.read', 'developer_tenants.create'],
      '"2"',
    );
    expect(seven.statusCode).toBe(200);
    const revokeIssue = await grantIssuePermission(A.main!.cookie, sub.id, '"3"', false);
    expect(revokeIssue.statusCode).toBe(200);
    const enabled = await patchAdminStatus(A.main!.cookie, sub.id, 'active', '"4"');
    expect(enabled.statusCode, enabled.body).toBe(200);
    const subCookie = await adminSessionFor(sub.id);
    const denied = await postIssue(subCookie.cookie, T1, E.authTarget!.id, '"1"', { confirm: true });
    expect(denied.statusCode).toBe(403);
    // 单独授予签发权（需先停用）后启用，子账号可签发。
    expect((await patchAdminStatus(A.main!.cookie, sub.id, 'disabled', '"5"')).statusCode).toBe(200);
    expect((await grantIssuePermission(A.main!.cookie, sub.id, '"6"', true)).statusCode).toBe(200);
    expect((await patchAdminStatus(A.main!.cookie, sub.id, 'active', '"7"')).statusCode).toBe(200);
    const subCookie2 = await adminSessionFor(sub.id);
    const requestId = 'req-sub-issue-' + randomUUID();
    const ok = await postIssue(
      subCookie2.cookie,
      T1,
      E.authTarget!.id,
      '"1"',
      { confirm: true },
      requestId,
    );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ tenantId: T1, employeeId: E.authTarget!.id, version: 2 });
    expect(typeof ok.json().temporaryPassword).toBe('string');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect((await auditFor(requestId))[0]).toMatchObject({ result: 'success' });
  });
});

describe('普通员工临时密码签发：权限、校验、目标拒绝与原子性', () => {
  it('权限/开关/强 If-Match/确认体严格；无权或关闭时不签发且写失败审计', async () => {
    const before = await employeeRow(E.dynamic!.id);
    // 缺 If-Match 428、格式冲突 409、非法确认体或客户端自定义字段 422。
    expect(
      (await postIssue(A.main!.cookie, T1, E.dynamic!.id, undefined, { confirm: true })).statusCode,
    ).toBe(428);
    expect(
      (await postIssue(A.main!.cookie, T1, E.dynamic!.id, 'W/"1"', { confirm: true })).statusCode,
    ).toBe(409);
    for (const body of [
      {},
      { confirm: false },
      { confirm: true, password: 'client-password' },
      { confirm: true, ttlMinutes: 60 },
      { confirm: true, phone: E.dynamic!.phone },
      { confirm: true, employeeIds: [E.dynamic!.id] },
    ]) {
      const res = await postIssue(A.main!.cookie, T1, E.dynamic!.id, '"1"', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(422);
    }

    // 缺目录读（即使有签发权）、缺签发权（即使有目录读/登录读）、停用/员工/匿名均拒绝。
    const deniedRequestId = 'req-issue-denied-' + randomUUID();
    const denied = await postIssue(
      A.issuanceOnly!.cookie,
      T1,
      E.dynamic!.id,
      '"1"',
      { confirm: true },
      deniedRequestId,
    );
    expect(denied.statusCode).toBe(403);
    const deniedAudit = await auditFor(deniedRequestId);
    expect(deniedAudit).toHaveLength(1);
    expect(deniedAudit[0]).toMatchObject({
      result: 'fail',
      error_code: 'FORBIDDEN',
      changes: null,
      actor_id: 'platform:' + A.issuanceOnly!.id,
    });
    for (const cookie of [
      A.customerOnly!.cookie,
      A.loginReadOnly!.cookie,
      A.otherAccess!.cookie,
    ]) {
      expect((await postIssue(cookie, T1, E.dynamic!.id, '"1"')).statusCode).toBe(403);
    }
    expect(
      (await postIssue('qingdan_session=employee-token-normal-active', T1, E.dynamic!.id, '"1"'))
        .statusCode,
    ).toBe(401);
    expect((await postIssue(undefined, T1, E.dynamic!.id, '"1"')).statusCode).toBe(401);
    const swapped = await app.inject({
      method: 'POST',
      url: `/api/v1/developer/customers/${T1}/employees/${E.dynamic!.id}/temporary-password`,
      headers: { origin: ORIGIN, cookie: A.main!.cookie, authorization: 'Bearer synthetic', 'if-match': '"1"' },
      payload: { confirm: true },
    });
    expect(swapped.statusCode).toBe(401);

    // 仅开启 employeePasswordLoginEnabled 时可签发。
    const disabledFeature = await postIssue(
      A.main!.cookie,
      T1,
      E.dynamic!.id,
      '"1"',
      { confirm: true },
      'req-issue-flag-off',
      disabledApp,
    );
    expect(disabledFeature.statusCode).toBe(403);
    expect(await employeeRow(E.dynamic!.id)).toEqual(before);
    expect(await passwordRow(E.dynamic!.id)).toBeUndefined();
    expect(await activeSessionRows(T1, E.dynamic!.id)).toHaveLength(0);

    // 动态撤权：先可签发，CLI 撤销签发权后拒绝且不改状态。
    const first = await postIssue(A.dynamic!.cookie, T1, E.dynamic!.id, '"1"', { confirm: true });
    expect(first.statusCode, first.body).toBe(200);
    const afterIssue = await passwordRow(E.dynamic!.id);
    let currentDynamic = A.dynamic!;
    try {
      const beforeRevoke = currentDynamic;
      await changeScopeGrant(test.database, A.dynamic!.id, 'developer_employee_password.update', false);
      // 撤权撤销旧会话且不可复活；用新会话说实际 403 且不改状态。
      expect(
        (await postIssue(beforeRevoke.cookie, T1, E.dynamic!.id, '"2"', { confirm: true })).statusCode,
      ).toBe(401);
      currentDynamic = await rotateAdminSession(beforeRevoke);
      expect(
        (await postIssue(currentDynamic.cookie, T1, E.dynamic!.id, '"2"', { confirm: true })).statusCode,
      ).toBe(403);
    } finally {
      await changeScopeGrant(test.database, A.dynamic!.id, 'developer_employee_password.update', true);
      const stale = currentDynamic;
      A.dynamic = await rotateAdminSession(stale);
      expect(
        (await postIssue(stale.cookie, T1, E.dynamic!.id, '"2"', { confirm: true })).statusCode,
      ).toBe(401);
    }
    expect(await employeeRow(E.dynamic!.id)).toMatchObject({ version: 2 });
    expect(await passwordRow(E.dynamic!.id)).toEqual(afterIssue);
  });

  it('只允许同户在职普通员工：owner/primary_owner_employee_id/停用/跨户/停户/旧版本均拒绝且零副作用', async () => {
    const cases: Array<{
      label: string;
      tenantId: string;
      emp: Emp;
      etag: string;
      expected: number;
      requestId: string;
    }> = [
      {
        label: 'is_owner',
        tenantId: T1,
        emp: E.owner!,
        etag: '"1"',
        expected: 409,
        requestId: 'req-issue-owner-' + randomUUID(),
      },
      {
        label: 'primary_owner_employee_id',
        tenantId: T_PRIMARY,
        emp: E.primaryMismatch!,
        etag: '"1"',
        expected: 409,
        requestId: 'req-issue-primary-' + randomUUID(),
      },
      {
        label: 'employee disabled',
        tenantId: T1,
        emp: E.stopped!,
        etag: '"1"',
        expected: 409,
        requestId: 'req-issue-stopped-' + randomUUID(),
      },
      {
        label: 'tenant disabled',
        tenantId: T_DISABLED,
        emp: E.tenantDisabled!,
        etag: '"1"',
        expected: 409,
        requestId: 'req-issue-tdis-' + randomUUID(),
      },
      {
        label: 'cross tenant',
        tenantId: T1,
        emp: E.other!,
        etag: '"1"',
        expected: 404,
        requestId: 'req-issue-cross-' + randomUUID(),
      },
      {
        label: 'stale version',
        tenantId: T1,
        emp: E.stale!,
        etag: '"9"',
        expected: 409,
        requestId: 'req-issue-stale-' + randomUUID(),
      },
    ];
    for (const item of cases) {
      const before = await employeeRow(item.emp.id);
      const beforePassword = await passwordRow(item.emp.id);
      const beforeSessions = await activeSessionRows(item.emp.tenantId, item.emp.id);
      const res = await postIssue(
        A.main!.cookie,
        item.tenantId,
        item.emp.id,
        item.etag,
        { confirm: true },
        item.requestId,
      );
      expect(res.statusCode, item.label + ' ' + res.body).toBe(item.expected);
      expect(await employeeRow(item.emp.id), item.label).toEqual(before);
      expect(await passwordRow(item.emp.id), item.label).toEqual(beforePassword);
      expect(await activeSessionRows(item.emp.tenantId, item.emp.id), item.label).toEqual(
        beforeSessions,
      );
      const audits = await auditFor(item.requestId);
      expect(audits.some((row) => row.result === 'success'), item.label).toBe(false);
    }
    // 租户/员工不存在、非法 UUID。
    expect((await postIssue(A.main!.cookie, randomUUID(), E.normal!.id, '"1"')).statusCode).toBe(404);
    expect((await postIssue(A.main!.cookie, T1, randomUUID(), '"1"')).statusCode).toBe(404);
    expect((await postIssue(A.main!.cookie, 'bad', E.normal!.id, '"1"')).statusCode).toBe(422);
    expect((await postIssue(A.main!.cookie, T1, 'bad', '"1"')).statusCode).toBe(422);
    await assertNoIssueSideEffects('never-created', E.stale!.id, 1);
  });

  it('成功签发：安全随机、固定 24h、首登强改、撤销旧业务会话、版本前进、审计脱敏', async () => {
    const beforeEmployee = await employeeRow(E.normal!.id);
    const beforeOtherSession = await activeSessionRows(T1, E.normalOther!.id);
    const beforePassword = await passwordRow(E.normal!.id);
    const requestId = 'req-issue-success-' + randomUUID();
    const res = await postIssue(
      A.main!.cookie,
      T1,
      E.normal!.id,
      '"1"',
      { confirm: true },
      requestId,
    );
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      tenantId: string;
      employeeId: string;
      version: number;
      temporaryPassword: string;
      expiresAt: string;
    };
    expect(Object.keys(body).sort()).toEqual([
      'employeeId',
      'expiresAt',
      'temporaryPassword',
      'tenantId',
      'version',
    ]);
    expect(body).toMatchObject({ tenantId: T1, employeeId: E.normal!.id, version: 2 });
    const tempPassword = body.temporaryPassword;
    expect(tempPassword.length).toBeGreaterThanOrEqual(8);
    expect(tempPassword.length).toBeLessThanOrEqual(128);
    expect(tempPassword.trim()).toBe(tempPassword);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain(E.normal!.phone);
    expect(res.body).not.toContain(E.normal!.name);
    expect(res.body).not.toContain('old-hash-normal-marker');
    expect(res.body).not.toContain('passwordHash');
    // 固定 24 小时（允许极小执行时间误差）。
    const expiresMs = new Date(body.expiresAt).getTime();
    const diffHours = (expiresMs - Date.now()) / 3_600_000;
    expect(diffHours).toBeGreaterThan(23.95);
    expect(diffHours).toBeLessThanOrEqual(24.01);

    const afterEmployee = await employeeRow(E.normal!.id);
    expect(afterEmployee.version).toBe(2);
    expect(afterEmployee).toMatchObject({
      status: beforeEmployee.status,
      name: beforeEmployee.name,
      phone: beforeEmployee.phone,
      is_owner: beforeEmployee.is_owner,
    });
    const afterPassword = await passwordRow(E.normal!.id);
    expect(afterPassword).toBeDefined();
    expect(afterPassword!.must_change_password).toBe(true);
    expect(afterPassword!.password_hash).not.toBe(tempPassword);
    expect(afterPassword!.password_hash).not.toBe(beforePassword!.password_hash);
    expect(new Date(afterPassword!.password_expires_at!).toISOString()).toBe(body.expiresAt);
    expect(await activeSessionRows(T1, E.normal!.id)).toHaveLength(0);
    // 已被撤销的历史会话仍保留（记录不删），旁邻员工会话不受影响。
    const allNormalSessions = await test.database.query<{ revoked_at: Date | string | null }>(
      'SELECT revoked_at FROM session WHERE tenant_id=$1 AND employee_id=$2 ORDER BY issued_at',
      [T1, E.normal!.id],
    );
    expect(allNormalSessions.rows).toHaveLength(2);
    expect(allNormalSessions.rows.every((row) => row.revoked_at !== null)).toBe(true);
    expect(await activeSessionRows(T1, E.normalOther!.id)).toEqual(beforeOtherSession);

    const audits = await auditFor(requestId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: ISSUE_ACTION,
      result: 'success',
      error_code: null,
      actor_type: 'platform',
      actor_id: 'platform:' + A.main!.id,
      credential_id: A.main!.sessionId,
      object_id: E.normal!.id,
    });
    expect(audits[0]!.changes).toContain(T1);
    expect(audits[0]!.changes).toContain('"version": 2');
    expect(audits[0]!.changes).toContain('24');
    expect(audits[0]!.changes).toContain('mustChange');
    expect(audits[0]!.changes).not.toContain(tempPassword);
    expect(audits[0]!.changes).not.toContain(afterPassword!.password_hash);
    expect(audits[0]!.changes).not.toContain(E.normal!.phone);
    expect(audits[0]!.changes).not.toContain(E.normal!.name);
    expect(audits[0]!.changes).not.toContain('203.0.113.');

    // 登录状态读取显示临时待改 + 旧登录历史仍在；临时密码校验通过但 must_change 不发会话。
    const pendingStatus = await getLoginStatuses(A.main!.cookie, T1);
    expect(pendingStatus.statusCode).toBe(200);
    const normalItem = pendingStatus.json().items.find((i: { id: string }) => i.id === E.normal!.id);
    expect(normalItem).toMatchObject({
      passwordState: 'temporary_pending_change',
      passwordExpiresAt: body.expiresAt,
      hasSuccessfulLogin: true,
    });

    const pendingLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.normal!.phone, password: tempPassword },
    });
    expect(pendingLogin.statusCode, pendingLogin.body).toBe(200);
    expect(pendingLogin.json()).toEqual({ status: 'password_change_required' });
    expect(pendingLogin.headers['set-cookie']).toBeUndefined();
    expect(await activeSessionRows(T1, E.normal!.id)).toHaveLength(0);

    // 首登改密成功签发新会话，状态转已改；旧临时密码失效。
    const changed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/change',
      headers: { origin: ORIGIN },
      payload: { phone: E.normal!.phone, currentPassword: tempPassword, newPassword: FINAL_PASSWORD },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(String(changed.headers['set-cookie'])).toContain('qingdan_session=');
    const changedRow = await passwordRow(E.normal!.id);
    expect(changedRow!.must_change_password).toBe(false);
    expect(changedRow!.password_expires_at).toBeNull();
    expect(await activeSessionRows(T1, E.normal!.id)).toHaveLength(1);
    const changedStatus = await getLoginStatuses(A.main!.cookie, T1);
    const changedItem = changedStatus.json().items.find((i: { id: string }) => i.id === E.normal!.id);
    expect(changedItem).toMatchObject({
      passwordState: 'changed',
      passwordExpiresAt: null,
      hasSuccessfulLogin: true,
    });
    const afterLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.normal!.phone, password: tempPassword },
    });
    expect(afterLogin.statusCode).toBe(401);
  });

  it('随机每次独立、重复同版本冲突零副作用、过期不能用；过期状态可读', async () => {
    const firstRequest = 'req-rand-1-' + randomUUID();
    const first = await postIssue(A.main!.cookie, T1, E.rand!.id, '"1"', { confirm: true }, firstRequest);
    expect(first.statusCode, first.body).toBe(200);
    const p1 = first.json().temporaryPassword as string;
    const rowAfterFirst = await passwordRow(E.rand!.id);
    const employeeAfterFirst = await employeeRow(E.rand!.id);
    // 旧版本重复调用冲突且不改密码/版本/会话。
    const stale = await postIssue(A.main!.cookie, T1, E.rand!.id, '"1"', { confirm: true });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { code: string }).code).toBe('VERSION_CONFLICT');
    expect(await passwordRow(E.rand!.id)).toEqual(rowAfterFirst);
    expect(await employeeRow(E.rand!.id)).toEqual(employeeAfterFirst);
    // 新版本再次签发得到不同临时密码；旧密码无效，新密码可用。
    const second = await postIssue(A.main!.cookie, T1, E.rand!.id, '"2"', { confirm: true });
    expect(second.statusCode, second.body).toBe(200);
    const p2 = second.json().temporaryPassword as string;
    expect(p2).not.toBe(p1);
    expect(second.json().version).toBe(3);
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.rand!.phone, password: p1 },
    });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.rand!.phone, password: p2 },
    });
    expect(newLogin.statusCode).toBe(200);
    expect(newLogin.json()).toEqual({ status: 'password_change_required' });

    // 过期临时密码：不能登录/改密，且登录状态读为 temporary_expired。
    const issued = await postIssue(A.main!.cookie, T1, E.expire!.id, '"1"', { confirm: true });
    expect(issued.statusCode, issued.body).toBe(200);
    const expiredPassword = issued.json().temporaryPassword as string;
    await test.database.query(
      "UPDATE employee_password SET password_expires_at = now() - interval '1 minute' WHERE employee_id=$1",
      [E.expire!.id],
    );
    const expiredLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.expire!.phone, password: expiredPassword },
    });
    expect(expiredLogin.statusCode).toBe(401);
    const expiredChange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/change',
      headers: { origin: ORIGIN },
      payload: {
        phone: E.expire!.phone,
        currentPassword: expiredPassword,
        newPassword: FINAL_PASSWORD,
      },
    });
    expect(expiredChange.statusCode).toBe(401);
    const statusList = await getLoginStatuses(A.main!.cookie, T1);
    const expiredItem = statusList.json().items.find((i: { id: string }) => i.id === E.expire!.id);
    expect(expiredItem).toMatchObject({ passwordState: 'temporary_expired' });
  });

  it('双身份普通员工可签发其员工身份，同号管理员密码/会话/账号/员工权限完全不动', async () => {
    const adminBefore = (
      await test.database.query(
        `SELECT status, name, phone, version, can_create, can_update, can_issue_employee_password
           FROM admin_account WHERE id=$1`,
        [A.dualAdmin!.id],
      )
    ).rows[0];
    const adminPasswordBefore = (
      await test.database.query(
        'SELECT password_hash, must_change_password FROM admin_password WHERE admin_account_id=$1',
        [A.dualAdmin!.id],
      )
    ).rows[0];
    const adminSessionBefore = (
      await test.database.query(
        'SELECT revoked_at FROM admin_session WHERE account_id=$1 ORDER BY id',
        [A.dualAdmin!.id],
      )
    ).rows;
    const positionBefore = (
      await test.database.query('SELECT * FROM position_permission WHERE tenant_id=$1 ORDER BY position_id, domain, action', [T1])
    ).rows;
    const overrideBefore = (
      await test.database.query(
        'SELECT * FROM employee_permission_override WHERE employee_id=$1 ORDER BY domain, action',
        [E.dual!.id],
      )
    ).rows;
    const adminMeBefore = await app.inject({
      url: '/api/v1/developer/auth/me',
      headers: { cookie: A.dualAdmin!.cookie },
    });
    expect(adminMeBefore.statusCode).toBe(200);

    const res = await postIssue(A.main!.cookie, T1, E.dual!.id, '"1"', { confirm: true });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { temporaryPassword: string }).temporaryPassword.length).toBeGreaterThanOrEqual(8);
    expect((await employeeRow(E.dual!.id)).version).toBe(2);
    expect((await passwordRow(E.dual!.id))!.must_change_password).toBe(true);
    expect(await activeSessionRows(T1, E.dual!.id)).toHaveLength(0);

    expect(
      (
        await test.database.query(
          `SELECT status, name, phone, version, can_create, can_update, can_issue_employee_password
             FROM admin_account WHERE id=$1`,
          [A.dualAdmin!.id],
        )
      ).rows[0],
    ).toEqual(adminBefore);
    expect(
      (
        await test.database.query(
          'SELECT password_hash, must_change_password FROM admin_password WHERE admin_account_id=$1',
          [A.dualAdmin!.id],
        )
      ).rows[0],
    ).toEqual(adminPasswordBefore);
    expect(
      (
        await test.database.query(
          'SELECT revoked_at FROM admin_session WHERE account_id=$1 ORDER BY id',
          [A.dualAdmin!.id],
        )
      ).rows,
    ).toEqual(adminSessionBefore);
    expect(
      (
        await test.database.query(
          'SELECT * FROM position_permission WHERE tenant_id=$1 ORDER BY position_id, domain, action',
          [T1],
        )
      ).rows,
    ).toEqual(positionBefore);
    expect(
      (
        await test.database.query(
          'SELECT * FROM employee_permission_override WHERE employee_id=$1 ORDER BY domain, action',
          [E.dual!.id],
        )
      ).rows,
    ).toEqual(overrideBefore);
    const adminMeAfter = await app.inject({
      url: '/api/v1/developer/auth/me',
      headers: { cookie: A.dualAdmin!.cookie },
    });
    expect(adminMeAfter.statusCode).toBe(200);
    // 同号员工用新临时密码走员工侧可登录待改，不影响管理员密码。
    const empLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: {
        phone: E.dual!.phone,
        password: (res.json() as { temporaryPassword: string }).temporaryPassword,
      },
    });
    expect(empLogin.statusCode).toBe(200);
    expect(empLogin.json()).toEqual({ status: 'password_change_required' });
  });

  it('写审计失败时整笔回滚（密码/会话/版本全不变），故障排除后可重试成功', async () => {
    const beforeEmployee = await employeeRow(E.fail!.id);
    const beforePassword = await passwordRow(E.fail!.id);
    const beforeSessions = await activeSessionRows(T1, E.fail!.id);
    const requestId = 'req-issue-audit-fail-' + randomUUID();
    await test.database.query(`CREATE OR REPLACE FUNCTION test_fail_issue_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = '${ISSUE_ACTION}' THEN
          RAISE EXCEPTION 'synthetic audit failure';
        END IF;
        RETURN NEW;
      END;
    $$`);
    await test.database.query(
      'CREATE TRIGGER test_fail_issue_audit_trg BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION test_fail_issue_audit()',
    );
    try {
      const failed = await postIssue(
        A.main!.cookie,
        T1,
        E.fail!.id,
        '"1"',
        { confirm: true },
        requestId,
      );
      expect(failed.statusCode, failed.body).toBe(500);
      expect((failed.json() as { code: string }).code).toBe('INTERNAL_ERROR');
      expect(failed.body).not.toContain('temporaryPassword');
      expect(await employeeRow(E.fail!.id)).toEqual(beforeEmployee);
      expect(await passwordRow(E.fail!.id)).toEqual(beforePassword);
      expect(await activeSessionRows(T1, E.fail!.id)).toEqual(beforeSessions);
      const successAudit = (await auditFor(requestId)).filter((row) => row.result === 'success');
      expect(successAudit).toHaveLength(0);
    } finally {
      await test.database.query('DROP TRIGGER IF EXISTS test_fail_issue_audit_trg ON audit_log');
      await test.database.query('DROP FUNCTION IF EXISTS test_fail_issue_audit()');
    }
    // 故障排除后同版本重试成功，证明失败未推进版本/未留半成品。
    const retry = await postIssue(A.main!.cookie, T1, E.fail!.id, '"1"', { confirm: true });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ tenantId: T1, employeeId: E.fail!.id, version: 2 });
    expect(await activeSessionRows(T1, E.fail!.id)).toHaveLength(0);
  });
});

describe('低权限数据库边界', () => {
  it('qingdan_app 实际 SET ROLE 可完成签发；不能写新授权列/执行授权开关函数；writer 仅固定函数可写', async () => {
    const sub = await insertAdmin({
      name: '低权开关目标',
      provisionedKind: 'sub',
      status: 'disabled',
    });
    const before = await employeeRow(E.low!.id);
    await test.database.query('SET ROLE qingdan_app');
    try {
      const res = await postIssue(
        A.main!.cookie,
        T1,
        E.low!.id,
        '"1"',
        { confirm: true },
        'req-lowpriv-issue',
      );
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { temporaryPassword: string; expiresAt: string; version: number };
      expect(body.version).toBe(2);
      expect(res.headers['cache-control']).toBe('no-store');
      await expect(
        test.database.query('UPDATE admin_account SET can_issue_employee_password=true WHERE id=$1', [
          sub.id,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      const privileges = (
        await test.database.query<{
          col: boolean;
          grantFn: boolean;
        }>(
          `SELECT has_column_privilege(current_user,'admin_account','can_issue_employee_password','UPDATE') AS col,
                  has_function_privilege(current_user,'developer_set_employee_password_grant(uuid,uuid,uuid,boolean,integer,text,text)','EXECUTE') AS "grantFn"`,
        )
      ).rows[0];
      expect(privileges).toEqual({ col: false, grantFn: false });
    } finally {
      await test.database.query('RESET ROLE');
    }
    expect((await employeeRow(E.low!.id)).version).toBe(before.version + 1);
    expect((await passwordRow(E.low!.id))!.must_change_password).toBe(true);

    await test.database.query('SET ROLE qingdan_tenant_writer');
    try {
      const writerPriv = (
        await test.database.query<{ grantFn: boolean }>(
          `SELECT has_function_privilege(current_user,'developer_set_employee_password_grant(uuid,uuid,uuid,boolean,integer,text,text)','EXECUTE') AS "grantFn"`,
        )
      ).rows[0];
      expect(writerPriv).toEqual({ grantFn: true });
      await expect(
        test.database.query('UPDATE admin_account SET can_issue_employee_password=true WHERE id=$1', [
          sub.id,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await test.database.query('RESET ROLE');
    }
    expect(
      (
        await test.database.query(
          'SELECT can_issue_employee_password FROM admin_account WHERE id=$1',
          [sub.id],
        )
      ).rows[0],
    ).toEqual({ can_issue_employee_password: false });
  });
});

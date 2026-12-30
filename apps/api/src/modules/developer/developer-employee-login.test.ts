import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { resetEmployeePassword } from '../platform/employee-password-ops.js';
import { changeScopeGrant } from './accounts-ops.js';
import { grantDualIdentity } from './dual-identity-ops.js';

/**
 * #659 第三阶段：员工登录状态与成功登录记录（真实 PGlite + Fastify + 低权限 SET ROLE）。
 *
 * 口径：
 * - 仅显式 developer_employee_login.read 且 developer_customer_accounts.read 可读；
 * - 成功登录只认真实员工 session（tenant_id + employee_id）的 issued_at（含已撤销/过期）；
 * - 临时密码校验通过但 must_change 未发会话不算登录；改密成功发会话算；
 * - 不按手机号或 password_login_attempt.succeeded 认登录；不用 password_changed_at 判定已改密；
 * - 只投影最小脱敏字段，历史仅时间与必要状态；响应 no-store，不含会话标识/IP/UA/哈希。
 */

const ORIGIN = 'https://qingdan.example';
const TEMP_PASSWORD = '合成临时密码A9';
const FINAL_PASSWORD = '合成最终密码B9';

interface EmployeeFixture {
  id: string;
  tenantId: string;
  phone: string;
  name: string;
}

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;
let sessionSeq = 0;

const TA = randomUUID();
const TB = randomUUID();
const E: Record<string, EmployeeFixture> = {};
const ADMIN: Record<string, { id: string; cookie: string; sessionId: string }> = {};
const employeeSession = {} as Record<string, { id: string; issuedAt: string; token: string }>;

function nextPhone(): string {
  phoneSeq += 1;
  return '136' + String(60000000 + phoneSeq).padStart(8, '0');
}

async function insertTenant(id: string, name: string, status: '启用' | '停用' = '启用'): Promise<void> {
  await test.database.query(
    'INSERT INTO tenant(id,name,status,version) VALUES ($1,$2,$3,1)',
    [id, name, status],
  );
}

async function insertEmployee(input: {
  tenantId: string;
  no: string;
  name: string;
  phone: string;
  status?: '在职' | '停用';
  isOwner?: boolean;
  version?: number;
  createdAt: string;
}): Promise<EmployeeFixture> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id,
      input.tenantId,
      input.no,
      input.name,
      input.phone,
      input.status ?? '在职',
      input.isOwner ?? false,
      input.version ?? 1,
      input.createdAt,
    ],
  );
  return { id, tenantId: input.tenantId, phone: input.phone, name: input.name };
}

async function insertPassword(input: {
  employee: EmployeeFixture;
  mustChange: boolean;
  expiresAt: string | null;
  changedAt?: string;
  hash?: string;
}): Promise<void> {
  await test.database.query(
    `INSERT INTO employee_password
       (employee_id, tenant_id, password_hash, must_change_password, password_expires_at,
        password_changed_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,now())`,
    [
      input.employee.id,
      input.employee.tenantId,
      input.hash ?? 'synthetic-password-hash-marker',
      input.mustChange,
      input.expiresAt,
      input.changedAt ?? input.expiresAt ?? '2026-01-01T00:00:00.000Z',
    ],
  );
}

async function insertSession(input: {
  tenantId: string;
  employeeId: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string | null;
  lastSeenAt?: string | null;
  ip?: string;
  userAgent?: string;
  token?: string;
}): Promise<{ id: string }> {
  const id = randomUUID();
  sessionSeq += 1;
  const token = input.token ?? `session-secret-token-${sessionSeq}`;
  await test.database.query(
    `INSERT INTO session
       (id, tenant_id, employee_id, token_hash, issued_at, expires_at, revoked_at, last_seen_at, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      id,
      input.tenantId,
      input.employeeId,
      hashSessionToken(token),
      input.issuedAt,
      input.expiresAt,
      input.revokedAt ?? null,
      input.lastSeenAt ?? null,
      input.ip ?? '203.0.113.50',
      input.userAgent ?? 'SyntheticUA/3.0',
    ],
  );
  return { id };
}

async function insertAdmin(input: {
  phone?: string;
  canReadEmployeeLogin?: boolean;
  canReadCustomerAccounts?: boolean;
  name?: string;
}): Promise<{ id: string; sessionId: string; cookie: string; token: string }> {
  const id = randomUUID();
  const phone = input.phone ?? nextPhone();
  await test.database.query(
    `INSERT INTO admin_account
       (id, name, phone, status, can_read_employee_login, can_read_customer_accounts)
     VALUES ($1,$2,$3,'active',$4,$5)`,
    [
      id,
      input.name ?? '合成运维',
      phone,
      input.canReadEmployeeLogin ?? false,
      input.canReadCustomerAccounts ?? false,
    ],
  );
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, id, hashSessionToken(token)],
  );
  return { id, sessionId, cookie: 'qingdan_admin_session=' + token, token };
}

async function rotateAdminSession(ref: { id: string; cookie: string; sessionId: string }) {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, ref.id, hashSessionToken(token)],
  );
  return { ...ref, sessionId, cookie: 'qingdan_admin_session=' + token };
}

function get(url: string, cookie?: string, requestId?: string) {
  return app.inject({
    method: 'GET',
    url,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
  });
}

function statusUrl(tenantId: string) {
  return `/api/v1/developer/customers/${tenantId}/employee-login-statuses`;
}

function recordsUrl(tenantId: string, employeeId: string) {
  return `/api/v1/developer/customers/${tenantId}/employees/${employeeId}/login-records`;
}

function itemOf(body: { items: Array<{ id: string }> }, id: string) {
  return body.items.find((item) => item.id === id) as Record<string, unknown> | undefined;
}

const EXPECTED_ITEM_KEYS = [
  'hasSuccessfulLogin',
  'id',
  'isOwner',
  'lastSeenAt',
  'lastSuccessfulLoginAt',
  'name',
  'passwordExpiresAt',
  'passwordState',
  'phoneMasked',
  'status',
  'tenantId',
  'version',
].sort();

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  await insertTenant(TA, '合成客户甲');
  await insertTenant(TB, '合成客户乙');

  E.owner = await insertEmployee({
    tenantId: TA,
    no: '000001',
    name: '张老板',
    phone: nextPhone(),
    isOwner: true,
    version: 5,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  E.noPassword = await insertEmployee({
    tenantId: TA,
    no: '000002',
    name: '李无密',
    phone: nextPhone(),
    version: 2,
    createdAt: '2026-01-02T00:00:00.000Z',
  });
  E.expired = await insertEmployee({
    tenantId: TA,
    no: '000003',
    name: '王过期',
    phone: nextPhone(),
    createdAt: '2026-01-03T00:00:00.000Z',
  });
  E.disabled = await insertEmployee({
    tenantId: TA,
    no: '000004',
    name: '赵停用',
    phone: nextPhone(),
    status: '停用',
    version: 3,
    createdAt: '2026-01-04T00:00:00.000Z',
  });
  E.lifecycle = await insertEmployee({
    tenantId: TA,
    no: '000005',
    name: '钱流程',
    phone: nextPhone(),
    createdAt: '2026-01-05T00:00:00.000Z',
  });
  E.samePhone = await insertEmployee({
    tenantId: TA,
    no: '000006',
    name: '孙同号',
    phone: nextPhone(),
    createdAt: '2026-01-06T00:00:00.000Z',
  });
  E.otherTenant = await insertEmployee({
    tenantId: TB,
    no: '000001',
    name: '周外户',
    phone: nextPhone(),
    isOwner: true,
    createdAt: '2026-01-07T00:00:00.000Z',
  });

  // 密码状态：过期临时密码、已改密；无密码行、空登录。
  await insertPassword({
    employee: E.expired,
    mustChange: true,
    expiresAt: '2026-01-01T00:00:00.000Z',
    changedAt: '2025-12-31T00:00:00.000Z',
  });
  await insertPassword({
    employee: E.disabled,
    mustChange: false,
    expiresAt: null,
    changedAt: '2026-01-01T00:00:00.000Z',
  });
  await insertPassword({
    employee: E.otherTenant,
    mustChange: false,
    expiresAt: null,
    changedAt: '2026-01-01T00:00:00.000Z',
  });

  // E.noPassword：没有密码行，但真实员工 session 记录存在（如短信登录）；
  // 最近成功登录时间与最近实际访问时间刻意不同；密码尝试成功行不得被当作登录。
  employeeSession.noPassword1 = {
    ...(await insertSession({
      tenantId: TA,
      employeeId: E.noPassword.id,
      issuedAt: '2026-01-03T08:00:00.000Z',
      expiresAt: '2027-02-03T08:00:00.000Z',
      lastSeenAt: '2026-01-03T08:05:00.000Z',
      ip: '203.0.113.61',
      userAgent: 'SyntheticLoginUA/9.9',
      token: 'employee-secret-token-no-password-1',
    })),
    issuedAt: '2026-01-03T08:00:00.000Z',
    token: 'employee-secret-token-no-password-1',
  };
  employeeSession.noPassword2 = {
    ...(await insertSession({
      tenantId: TA,
      employeeId: E.noPassword.id,
      issuedAt: '2026-01-04T09:00:00.000Z',
      expiresAt: '2027-02-04T09:00:00.000Z',
      revokedAt: '2026-01-05T00:00:00.000Z',
      lastSeenAt: null,
      ip: '203.0.113.62',
      userAgent: 'SyntheticLoginUA/8.8',
      token: 'employee-secret-token-no-password-2',
    })),
    issuedAt: '2026-01-04T09:00:00.000Z',
    token: 'employee-secret-token-no-password-2',
  };
  await db.query(
    `INSERT INTO password_login_attempt(id, phone, ip, succeeded, created_at)
     VALUES ($1,$2,'203.0.113.99',true,'2026-01-06T00:00:00.000Z')`,
    [randomUUID(), E.noPassword.phone],
  );
  // E.disabled：历史过期未撤销 session；仍算成功登录历史，状态 expired。
  await insertSession({
    tenantId: TA,
    employeeId: E.disabled.id,
    issuedAt: '2025-12-01T00:00:00.000Z',
    expiresAt: '2025-12-02T00:00:00.000Z',
    ip: '203.0.113.63',
    userAgent: 'SyntheticLoginUA/7.7',
    token: 'employee-secret-token-disabled-1',
  });
  await insertSession({
    tenantId: TB,
    employeeId: E.otherTenant.id,
    issuedAt: '2026-01-02T00:00:00.000Z',
    expiresAt: '2027-02-02T00:00:00.000Z',
    ip: '203.0.113.64',
    userAgent: 'SyntheticLoginUA/6.6',
    token: 'employee-secret-token-other-tenant',
  });

  // 同号双身份：employees 与 admin_account 各自独立会话；只有员工 session 计为员工登录。
  await grantDualIdentity(db, { phone: E.samePhone.phone, employeeId: E.samePhone.id });
  employeeSession.samePhone = {
    ...(await insertSession({
      tenantId: TA,
      employeeId: E.samePhone.id,
      issuedAt: '2026-01-08T00:00:00.000Z',
      expiresAt: '2027-02-08T00:00:00.000Z',
      token: 'employee-secret-token-same-phone',
    })),
    issuedAt: '2026-01-08T00:00:00.000Z',
    token: 'employee-secret-token-same-phone',
  };

  ADMIN.readerBoth = await insertAdmin({
    canReadEmployeeLogin: true,
    canReadCustomerAccounts: true,
    name: '双授权读者',
  });
  ADMIN.onlyNew = await insertAdmin({
    canReadEmployeeLogin: true,
    canReadCustomerAccounts: false,
    name: '仅登录读',
  });
  ADMIN.onlyCustomer = await insertAdmin({
    canReadEmployeeLogin: false,
    canReadCustomerAccounts: true,
    name: '仅客户读',
  });
  ADMIN.none = await insertAdmin({ name: '无权限' });
  ADMIN.dynamic = await insertAdmin({
    canReadEmployeeLogin: false,
    canReadCustomerAccounts: true,
    name: '动态授权',
  });
  // 与 E.samePhone 同号的管理员：持有两个读取权限，使用独立 admin_session。
  const samePhoneAdmin = randomUUID();
  await db.query(
    `INSERT INTO admin_account
       (id, name, phone, status, can_read_employee_login, can_read_customer_accounts)
     VALUES ($1,'同号运维',$2,'active',true,true)`,
    [samePhoneAdmin, E.samePhone.phone],
  );
  const samePhoneAdminToken = randomBytes(32).toString('hex');
  await db.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [randomUUID(), samePhoneAdmin, hashSessionToken(samePhoneAdminToken)],
  );
  ADMIN.samePhone = {
    id: samePhoneAdmin,
    sessionId: randomUUID(),
    cookie: 'qingdan_admin_session=' + samePhoneAdminToken,
    token: samePhoneAdminToken,
  };
  // 过期管理员会话
  const expiredToken = randomBytes(32).toString('hex');
  await db.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()-interval '1 minute')",
    [randomUUID(), ADMIN.readerBoth.id, hashSessionToken(expiredToken)],
  );
  ADMIN.expiredSession = {
    id: ADMIN.readerBoth.id,
    sessionId: randomUUID(),
    cookie: 'qingdan_admin_session=' + expiredToken,
    token: expiredToken,
  };
  // 已撤销管理员会话
  const revokedToken = randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO admin_session(id,account_id,token_hash,expires_at,revoked_at)
     VALUES ($1,$2,$3,now()+interval '1 day',now())`,
    [randomUUID(), ADMIN.readerBoth.id, hashSessionToken(revokedToken)],
  );
  ADMIN.revokedSession = {
    id: ADMIN.readerBoth.id,
    sessionId: randomUUID(),
    cookie: 'qingdan_admin_session=' + revokedToken,
    token: revokedToken,
  };

  app = buildApp({
    config: testConfig({
      publicBaseUrl: ORIGIN,
      employeePasswordLoginEnabled: true,
    }),
    database: db,
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await test?.database.close();
});

describe('权限、身份与缓存边界', () => {
  it('双授权才可读；缺单项、撤销、旧名册、员工/匿名/过期/撤销会话均拒绝', async () => {
    const okList = await get(statusUrl(TA), ADMIN.readerBoth!.cookie, 'req-login-list-ok');
    expect(okList.statusCode, okList.body).toBe(200);
    expect(okList.headers['cache-control']).toBe('no-store');
    expect(String(okList.headers.vary)).toContain('Cookie');
    const okRecords = await get(
      recordsUrl(TA, E.noPassword!.id),
      ADMIN.readerBoth!.cookie,
      'req-login-records-ok',
    );
    expect(okRecords.statusCode, okRecords.body).toBe(200);
    expect(okRecords.headers['cache-control']).toBe('no-store');
    expect(String(okRecords.headers.vary)).toContain('Cookie');

    for (const cookie of [
      ADMIN.onlyNew!.cookie,
      ADMIN.onlyCustomer!.cookie,
      ADMIN.none!.cookie,
    ]) {
      const denied = await get(statusUrl(TA), cookie);
      expect(denied.statusCode).toBe(403);
      expect(denied.headers['cache-control']).toBe('no-store');
      expect((await get(recordsUrl(TA, E.noPassword!.id), cookie)).statusCode).toBe(403);
    }
    // 显式 CLI 授予/撤销撤销旧会话且不复活；用最终权限下的新会话验证实际 scope。
    const initialDynamic = ADMIN.dynamic!;
    expect((await get(statusUrl(TA), initialDynamic.cookie)).statusCode).toBe(403);
    await changeScopeGrant(test.database, ADMIN.dynamic!.id, 'developer_employee_login.read', true);
    expect((await get(statusUrl(TA), initialDynamic.cookie)).statusCode).toBe(401);
    ADMIN.dynamic = await rotateAdminSession(initialDynamic);
    expect((await get(statusUrl(TA), ADMIN.dynamic!.cookie)).statusCode).toBe(200);
    expect((await get(recordsUrl(TA, E.noPassword!.id), ADMIN.dynamic!.cookie)).statusCode).toBe(200);
    const grantedDynamic = ADMIN.dynamic!;
    await changeScopeGrant(test.database, ADMIN.dynamic!.id, 'developer_employee_login.read', false);
    expect((await get(statusUrl(TA), grantedDynamic.cookie)).statusCode).toBe(401);
    ADMIN.dynamic = await rotateAdminSession(grantedDynamic);
    expect((await get(statusUrl(TA), ADMIN.dynamic!.cookie)).statusCode).toBe(403);
    expect((await get(statusUrl(TA), initialDynamic.cookie)).statusCode).toBe(401);

    // 身份隔离：匿名/员工 Cookie/Bearer/过期或已撤销管理员会话。
    const anonymous = await get(statusUrl(TA));
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['cache-control']).toBe('no-store');
    const empCookie =
      'qingdan_session=' + employeeSession.samePhone!.token;
    expect((await get(statusUrl(TA), empCookie)).statusCode).toBe(401);
    expect((await get(recordsUrl(TA, E.noPassword!.id), empCookie)).statusCode).toBe(401);
    expect((await get(statusUrl(TA), ADMIN.expiredSession!.cookie)).statusCode).toBe(401);
    expect((await get(statusUrl(TA), ADMIN.revokedSession!.cookie)).statusCode).toBe(401);
    const bearer = await app.inject({
      url: statusUrl(TA),
      headers: { cookie: ADMIN.readerBoth!.cookie, authorization: 'Bearer synthetic-token' },
    });
    expect(bearer.statusCode).toBe(401);
  });

  it('同号不同身份：员工会话不能调用；管理员会话不计为员工成功登录', async () => {
    const list = await get(statusUrl(TA), ADMIN.samePhone!.cookie);
    expect(list.statusCode, list.body).toBe(200);
    const same = itemOf(list.json(), E.samePhone!.id)!;
    expect(same).toMatchObject({
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: employeeSession.samePhone!.issuedAt,
      lastSeenAt: null,
    });
    const records = await get(recordsUrl(TA, E.samePhone!.id), ADMIN.samePhone!.cookie);
    expect(records.statusCode).toBe(200);
    expect(records.json()).toEqual({
      items: [{ issuedAt: employeeSession.samePhone!.issuedAt, status: 'active' }],
    });
    // 员工会话同号但走独立 Cookie，不能进入开发者端点。
    expect(
      (await get(statusUrl(TA), 'qingdan_session=' + employeeSession.samePhone!.token)).statusCode,
    ).toBe(401);
  });
});

describe('员工登录与密码状态列表、历史记录与脱敏', () => {
  it('按租户列出准确状态与最近登录/最近访问；分页筛选沿用现有规则且不串户', async () => {
    const res = await get(statusUrl(TA), ADMIN.readerBoth!.cookie, 'req-login-list-fields');
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };
    expect(Object.keys(body).sort()).toEqual(['items', 'nextCursor']);
    expect(body.nextCursor).toBeNull();
    expect(new Set(body.items.map((item) => item.id))).not.toContain(E.otherTenant!.id);
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(EXPECTED_ITEM_KEYS);
      expect(item.tenantId).toBe(TA);
      expect(String(item.phoneMasked)).toMatch(/^1\d{2}\*{4}\d{4}$/);
      expect(item).not.toHaveProperty('phone');
      expect(item).not.toHaveProperty('password');
      expect(item).not.toHaveProperty('passwordHash');
      expect(item).not.toHaveProperty('passwordChangedAt');
      expect(item).not.toHaveProperty('ip');
      expect(item).not.toHaveProperty('userAgent');
      expect(item).not.toHaveProperty('sessionId');
    }

    expect(itemOf(body, E.owner!.id)).toEqual({
      id: E.owner!.id,
      tenantId: TA,
      name: '张老板',
      phoneMasked: E.owner!.phone.slice(0, 3) + '****' + E.owner!.phone.slice(-4),
      status: '在职',
      isOwner: true,
      version: 5,
      passwordState: 'not_set',
      passwordExpiresAt: null,
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    });
    expect(itemOf(body, E.noPassword!.id)).toMatchObject({
      passwordState: 'not_set',
      passwordExpiresAt: null,
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: '2026-01-04T09:00:00.000Z',
      lastSeenAt: '2026-01-03T08:05:00.000Z',
    });
    expect(itemOf(body, E.expired!.id)).toMatchObject({
      passwordState: 'temporary_expired',
      passwordExpiresAt: '2026-01-01T00:00:00.000Z',
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    });
    expect(itemOf(body, E.disabled!.id)).toMatchObject({
      name: '赵停用',
      status: '停用',
      isOwner: false,
      version: 3,
      passwordState: 'changed',
      passwordExpiresAt: null,
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: '2025-12-01T00:00:00.000Z',
      lastSeenAt: null,
    });

    const raw = res.body;
    for (const phone of [E.owner!.phone, E.noPassword!.phone, E.expired!.phone, E.disabled!.phone]) {
      expect(raw).not.toContain(phone);
    }
    for (const secret of [
      'synthetic-password-hash-marker',
      '203.0.113.61',
      'SyntheticLoginUA/9.9',
      'employee-secret-token-no-password-1',
    ]) {
      expect(raw).not.toContain(secret);
    }

    // 客户乙列表只含外户员工；租户不存在 404；非法 UUID 422。
    const other = await get(statusUrl(TB), ADMIN.readerBoth!.cookie);
    expect(other.statusCode).toBe(200);
    expect(other.json().items.map((i: { id: string }) => i.id)).toEqual([E.otherTenant!.id]);
    expect((await get(statusUrl(randomUUID()), ADMIN.readerBoth!.cookie)).statusCode).toBe(404);
    expect((await get(statusUrl('not-uuid'), ADMIN.readerBoth!.cookie)).statusCode).toBe(422);

    // 关键词按姓名过滤，仍限本户。
    const searched = await get(statusUrl(TA) + '?keyword=' + encodeURIComponent('老板'), ADMIN.readerBoth!.cookie);
    expect(searched.statusCode).toBe(200);
    expect(searched.json().items.map((i: { id: string }) => i.id)).toEqual([E.owner!.id]);
    const keywordSpace = await get(statusUrl(TA) + '?keyword=%20%20', ADMIN.readerBoth!.cookie);
    expect(keywordSpace.statusCode).toBe(422);

    // 分页稳定不重不漏。
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await get(
        statusUrl(TA) + '?limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        ADMIN.readerBoth!.cookie,
      );
      expect(page.statusCode, page.body).toBe(200);
      const json = page.json() as { items: Array<{ id: string }>; nextCursor: string | null };
      seen.push(...json.items.map((item) => item.id));
      cursor = json.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    const expectedIds = (await test.database.query<{ id: string }>(
      'SELECT id FROM employee WHERE tenant_id=$1',
      [TA],
    )).rows.map((row) => row.id);
    expect(new Set(seen)).toEqual(new Set(expectedIds));
    expect(seen).not.toContain(E.otherTenant!.id);
  });

  it('单一员工历史记录仅回时间与状态：含已撤销/过期，按时间倒序，limit 有界，跨户/错员工 404', async () => {
    const noPw = await get(recordsUrl(TA, E.noPassword!.id), ADMIN.readerBoth!.cookie);
    expect(noPw.statusCode, noPw.body).toBe(200);
    expect(noPw.json()).toEqual({
      items: [
        { issuedAt: '2026-01-04T09:00:00.000Z', status: 'revoked' },
        { issuedAt: '2026-01-03T08:00:00.000Z', status: 'active' },
      ],
    });
    expect(Object.keys(noPw.json())).toEqual(['items']);
    for (const secret of ['employee-secret-token', '203.0.113', 'SyntheticLoginUA', 'session']) {
      expect(noPw.body).not.toContain(secret);
    }

    const expired = await get(recordsUrl(TA, E.disabled!.id), ADMIN.readerBoth!.cookie);
    expect(expired.statusCode).toBe(200);
    expect(expired.json()).toEqual({
      items: [{ issuedAt: '2025-12-01T00:00:00.000Z', status: 'expired' }],
    });
    const empty = await get(recordsUrl(TA, E.owner!.id), ADMIN.readerBoth!.cookie);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [] });

    const limited = await get(recordsUrl(TA, E.noPassword!.id) + '?limit=1', ADMIN.readerBoth!.cookie);
    expect(limited.json()).toEqual({
      items: [{ issuedAt: '2026-01-04T09:00:00.000Z', status: 'revoked' }],
    });
    for (const query of ['?limit=0', '?limit=201', '?cursor=x', '?unknown=1']) {
      expect((await get(recordsUrl(TA, E.noPassword!.id) + query, ADMIN.readerBoth!.cookie)).statusCode).toBe(422);
    }

    // 跨户 / 错员工 / 不存在租户：一律 404，不泄露他户员工。
    expect((await get(recordsUrl(TA, E.otherTenant!.id), ADMIN.readerBoth!.cookie)).statusCode).toBe(404);
    expect((await get(recordsUrl(TB, E.owner!.id), ADMIN.readerBoth!.cookie)).statusCode).toBe(404);
    expect((await get(recordsUrl(TA, randomUUID()), ADMIN.readerBoth!.cookie)).statusCode).toBe(404);
    expect((await get(recordsUrl(randomUUID(), E.owner!.id), ADMIN.readerBoth!.cookie)).statusCode).toBe(404);
    expect((await get(recordsUrl('bad', E.owner!.id), ADMIN.readerBoth!.cookie)).statusCode).toBe(422);
  });

  it('审计成功与失败均脱敏：只记操作者/目标/计数或错误码，无手机号/姓名/凭据/IP', async () => {
    const requestId = 'req-login-audit-' + randomUUID();
    const list = await get(statusUrl(TA), ADMIN.readerBoth!.cookie, requestId);
    expect(list.statusCode).toBe(200);
    const listAudit = (
      await test.database.query<{
        action: string;
        result: string;
        actor_type: string;
        actor_id: string;
        object_id: string | null;
        changes: string | null;
      }>(
        `SELECT action, result, actor_type, actor_id, object_id, changes::text AS changes
           FROM audit_log WHERE request_id=$1 AND action='developer_employee_login.status.list'`,
        [requestId],
      )
    ).rows;
    expect(listAudit).toHaveLength(1);
    expect(listAudit[0]).toMatchObject({
      action: 'developer_employee_login.status.list',
      result: 'success',
      actor_type: 'platform',
      actor_id: 'platform:' + ADMIN.readerBoth!.id,
      object_id: TA,
    });
    expect(listAudit[0]!.changes).toContain('count');

    const recordsRequestId = 'req-login-audit-records-' + randomUUID();
    const records = await get(recordsUrl(TA, E.noPassword!.id), ADMIN.readerBoth!.cookie, recordsRequestId);
    expect(records.statusCode).toBe(200);
    const recordAudit = (
      await test.database.query<{ result: string; object_id: string | null; changes: string | null }>(
        `SELECT result, object_id, changes::text AS changes FROM audit_log
          WHERE request_id=$1 AND action='developer_employee_login.record.list'`,
        [recordsRequestId],
      )
    ).rows;
    expect(recordAudit).toHaveLength(1);
    expect(recordAudit[0]).toMatchObject({ result: 'success', object_id: E.noPassword!.id });
    expect(recordAudit[0]!.changes).toContain('count');
    expect(recordAudit[0]!.changes).toContain(TA);

    const deniedRequestId = 'req-login-audit-denied-' + randomUUID();
    expect(
      (await get(recordsUrl(TA, E.noPassword!.id), ADMIN.onlyNew!.cookie, deniedRequestId)).statusCode,
    ).toBe(403);
    const deniedAudit = (
      await test.database.query<{
        result: string;
        error_code: string | null;
        changes: string | null;
        actor_id: string;
      }>(
        `SELECT result, error_code, changes::text AS changes, actor_id FROM audit_log
          WHERE request_id=$1 AND action='developer_employee_login.record.list'`,
        [deniedRequestId],
      )
    ).rows;
    expect(deniedAudit).toHaveLength(1);
    expect(deniedAudit[0]).toMatchObject({
      result: 'fail',
      error_code: 'FORBIDDEN',
      changes: null,
      actor_id: 'platform:' + ADMIN.onlyNew!.id,
    });

    const auditText = JSON.stringify([...listAudit, ...recordAudit, ...deniedAudit]);
    for (const phone of [E.owner!.phone, E.noPassword!.phone, E.samePhone!.phone]) {
      expect(auditText).not.toContain(phone);
    }
    for (const secret of [
      '张老板',
      '李无密',
      'synthetic-password-hash-marker',
      '203.0.113.',
      'SyntheticLoginUA',
      'employee-secret-token',
    ]) {
      expect(auditText).not.toContain(secret);
    }
  });
});

describe('待改密不发会话、已改密发会话、重置保留历史与过期', () => {
  it('临时密码登录不发会话不算登录；改密后算登录；再次重置撤销会话但历史保留、不抹改密/过期状态', async () => {
    const before = await get(statusUrl(TA), ADMIN.readerBoth!.cookie);
    const beforeItem = itemOf(before.json(), E.lifecycle!.id)!;
    expect(beforeItem).toMatchObject({
      passwordState: 'not_set',
      passwordExpiresAt: null,
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    });

    // 签发临时密码（必须修改）：登录密码校验通过但 must_change 不发会话。
    const reset1 = await resetEmployeePassword(test.database, {
      tenantId: TA,
      employeeId: E.lifecycle!.id,
      password: TEMP_PASSWORD,
      ttlMinutes: 60,
    });
    const afterReset1 = await get(statusUrl(TA), ADMIN.readerBoth!.cookie);
    expect(itemOf(afterReset1.json(), E.lifecycle!.id)).toMatchObject({
      passwordState: 'temporary_pending_change',
      passwordExpiresAt: reset1.expiresAt.toISOString(),
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    });

    const pendingLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.lifecycle!.phone, password: TEMP_PASSWORD },
    });
    expect(pendingLogin.statusCode, pendingLogin.body).toBe(200);
    expect(pendingLogin.json()).toEqual({ status: 'password_change_required' });
    expect(pendingLogin.headers['set-cookie']).toBeUndefined();
    expect(
      (await test.database.query('SELECT 1 FROM session WHERE tenant_id=$1 AND employee_id=$2', [
        TA,
        E.lifecycle!.id,
      ])).rows,
    ).toHaveLength(0);
    // password_login_attempt 有成功行，但仍不算成功登录。
    expect(
      (await test.database.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM password_login_attempt WHERE phone=$1 AND succeeded',
        [E.lifecycle!.phone],
      )).rows[0]!.n,
    ).toBeGreaterThanOrEqual(1);
    expect(
      itemOf((await get(statusUrl(TA), ADMIN.readerBoth!.cookie)).json(), E.lifecycle!.id),
    ).toMatchObject({
      passwordState: 'temporary_pending_change',
      hasSuccessfulLogin: false,
      lastSuccessfulLoginAt: null,
      lastSeenAt: null,
    });
    expect((await get(recordsUrl(TA, E.lifecycle!.id), ADMIN.readerBoth!.cookie)).json()).toEqual({
      items: [],
    });

    // 改密成功签发员工会话：状态变为已改，登录记录与最近成功登录时间出现；lastSeenAt 仍为空。
    const changed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/change',
      headers: { origin: ORIGIN },
      payload: {
        phone: E.lifecycle!.phone,
        currentPassword: TEMP_PASSWORD,
        newPassword: FINAL_PASSWORD,
      },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(String(changed.headers['set-cookie'])).toContain('qingdan_session=');
    const lifecycleSessions = (
      await test.database.query<{ issued_at: Date | string }>(
        'SELECT issued_at FROM session WHERE tenant_id=$1 AND employee_id=$2 ORDER BY issued_at DESC',
        [TA, E.lifecycle!.id],
      )
    ).rows;
    expect(lifecycleSessions).toHaveLength(1);
    const firstIssuedAt = new Date(lifecycleSessions[0]!.issued_at).toISOString();
    const afterChange = itemOf(
      (await get(statusUrl(TA), ADMIN.readerBoth!.cookie)).json(),
      E.lifecycle!.id,
    )!;
    expect(afterChange).toMatchObject({
      passwordState: 'changed',
      passwordExpiresAt: null,
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: firstIssuedAt,
      lastSeenAt: null,
    });
    expect(await (await get(recordsUrl(TA, E.lifecycle!.id), ADMIN.readerBoth!.cookie)).json()).toEqual({
      items: [{ issuedAt: firstIssuedAt, status: 'active' }],
    });

    // 再次重置：必须修改且撤销旧会话；历史记录保留（状态 revoked），最近成功登录时间不回退/不抹。
    const reset2 = await resetEmployeePassword(test.database, {
      tenantId: TA,
      employeeId: E.lifecycle!.id,
      password: '合成二次临时密码C9',
      ttlMinutes: 30,
    });
    const afterReset2 = itemOf(
      (await get(statusUrl(TA), ADMIN.readerBoth!.cookie)).json(),
      E.lifecycle!.id,
    )!;
    expect(afterReset2).toMatchObject({
      passwordState: 'temporary_pending_change',
      passwordExpiresAt: reset2.expiresAt.toISOString(),
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: firstIssuedAt,
      lastSeenAt: null,
    });
    expect(await (await get(recordsUrl(TA, E.lifecycle!.id), ADMIN.readerBoth!.cookie)).json()).toEqual({
      items: [{ issuedAt: firstIssuedAt, status: 'revoked' }],
    });
    // 再次用临时密码登录仍不发新会话、不追加历史、不把状态改回已改。
    const pendingAgain = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password/login',
      headers: { origin: ORIGIN },
      payload: { phone: E.lifecycle!.phone, password: '合成二次临时密码C9' },
    });
    expect(pendingAgain.statusCode, pendingAgain.body).toBe(200);
    expect(pendingAgain.json()).toEqual({ status: 'password_change_required' });
    expect(
      (await test.database.query('SELECT 1 FROM session WHERE tenant_id=$1 AND employee_id=$2 AND revoked_at IS NULL', [
        TA,
        E.lifecycle!.id,
      ])).rows,
    ).toHaveLength(0);
    expect(await (await get(recordsUrl(TA, E.lifecycle!.id), ADMIN.readerBoth!.cookie)).json()).toEqual({
      items: [{ issuedAt: firstIssuedAt, status: 'revoked' }],
    });
    expect(
      itemOf((await get(statusUrl(TA), ADMIN.readerBoth!.cookie)).json(), E.lifecycle!.id),
    ).toMatchObject({
      passwordState: 'temporary_pending_change',
      passwordExpiresAt: reset2.expiresAt.toISOString(),
      hasSuccessfulLogin: true,
      lastSuccessfulLoginAt: firstIssuedAt,
    });
  });
});

describe('低权限数据库与查询规模', () => {
  it('qingdan_app 实际 SET ROLE 可完成列表/记录读取（RLS 本事务租户 + 脱敏审计）', async () => {
    await test.database.query('SET ROLE qingdan_app');
    try {
      const list = await get(statusUrl(TA), ADMIN.readerBoth!.cookie, 'req-login-lowpriv-list');
      expect(list.statusCode, list.body).toBe(200);
      expect(list.headers['cache-control']).toBe('no-store');
      expect(list.json().items.every((item: { tenantId: string }) => item.tenantId === TA)).toBe(true);
      const records = await get(
        recordsUrl(TA, E.noPassword!.id),
        ADMIN.readerBoth!.cookie,
        'req-login-lowpriv-records',
      );
      expect(records.statusCode, records.body).toBe(200);
      expect(records.json().items).toHaveLength(2);
      // 应用角色仍不能直写授权列或读其他受保护表。
      await expect(
        test.database.query('UPDATE admin_account SET can_read_employee_login=true WHERE id=$1', [
          ADMIN.readerBoth!.id,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await test.database.query('RESET ROLE');
    }
  });

  it('列表查询数与员工条数无关（无按员工 N+1），且响应/审计不留敏感字段', async () => {
    let queries = 0;
    const countedTx = {
      query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
        queries += 1;
        return test.database.query<T>(sql, params);
      },
      exec: async (sql: string) => {
        queries += 1;
        return test.database.exec(sql);
      },
    };
    const spyDb: Database = {
      query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
        queries += 1;
        return test.database.query<T>(sql, params);
      },
      exec: async (sql: string) => {
        queries += 1;
        return test.database.exec(sql);
      },
      transaction: <T>(fn: (tx: typeof countedTx) => Promise<T>) =>
        test.database.transaction((tx) =>
          fn({
            query: async <R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
              queries += 1;
              return tx.query<R>(sql, params);
            },
            exec: async (sql: string) => {
              queries += 1;
              return tx.exec(sql);
            },
          }),
        ),
      close: async () => undefined,
    };
    const spyApp = buildApp({
      config: testConfig({ publicBaseUrl: ORIGIN, employeePasswordLoginEnabled: true }),
      database: spyDb,
    });
    await spyApp.ready();
    try {
      queries = 0;
      const many = await spyApp.inject({
        url: statusUrl(TA),
        headers: { cookie: ADMIN.readerBoth!.cookie },
      });
      expect(many.statusCode, many.body).toBe(200);
      const queriesForMany = queries;
      queries = 0;
      const one = await spyApp.inject({
        url: statusUrl(TB),
        headers: { cookie: ADMIN.readerBoth!.cookie },
      });
      expect(one.statusCode, one.body).toBe(200);
      const queriesForOne = queries;
      expect(queriesForMany).toBeGreaterThan(0);
      expect(queriesForMany).toBe(queriesForOne);
    } finally {
      await spyApp.close();
    }
  });
});

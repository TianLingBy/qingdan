import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { changeScopeGrant } from './accounts-ops.js';
import {
  OPS_SUMMARY_MAX_BYTES,
  setOpsSummaryReaderForTests,
  type OpsSummaryReadResult,
} from './ops-summary.js';

/**
 * #659 第四阶段：运维工作台只读聚合、服务状态与受限部署摘要。
 *
 * 真实 PGlite + Fastify + SET ROLE qingdan_app：
 * - 统计仅总量，无业务行/标识；最近 24h 只算启用户真实 session.last_seen_at，去重在职员工，
 *   排除未来时间与运维会话，边界准确；
 * - 部署摘要只读注入/固定路径小 JSON，严格 schema，缺失/错误/超限/过时/未来均显式未知或过期，
 *   不影响统计；
 * - developer_overview.read 独立开发者专属权限、撤销即时生效、no-store、请求脱敏审计。
 */

const ORIGIN = 'https://qingdan.example';
const nowMs = () => Date.now();

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;

const T1 = randomUUID();
const T2 = randomUUID();
const T3 = randomUUID();
const EMP = {
  e1: randomUUID(),
  e2: randomUUID(),
  e3: randomUUID(),
  e4: randomUUID(),
  e5: randomUUID(),
  e6: randomUUID(),
  e7: randomUUID(),
  e8: randomUUID(),
  e9: randomUUID(),
  e10: randomUUID(),
  e11: randomUUID(),
};
const EIDS = Object.values(EMP);
const EMPLOYEE_PHONES: string[] = [];
const overviewAccounts: Record<
  string,
  { id: string; phone: string; token: string; sessionId: string; cookie: string }
> = {};

function nextPhone(): string {
  phoneSeq += 1;
  return '134' + String(72000000 + phoneSeq).padStart(8, '0');
}

function offsetIso(minutes: number): string {
  return new Date(nowMs() + minutes * 60_000).toISOString();
}

function stableStatistics(statistics: Record<string, unknown>) {
  const { sampledAt: _sampledAt, ...rest } = statistics;
  return rest;
}

async function insertTenant(id: string, name: string, status: '启用' | '停用'): Promise<void> {
  await test.database.query('INSERT INTO tenant(id,name,status,version) VALUES ($1,$2,$3,1)', [
    id,
    name,
    status,
  ]);
}

async function insertEmployee(input: {
  id: string;
  tenantId: string;
  no: string;
  name: string;
  phone: string;
  status?: '在职' | '停用';
  isOwner?: boolean;
}): Promise<void> {
  EMPLOYEE_PHONES.push(input.phone);
  await test.database.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,1)`,
    [
      input.id,
      input.tenantId,
      input.no,
      input.name,
      input.phone,
      input.status ?? '在职',
      input.isOwner ?? false,
    ],
  );
}

async function insertEmployeeSession(input: {
  tenantId: string;
  employeeId: string;
  lastSeenAt: string | null;
}): Promise<void> {
  await test.database.query(
    `INSERT INTO session(id,tenant_id,employee_id,token_hash,issued_at,expires_at,last_seen_at)
     VALUES ($1,$2,$3,$4, now() - interval '30 days', now() + interval '365 days', $5::timestamptz)`,
    [randomUUID(), input.tenantId, input.employeeId, `hash-${randomUUID()}`, input.lastSeenAt],
  );
}

async function insertAdmin(input: {
  name: string;
  canReadOverview?: boolean;
  canReadAudit?: boolean;
}): Promise<{ id: string; phone: string; token: string; sessionId: string; cookie: string }> {
  const id = randomUUID();
  const phone = nextPhone();
  await test.database.query(
    `INSERT INTO admin_account(id,name,phone,status,can_read_developer_overview,can_read_developer_audit)
     VALUES ($1,$2,$3,'active',$4,$5)`,
    [id, input.name, phone, input.canReadOverview ?? false, input.canReadAudit ?? false],
  );
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, id, hashSessionToken(token)],
  );
  return { id, phone, token, sessionId, cookie: 'qingdan_admin_session=' + token };
}

async function createAdminSession(
  accountId: string,
  opts?: { revoked?: boolean; expired?: boolean },
): Promise<{ cookie: string; sessionId: string }> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    `INSERT INTO admin_session(id,account_id,token_hash,expires_at,revoked_at)
     VALUES ($1,$2,$3, $4::timestamptz, $5::timestamptz)`,
    [
      sessionId,
      accountId,
      hashSessionToken(token),
      new Date(nowMs() + (opts?.expired ? -60_000 : 24 * 3600_000)).toISOString(),
      opts?.revoked ? new Date(nowMs() - 60_000).toISOString() : null,
    ],
  );
  return { cookie: 'qingdan_admin_session=' + token, sessionId };
}

function freshSummary(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    capturedAt: new Date(nowMs() - 60_000).toISOString(),
    releases: [{ version: '1.2.3', releasedAt: offsetIso(-120), commit: 'abc1234' }],
    backups: [{ at: offsetIso(-180), result: 'success' }],
    alerts: [],
    ...overrides,
  });
}

function overviewRequest(
  cookie?: string,
  requestId?: string,
  targetApp: FastifyInstance = app,
  query = '',
) {
  return targetApp.inject({
    method: 'GET',
    url: '/api/v1/developer/overview' + query,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
  });
}

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  await insertTenant(T1, '合成客户甲', '启用');
  await insertTenant(T2, '合成客户乙', '启用');
  await insertTenant(T3, '合成客户丙', '停用');

  const employees: Array<Parameters<typeof insertEmployee>[0]> = [
    { id: EMP.e1, tenantId: T1, no: '000001', name: '甲一', phone: nextPhone(), isOwner: true },
    { id: EMP.e2, tenantId: T1, no: '000002', name: '甲二', phone: nextPhone() },
    { id: EMP.e3, tenantId: T1, no: '000003', name: '甲三', phone: nextPhone() },
    { id: EMP.e4, tenantId: T1, no: '000004', name: '甲四', phone: nextPhone() },
    { id: EMP.e5, tenantId: T1, no: '000005', name: '甲五', phone: nextPhone() },
    { id: EMP.e6, tenantId: T1, no: '000006', name: '甲停用', phone: nextPhone(), status: '停用' },
    { id: EMP.e7, tenantId: T1, no: '000007', name: '甲七', phone: nextPhone() },
    { id: EMP.e8, tenantId: T2, no: '000001', name: '乙一', phone: nextPhone(), isOwner: true },
    { id: EMP.e9, tenantId: T2, no: '000002', name: '乙二', phone: nextPhone() },
    { id: EMP.e10, tenantId: T2, no: '000003', name: '乙停用', phone: nextPhone(), status: '停用' },
    { id: EMP.e11, tenantId: T3, no: '000001', name: '丙一', phone: nextPhone(), isOwner: true },
  ];
  for (const employee of employees) await insertEmployee(employee);

  // T1: e1 多会话只算一人；e2 23h59m 内；e3 24h01m 外；e4 未来；e5 last_seen null；
  // e6 停用员工；e7 无会话。=> 最近 24h 两人。
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e1, lastSeenAt: offsetIso(-60) });
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e1, lastSeenAt: offsetIso(-120) });
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e2, lastSeenAt: offsetIso(-1439) });
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e3, lastSeenAt: offsetIso(-1441) });
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e4, lastSeenAt: offsetIso(60) });
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e5, lastSeenAt: null });
  await insertEmployeeSession({ tenantId: T1, employeeId: EMP.e6, lastSeenAt: offsetIso(-10) });
  // T2: e8 一人；e9 旧；e10 停用员工。=> 最近 24h 一人。
  await insertEmployeeSession({ tenantId: T2, employeeId: EMP.e8, lastSeenAt: offsetIso(-5) });
  await insertEmployeeSession({ tenantId: T2, employeeId: EMP.e9, lastSeenAt: offsetIso(-1500) });
  await insertEmployeeSession({ tenantId: T2, employeeId: EMP.e10, lastSeenAt: offsetIso(-5) });
  // T3 租户停用：即使有真实访问也不计入最近 24h。
  await insertEmployeeSession({ tenantId: T3, employeeId: EMP.e11, lastSeenAt: offsetIso(-5) });

  overviewAccounts.reader = await insertAdmin({
    name: '概览读者',
    canReadOverview: true,
    canReadAudit: false,
  });
  overviewAccounts.noPerm = await insertAdmin({ name: '无概览权' });
  overviewAccounts.auditOnly = await insertAdmin({ name: '仅审计权', canReadAudit: true });
  overviewAccounts.dynamic = await insertAdmin({ name: '动态概览权' });

  app = buildApp({
    config: testConfig({ publicBaseUrl: ORIGIN }),
    database: db,
  });
  await app.ready();
});

afterEach(() => {
  setOpsSummaryReaderForTests(null);
});

afterAll(async () => {
  setOpsSummaryReaderForTests(null);
  await app?.close();
  await test?.database.close();
});

describe('运维工作台统计、权限、审计与缓存边界', () => {
  it('统计准确：总量、启用户 24h 去重在职访问、边界/未来/停用/空会话排除，仅回聚合', async () => {
    // 文件有效新鲜（deployment.status=ok / notices=[]）不等于服务健康：warning 告警使服务降级。
    setOpsSummaryReaderForTests(async () => ({
      status: 'ok',
      text: freshSummary({ alerts: [{ code: 'backup_stale', level: 'warning' }] }),
    }));
    const requestId = 'req-overview-ok-' + randomUUID();
    const res = await overviewRequest(overviewAccounts.reader!.cookie, requestId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String(res.headers.vary)).toContain('Cookie');
    const body = res.json();
    expect(body).toMatchObject({
      statistics: {
        customersTotal: 3,
        customersEnabled: 2,
        employeesTotal: 11,
        employeesActive: 9,
        recentlyActiveEmployees24h: 3,
      },
      service: {
        application: { status: 'reachable' },
        database: { status: 'ok' },
        status: 'degraded',
        notices: ['DEPLOYMENT_ALERT_WARNING'],
      },
      deployment: {
        status: 'ok',
        releases: [
          { version: '1.2.3', commit: 'abc1234' },
        ],
        backups: [{ result: 'success' }],
        alerts: [{ code: 'backup_stale', level: 'warning' }],
        notices: [],
      },
    });
    expect(body.statistics.sampledAt).toBe(body.generatedAt);
    expect(body.service.database.sampledAt).toBe(body.generatedAt);
    expect(body.service.application.observedAt).toBe(body.generatedAt);
    expect(Math.abs(new Date(body.generatedAt).getTime() - nowMs())).toBeLessThan(120_000);
    expect(body.deployment.capturedAt).toBeTruthy();

    // 仅聚合：不包含任何租户/员工标识、姓名或手机号。
    const raw = res.body;
    for (const id of [T1, T2, T3, ...EIDS]) expect(raw).not.toContain(id);
    for (const marker of ['合成客户', '甲一', '乙一']) expect(raw).not.toContain(marker);
    for (const phone of EMPLOYEE_PHONES) expect(raw).not.toContain(phone);
    expect(Object.keys(body).sort()).toEqual(['deployment', 'generatedAt', 'service', 'statistics']);

    // 成功读取写平台脱敏审计（含请求 id，不含租户/员工标识/姓名/手机号）。
    const audit = (
      await test.database.query<{
        action: string;
        result: string;
        actor_type: string;
        actor_id: string;
        credential_id: string | null;
        changes: string | null;
      }>(
        `SELECT action,result,actor_type,actor_id,credential_id,changes::text AS changes
           FROM audit_log WHERE request_id=$1 AND action='developer_overview.workbench.read'`,
        [requestId],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'developer_overview.workbench.read',
      result: 'success',
      actor_type: 'platform',
      actor_id: 'platform:' + overviewAccounts.reader!.id,
      credential_id: overviewAccounts.reader!.sessionId,
    });
    expect(audit[0]!.changes).toContain('3');
    expect(audit[0]!.changes).not.toContain(T1);
    expect(audit[0]!.changes).not.toContain(EMP.e1);
    expect(audit[0]!.changes).not.toContain('甲一');
  });

  it('权限/身份/撤权/查询参数边界：缺权 403、非开发者 401、撤销即生效、拒绝 HTTP 路径参数', async () => {
    setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: freshSummary() }));
    const deniedRequestId = 'req-overview-denied-' + randomUUID();
    for (const cookie of [overviewAccounts.noPerm!.cookie, overviewAccounts.auditOnly!.cookie]) {
      const denied = await overviewRequest(cookie, deniedRequestId);
      expect(denied.statusCode).toBe(403);
      expect(denied.headers['cache-control']).toBe('no-store');
    }
    const deniedAudit = (
      await test.database.query<{ result: string; error_code: string | null; changes: string | null }>(
        `SELECT result,error_code,changes::text AS changes FROM audit_log
          WHERE request_id=$1 AND action='developer_overview.workbench.read'`,
        [deniedRequestId],
      )
    ).rows;
    expect(deniedAudit).toHaveLength(2);
    expect(deniedAudit.every((row) => row.result === 'fail' && row.error_code === 'FORBIDDEN' && row.changes === null)).toBe(true);

    // 匿名 / 员工 Cookie / 混合 bearer / 过期与已撤销管理员会话。
    const expiredSession = await createAdminSession(overviewAccounts.reader!.id, { expired: true });
    const revokedSession = await createAdminSession(overviewAccounts.reader!.id, { revoked: true });
    for (const headers of [
      {},
      { cookie: 'qingdan_session=employee-session-token' },
      { cookie: overviewAccounts.reader!.cookie, authorization: 'Bearer synthetic' },
      { cookie: expiredSession.cookie },
      { cookie: revokedSession.cookie },
    ]) {
      const res = await app.inject({ method: 'GET', url: '/api/v1/developer/overview', headers });
      expect(res.statusCode).toBe(401);
    }

    // 受控 CLI 授予/撤销撤销旧会话且不复活；用最终权限下的新会话验证实际 scope。
    const initialDynamic = overviewAccounts.dynamic!;
    expect((await overviewRequest(initialDynamic.cookie)).statusCode).toBe(403);
    await changeScopeGrant(test.database, overviewAccounts.dynamic!.id, 'developer_overview.read', true);
    expect((await overviewRequest(initialDynamic.cookie)).statusCode).toBe(401);
    overviewAccounts.dynamic = {
      ...initialDynamic,
      ...(await createAdminSession(initialDynamic.id)),
    };
    expect((await overviewRequest(overviewAccounts.dynamic!.cookie)).statusCode).toBe(200);
    const grantedDynamic = overviewAccounts.dynamic!;
    await changeScopeGrant(test.database, overviewAccounts.dynamic!.id, 'developer_overview.read', false);
    expect((await overviewRequest(grantedDynamic.cookie)).statusCode).toBe(401);
    overviewAccounts.dynamic = {
      ...grantedDynamic,
      ...(await createAdminSession(grantedDynamic.id)),
    };
    expect((await overviewRequest(overviewAccounts.dynamic!.cookie)).statusCode).toBe(403);
    expect((await overviewRequest(initialDynamic.cookie)).statusCode).toBe(401);

    // 不接受 HTTP 路径/任意文件读取参数。
    expect((await overviewRequest(overviewAccounts.reader!.cookie, undefined, app, '?path=/etc/passwd')).statusCode).toBe(422);
    expect((await overviewRequest(overviewAccounts.reader!.cookie, undefined, app, '?summary=/run/x')).statusCode).toBe(422);
  });
});

describe('部署摘要缺失/错误/超限/过时/未来显式状态且不影响统计', () => {
  it('各类异常摘要均显式未知或过期，不冒充当前状态，统计保持真实', async () => {
    const baseline = await (async () => {
      setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: freshSummary() }));
      const res = await overviewRequest(overviewAccounts.reader!.cookie);
      expect(res.statusCode).toBe(200);
      const statistics = res.json().statistics as Record<string, unknown>;
      const { sampledAt: _sampledAt, ...rest } = statistics;
      return rest;
    })();

    const states: Array<{
      name: string;
      reader: () => Promise<OpsSummaryReadResult>;
      expectedStatus: string;
      expectsData: boolean;
      expectedNotice: string;
    }> = [
      {
        name: 'missing',
        reader: async () => ({ status: 'missing' }),
        expectedStatus: 'missing',
        expectsData: false,
        expectedNotice: 'DEPLOYMENT_SUMMARY_MISSING',
      },
      {
        name: 'invalid json',
        reader: async () => ({ status: 'ok', text: '{not-json' }),
        expectedStatus: 'invalid',
        expectsData: false,
        expectedNotice: 'DEPLOYMENT_SUMMARY_INVALID',
      },
      {
        name: 'invalid schema extra field',
        reader: async () => ({
          status: 'ok',
          text: freshSummary({ message: 'free form', path: '/etc/passwd', url: 'https://x' }),
        }),
        expectedStatus: 'invalid',
        expectsData: false,
        expectedNotice: 'DEPLOYMENT_SUMMARY_INVALID',
      },
      {
        name: 'oversized',
        reader: async () => ({ status: 'ok', text: 'x'.repeat(OPS_SUMMARY_MAX_BYTES + 1) }),
        expectedStatus: 'oversized',
        expectsData: false,
        expectedNotice: 'DEPLOYMENT_SUMMARY_OVERSIZED',
      },
      {
        name: 'reader error',
        reader: async () => ({ status: 'unreadable' }),
        expectedStatus: 'unreadable',
        expectsData: false,
        expectedNotice: 'DEPLOYMENT_SUMMARY_UNREADABLE',
      },
      {
        name: 'stale',
        reader: async () => ({
          status: 'ok',
          // 旧快照里的告警/备份失败不能当作当前告警重复上报；只保留文件级过时原因。
          text: freshSummary({
            capturedAt: offsetIso(-120),
            backups: [{ at: offsetIso(-200), result: 'failed' }],
            alerts: [{ code: 'deployment_unhealthy', level: 'critical' }],
          }),
        }),
        expectedStatus: 'stale',
        expectsData: true,
        expectedNotice: 'DEPLOYMENT_SUMMARY_STALE',
      },
      {
        name: 'future',
        reader: async () => ({
          status: 'ok',
          text: freshSummary({ capturedAt: offsetIso(120) }),
        }),
        expectedStatus: 'invalid',
        expectsData: false,
        expectedNotice: 'DEPLOYMENT_SUMMARY_FUTURE',
      },
    ];
    for (const state of states) {
      setOpsSummaryReaderForTests(state.reader);
      const res = await overviewRequest(overviewAccounts.reader!.cookie);
      expect(res.statusCode, state.name + ' ' + res.body).toBe(200);
      const body = res.json();
      expect(body.statistics.sampledAt, state.name).toEqual(expect.any(String));
      expect(stableStatistics(body.statistics), state.name).toEqual(baseline);
      expect(body.deployment.status, state.name).toBe(state.expectedStatus);
      expect(body.deployment.notices, state.name).toEqual([state.expectedNotice]);
      expect(body.service.notices, state.name).toEqual([state.expectedNotice]);
      expect(body.service.status, state.name).toBe('degraded');
      if (state.expectsData) {
        expect(body.deployment.capturedAt, state.name).toBeTruthy();
        expect(body.deployment.releases, state.name).toBeInstanceOf(Array);
        expect(body.deployment.backups, state.name).toBeInstanceOf(Array);
        expect(body.deployment.alerts, state.name).toBeInstanceOf(Array);
      } else {
        expect(body.deployment.capturedAt, state.name).toBeNull();
        expect(body.deployment.releases, state.name).toBeNull();
        expect(body.deployment.backups, state.name).toBeNull();
        expect(body.deployment.alerts, state.name).toBeNull();
      }
    }
    // 读取器异常抛错也不影响统计。
    setOpsSummaryReaderForTests(async () => {
      throw new Error('synthetic reader failure');
    });
    const thrown = await overviewRequest(overviewAccounts.reader!.cookie);
    expect(thrown.statusCode).toBe(200);
    expect(thrown.json().statistics.sampledAt).toEqual(expect.any(String));
    expect(stableStatistics(thrown.json().statistics)).toEqual(baseline);
    expect(thrown.json().deployment.status).toBe('unreadable');
  });
});

describe('服务状态与摘要新鲜度分离', () => {
  it('新鲜摘要的 warning/critical 告警或最新备份失败使服务降级并给出稳定去重原因', async () => {
    setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: freshSummary() }));
    const baselineRes = await overviewRequest(overviewAccounts.reader!.cookie);
    expect(baselineRes.statusCode, baselineRes.body).toBe(200);
    const baseline = stableStatistics(baselineRes.json().statistics);

    const cases: Array<{
      name: string;
      text: string;
      expectedNotices: string[];
    }> = [
      {
        name: 'critical alert',
        text: freshSummary({
          alerts: [{ code: 'deployment_unhealthy', level: 'critical' }],
        }),
        expectedNotices: ['DEPLOYMENT_ALERT_CRITICAL'],
      },
      {
        name: 'warning alert',
        text: freshSummary({ alerts: [{ code: 'backup_stale', level: 'warning' }] }),
        expectedNotices: ['DEPLOYMENT_ALERT_WARNING'],
      },
      {
        name: 'latest backup failed',
        text: freshSummary({
          backups: [
            { at: offsetIso(-300), result: 'success' },
            { at: offsetIso(-60), result: 'failed' },
          ],
        }),
        expectedNotices: ['DEPLOYMENT_LATEST_BACKUP_FAILED'],
      },
      {
        name: 'mixed alerts and backup failure deduplicated',
        text: freshSummary({
          alerts: [
            { code: 'deployment_unhealthy', level: 'critical' },
            { code: 'deployment_unhealthy', level: 'critical' },
            { code: 'backup_stale', level: 'warning' },
            { code: 'backup_stale', level: 'warning' },
          ],
          backups: [{ at: offsetIso(-60), result: 'failed' }],
        }),
        expectedNotices: [
          'DEPLOYMENT_ALERT_CRITICAL',
          'DEPLOYMENT_ALERT_WARNING',
          'DEPLOYMENT_LATEST_BACKUP_FAILED',
        ],
      },
      {
        name: 'empty backups is not backup success',
        text: freshSummary({ backups: [] }),
        expectedNotices: ['DEPLOYMENT_BACKUP_UNKNOWN'],
      },
    ];

    for (const state of cases) {
      setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: state.text }));
      const res = await overviewRequest(overviewAccounts.reader!.cookie);
      expect(res.statusCode, state.name + ' ' + res.body).toBe(200);
      expect(res.headers['cache-control'], state.name).toBe('no-store');
      const body = res.json();
      expect(body.deployment.status, state.name).toBe('ok');
      expect(body.deployment.notices, state.name).toEqual([]);
      expect(body.service.status, state.name).toBe('degraded');
      expect(body.service.notices, state.name).toEqual(state.expectedNotices);
      expect(body.service.application.status, state.name).toBe('reachable');
      expect(body.service.database.status, state.name).toBe('ok');
      expect(stableStatistics(body.statistics), state.name).toEqual(baseline);
    }
  });

  it('最新备份成功、仅 info、无告警、乱序与同时间备份不误报；同时间含失败从严重', async () => {
    const okCases: Array<{ name: string; text: string }> = [
      { name: 'no alerts and latest success', text: freshSummary() },
      {
        name: 'only info alert',
        text: freshSummary({ alerts: [{ code: 'disk_pressure', level: 'info' }] }),
      },
      {
        name: 'historical failed then latest success',
        text: freshSummary({
          backups: [
            { at: offsetIso(-300), result: 'failed' },
            { at: offsetIso(-60), result: 'success' },
          ],
        }),
      },
      {
        name: 'out-of-order latest success',
        text: freshSummary({
          backups: [
            { at: offsetIso(-60), result: 'success' },
            { at: offsetIso(-300), result: 'failed' },
          ],
        }),
      },
      {
        name: 'duplicate timestamps all success at latest',
        text: freshSummary({
          backups: [
            { at: offsetIso(-300), result: 'failed' },
            { at: offsetIso(-60), result: 'success' },
            { at: offsetIso(-60), result: 'success' },
          ],
        }),
      },
    ];

    for (const state of okCases) {
      setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: state.text }));
      const res = await overviewRequest(overviewAccounts.reader!.cookie);
      expect(res.statusCode, state.name + ' ' + res.body).toBe(200);
      const body = res.json();
      expect(body.deployment.status, state.name).toBe('ok');
      expect(body.deployment.notices, state.name).toEqual([]);
      expect(body.service.status, state.name).toBe('ok');
      expect(body.service.notices, state.name).toEqual([]);
    }

    // 同一最新 at 时间既有成功又有失败时从严重，且 notice 去重。
    setOpsSummaryReaderForTests(async () => ({
      status: 'ok',
      text: freshSummary({
        backups: [
          { at: offsetIso(-300), result: 'failed' },
          { at: offsetIso(-60), result: 'success' },
          { at: offsetIso(-60), result: 'failed' },
          { at: offsetIso(-60), result: 'failed' },
        ],
      }),
    }));
    const tie = await overviewRequest(overviewAccounts.reader!.cookie);
    expect(tie.statusCode, tie.body).toBe(200);
    expect(tie.json().deployment.status).toBe('ok');
    expect(tie.json().deployment.notices).toEqual([]);
    expect(tie.json().service.status).toBe('degraded');
    expect(tie.json().service.notices).toEqual(['DEPLOYMENT_LATEST_BACKUP_FAILED']);
  });
});

describe('低权限数据库与查询规模', () => {
  it('qingdan_app 实际 SET ROLE 可读概览；不能改新授权列', async () => {
    setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: freshSummary() }));
    await test.database.query('SET ROLE qingdan_app');
    try {
      const res = await overviewRequest(overviewAccounts.reader!.cookie, 'req-overview-lowpriv');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().statistics).toMatchObject({
        customersTotal: 3,
        customersEnabled: 2,
        employeesTotal: 11,
        employeesActive: 9,
        recentlyActiveEmployees24h: 3,
      });
      for (const column of ['can_read_developer_overview', 'can_read_developer_audit']) {
        const privilege = (
          await test.database.query<{ can: boolean }>(
            `SELECT has_column_privilege(current_user,'admin_account',$1,'UPDATE') AS can`,
            [column],
          )
        ).rows[0];
        expect(privilege).toEqual({ can: false });
        await expect(
          test.database.query(`UPDATE admin_account SET ${column}=true WHERE id=$1`, [
            overviewAccounts.reader!.id,
          ]),
        ).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await test.database.query('RESET ROLE');
    }
  });

  it('聚合查询数与员工条数无关（无按员工 N+1），且统计包含新增员工', async () => {
    setOpsSummaryReaderForTests(async () => ({ status: 'ok', text: freshSummary() }));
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
      config: testConfig({ publicBaseUrl: ORIGIN }),
      database: spyDb,
    });
    await spyApp.ready();
    try {
      queries = 0;
      const first = await overviewRequest(overviewAccounts.reader!.cookie, undefined, spyApp);
      expect(first.statusCode, first.body).toBe(200);
      const firstQueries = queries;
      const beforeTotal = first.json().statistics.employeesTotal as number;
      // 同租户新增 4 名员工：聚合查询次数应保持不变（不是按员工查询）。
      for (let index = 0; index < 4; index += 1) {
        await insertEmployee({
          id: randomUUID(),
          tenantId: T1,
          no: String(100 + index).padStart(6, '0'),
          name: '新增员工' + index,
          phone: nextPhone(),
        });
      }
      queries = 0;
      const second = await overviewRequest(overviewAccounts.reader!.cookie, undefined, spyApp);
      expect(second.statusCode, second.body).toBe(200);
      expect(queries).toBe(firstQueries);
      expect(second.json().statistics.employeesTotal).toBe(beforeTotal + 4);
    } finally {
      await spyApp.close();
    }
  });
});

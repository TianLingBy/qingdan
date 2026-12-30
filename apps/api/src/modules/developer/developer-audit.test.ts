import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeCursor } from '@qingdan/contracts';
import { buildApp } from '../../app.js';
import { hashSessionToken } from '../../platform/auth/session-store.js';
import { testConfig } from '../../platform/config.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { changeScopeGrant } from './accounts-ops.js';
import { resetDeveloperPassword } from './developer-password-ops.js';
import { resetDeveloperMfaAndPassword } from './developer-mfa-reset-ops.js';
import {
  completeDeveloperPasswordEnrollment,
  createMfaTestKeyRing,
  totpCode,
} from './mfa-test-helpers.js';

/**
 * #659 第四阶段：平台运维审计列表（只读、脱敏、固定投影函数、低权限 SET ROLE）。
 *
 * 仅 tenant_id IS NULL AND actor_type=platform AND 动作白名单；不读员工业务事件/其他平台事件；
 * 不返回原始 changes/actor_id/会话标识/IP/UA/reason/手机号/目标 id；操作人只解析已知管理员名册或固定文字；
 * 有界游标分页 + result 筛选；访问本身也审计；不向应用授予 audit_log 基表 SELECT。
 */

const ORIGIN = 'https://qingdan.example';
const T1 = randomUUID();
const AUDIT_SESSION = randomUUID();
const TEMP_PASSWORD = '合成 MFA 审计初始密码9';
const FINAL_PASSWORD = '合成 MFA 审计正式密码10';
const RESET_PASSWORD = '合成人工重置密码9';

let test: TestDatabase;
let app: FastifyInstance;
let phoneSeq = 0;

interface AdminRef {
  id: string;
  phone: string;
  token: string;
  sessionId: string;
  cookie: string;
}

const A: Record<string, AdminRef> = {};
const FIXTURE = {
  actorAdmin: randomUUID(),
  missingActor: randomUUID(),
  secretObjectId: randomUUID(),
  credentialId: randomUUID(),
  ip: '203.0.113.99',
  ua: 'SensitiveUA-Audit/1.0',
  phone: '13900001234',
  password: 'plain-text-password-marker',
  hash: 'scrypt$hash-marker',
  reasonText: 'free reason with phone 13900001234',
};

function nextPhone(): string {
  phoneSeq += 1;
  return '133' + String(81000000 + phoneSeq).padStart(8, '0');
}

async function insertAdmin(input: {
  name: string;
  canReadAudit?: boolean;
  canReadOverview?: boolean;
}): Promise<AdminRef> {
  const id = randomUUID();
  const phone = nextPhone();
  await test.database.query(
    `INSERT INTO admin_account
       (id, name, phone, status, can_read_developer_audit, can_read_developer_overview)
     VALUES ($1,$2,$3,'active',$4,$5)`,
    [id, input.name, phone, input.canReadAudit ?? false, input.canReadOverview ?? false],
  );
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, id, hashSessionToken(token)],
  );
  return { id, phone, token, sessionId, cookie: 'qingdan_admin_session=' + token };
}

async function freshAdminSession(ref: AdminRef): Promise<AdminRef> {
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  await test.database.query(
    "INSERT INTO admin_session(id,account_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, ref.id, hashSessionToken(token)],
  );
  return { ...ref, token, sessionId, cookie: 'qingdan_admin_session=' + token };
}

async function insertAudit(input: {
  occurredAt: string;
  action: string;
  result: 'success' | 'fail';
  actorId: string;
  actorType?: string;
  tenantId?: string | null;
  objectType: string;
  objectId?: string | null;
  changes?: Record<string, unknown> | null;
  errorCode?: string | null;
  credentialId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  reason?: string | null;
  requestId?: string;
}): Promise<string> {
  const id = randomUUID();
  await test.database.query(
    `INSERT INTO audit_log
       (id, occurred_at, tenant_id, company_id, actor_type, actor_id, credential_id, source,
        action, object_type, object_id, changes, result, error_code, request_id,
        ip, user_agent, reason, business_txn_id, dry_run)
     VALUES ($1,$2::timestamptz,$3,NULL,$4,$5,$6,'cli',$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,NULL,false)`,
    [
      id,
      input.occurredAt,
      input.tenantId ?? null,
      input.actorType ?? 'platform',
      input.actorId,
      input.credentialId ?? FIXTURE.credentialId,
      input.action,
      input.objectType,
      input.objectId ?? FIXTURE.secretObjectId,
      input.changes ? JSON.stringify(input.changes) : null,
      input.result,
      input.errorCode ?? null,
      input.requestId ?? 'req-fixture-' + randomUUID(),
      input.ip ?? FIXTURE.ip,
      input.userAgent ?? FIXTURE.ua,
      input.reason ?? FIXTURE.reasonText,
    ],
  );
  return id;
}

function auditRequest(cookie?: string, query = '', requestId?: string) {
  return app.inject({
    method: 'GET',
    url: '/api/v1/developer/audit-logs' + query,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
  });
}

beforeAll(async () => {
  test = await createTestDatabase();
  await test.database.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'合成客户','启用',1)", [T1]);
  // 审计目标管理员（用于操作人显示名解析）。
  await test.database.query(
    "INSERT INTO admin_account(id,name,phone,status) VALUES ($1,'审计操作员甲',$2,'active')",
    [FIXTURE.actorAdmin, nextPhone()],
  );
  // 非白名单/非平台/带租户/员工系统事件的干扰行（时间更新，若泄漏会排在最前）。
  const sensitiveChanges = {
    phone: FIXTURE.phone,
    password: FIXTURE.password,
    hash: FIXTURE.hash,
    sessionId: FIXTURE.credentialId,
    freeText: 'arbitrary free text changes',
    path: '/etc/passwd',
    url: 'https://example.invalid/secret',
  };
  await insertAudit({
    occurredAt: '2031-01-01T00:00:07.000Z',
    action: 'platform.secret.event',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    objectType: 'admin_account',
    changes: sensitiveChanges,
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:07.000Z',
    action: 'developer_employee_password.employee.issue',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    tenantId: T1,
    objectType: 'employee',
    changes: sensitiveChanges,
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:07.000Z',
    action: 'developer_employee_password.employee.issue',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    actorType: 'employee',
    objectType: 'employee',
    changes: sensitiveChanges,
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:07.000Z',
    action: 'developer_employee_password.employee.issue',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    actorType: 'system',
    objectType: 'employee',
    changes: sensitiveChanges,
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:07.000Z',
    action: 'employee.login',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    objectType: 'employee',
    changes: sensitiveChanges,
  });

  // 白名单内平台运维事件（含敏感原始 changes，用于验证投影脱敏）。
  await insertAudit({
    occurredAt: '2031-01-01T00:00:06.000Z',
    action: 'api_integration.admin_account.grant_scope',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    objectType: 'admin_account',
    changes: { scope: 'developer_tenants.create', granted: true, ...sensitiveChanges },
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:05.000Z',
    action: 'developer_employee_password.employee.issue',
    result: 'success',
    actorId: 'platform:ops:qingdan_ops',
    objectType: 'employee',
    changes: sensitiveChanges,
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:04.000Z',
    action: 'developer_access.account.permissions.read',
    result: 'fail',
    actorId: 'platform:' + FIXTURE.missingActor,
    objectType: 'admin_account',
    changes: sensitiveChanges,
    errorCode: 'FORBIDDEN',
    reason: FIXTURE.reasonText,
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:03.000Z',
    action: 'developer_overview.workbench.read',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    objectType: 'overview',
    changes: { customersTotal: 1, employeesTotal: 2 },
  });
  await insertAudit({
    occurredAt: '2031-01-01T00:00:02.000Z',
    action: 'developer_overview.workbench.read',
    result: 'success',
    actorId: 'platform:' + FIXTURE.actorAdmin,
    objectType: 'free_form_target',
    changes: sensitiveChanges,
  });

  A.reader = await insertAdmin({ name: '审计读者', canReadAudit: true });
  A.noPerm = await insertAdmin({ name: '无审计权' });
  A.onlyOverview = await insertAdmin({ name: '仅概览', canReadOverview: true });
  A.dynamic = await insertAdmin({ name: '动态审计权' });

  app = buildApp({
    config: testConfig({ publicBaseUrl: ORIGIN }),
    database: test.database,
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await test?.database.close();
});

const EXPECTED_2031 = [
  {
    occurredAt: '2031-01-01T00:00:06.000Z',
    action: 'api_integration.admin_account.grant_scope',
    result: 'success',
    operator: { kind: 'admin', displayName: '审计操作员甲' },
    targetType: 'admin_account',
    summaryCode: 'scope_grant_changed',
  },
  {
    occurredAt: '2031-01-01T00:00:05.000Z',
    action: 'developer_employee_password.employee.issue',
    result: 'success',
    operator: { kind: 'ops_cli', displayName: '运维 CLI' },
    targetType: 'employee',
    summaryCode: 'employee_password_issued',
  },
  {
    occurredAt: '2031-01-01T00:00:04.000Z',
    action: 'developer_access.account.permissions.read',
    result: 'fail',
    operator: { kind: 'unknown', displayName: '未知操作人' },
    targetType: 'admin_account',
    summaryCode: 'permission_snapshot_read',
  },
  {
    occurredAt: '2031-01-01T00:00:03.000Z',
    action: 'developer_overview.workbench.read',
    result: 'success',
    operator: { kind: 'admin', displayName: '审计操作员甲' },
    targetType: 'overview',
    summaryCode: 'overview_read',
  },
  {
    occurredAt: '2031-01-01T00:00:02.000Z',
    action: 'developer_overview.workbench.read',
    result: 'success',
    operator: { kind: 'admin', displayName: '审计操作员甲' },
    targetType: 'other',
    summaryCode: 'overview_read',
  },
];

function assertNoSensitiveAuditData(body: string) {
  expect(body).not.toContain(FIXTURE.phone);
  expect(body).not.toContain(FIXTURE.password);
  expect(body).not.toContain(FIXTURE.hash);
  expect(body).not.toContain(FIXTURE.credentialId);
  expect(body).not.toContain(AUDIT_SESSION);
  expect(body).not.toContain(FIXTURE.ip);
  expect(body).not.toContain(FIXTURE.ua);
  expect(body).not.toContain(FIXTURE.reasonText);
  expect(body).not.toContain(FIXTURE.secretObjectId);
  expect(body).not.toContain(FIXTURE.actorAdmin);
  expect(body).not.toContain(FIXTURE.missingActor);
  expect(body).not.toContain('platform:');
  expect(body).not.toContain('qingdan_ops');
  expect(body).not.toContain('arbitrary free text');
  expect(body).not.toContain('sensitiveChanges');
  expect(body).not.toContain('/etc/passwd');
  expect(body).not.toContain('example.invalid');
}

describe('平台运维审计列表：白名单投影、脱敏与访问审计', () => {
  it('只返回白名单平台事件并严格脱敏；操作人按名册解析或固定文字；访问本身写脱敏审计', async () => {
    const requestId = 'req-audit-list-' + randomUUID();
    const res = await auditRequest(A.reader!.cookie, '?limit=200', requestId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String(res.headers.vary)).toContain('Cookie');
    const page = res.json() as {
      items: Array<typeof EXPECTED_2031[number]>;
      nextCursor: string | null;
    };
    // 最新的 5 条是 2031 合成事件；排除租户/非平台/非白名单干扰后应完全一致。
    expect(page.items.slice(0, 5)).toEqual(EXPECTED_2031);
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual([
        'action',
        'occurredAt',
        'operator',
        'result',
        'summaryCode',
        'targetType',
      ]);
      expect(Object.keys(item.operator).sort()).toEqual(['displayName', 'kind']);
      expect(item.action).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_-]*)+$/);
      expect(['admin', 'ops_cli', 'unknown']).toContain(item.operator.kind);
    }
    const actions = page.items.map((item) => item.action);
    expect(actions).not.toContain('platform.secret.event');
    expect(actions).not.toContain('employee.login');
    // 干扰行时间更新（00:07），若泄漏会排在第一位；现在第一位是 00:06。
    expect(page.items[0]!.occurredAt).toBe('2031-01-01T00:00:06.000Z');
    assertNoSensitiveAuditData(res.body);

    // 访问本身已写入平台审计（失败/成功均受控）；第二次查询能看到上一次访问审计。
    const selfAudit = (
      await test.database.query<{
        action: string;
        result: string;
        actor_type: string;
        actor_id: string;
        credential_id: string | null;
        object_type: string;
        changes: string | null;
      }>(
        `SELECT action,result,actor_type,actor_id,credential_id,object_type,changes::text AS changes
           FROM audit_log WHERE request_id=$1`,
        [requestId],
      )
    ).rows;
    expect(selfAudit).toHaveLength(1);
    expect(selfAudit[0]).toMatchObject({
      action: 'developer_audit.event.list',
      result: 'success',
      actor_type: 'platform',
      actor_id: 'platform:' + A.reader!.id,
      credential_id: A.reader!.sessionId,
      object_type: 'audit_log',
    });
    expect(selfAudit[0]!.changes).toContain('count');
    expect(selfAudit[0]!.changes).not.toContain(FIXTURE.phone);
    expect(selfAudit[0]!.changes).not.toContain(AUDIT_SESSION);

    const second = await auditRequest(A.reader!.cookie, '?limit=200');
    expect(second.statusCode).toBe(200);
    const ownEntry = (second.json().items as Array<typeof EXPECTED_2031[number]>).find(
      (item) => item.action === 'developer_audit.event.list',
    );
    expect(ownEntry).toMatchObject({
      result: 'success',
      operator: { kind: 'admin', displayName: '审计读者' },
      targetType: 'audit_log',
      summaryCode: 'audit_read',
    });
  });

  it('result 筛选、严格参数校验与有界游标分页不重不漏、按时间倒序', async () => {
    const failed = await auditRequest(A.reader!.cookie, '?limit=200&result=fail');
    expect(failed.statusCode, failed.body).toBe(200);
    const failedItems = failed.json().items as Array<typeof EXPECTED_2031[number]>;
    expect(failedItems.length).toBeGreaterThan(0);
    expect(failedItems.every((item) => item.result === 'fail')).toBe(true);
    expect(failedItems).toContainEqual(EXPECTED_2031[2]);
    expect(failedItems).not.toContainEqual(EXPECTED_2031[0]);

    const succeeded = await auditRequest(A.reader!.cookie, '?limit=200&result=success');
    const successItems = succeeded.json().items as Array<typeof EXPECTED_2031[number]>;
    expect(successItems.every((item) => item.result === 'success')).toBe(true);
    expect(successItems).toContainEqual(EXPECTED_2031[0]);
    expect(successItems).toContainEqual(EXPECTED_2031[1]);
    expect(successItems).toContainEqual(EXPECTED_2031[3]);
    expect(successItems).not.toContainEqual(EXPECTED_2031[2]);

    for (const query of [
      '?result=ok',
      '?limit=0',
      '?limit=201',
      '?path=/etc/passwd',
      '?cursor=not-a-cursor',
      '?cursor=' +
        encodeCursor({ createdAt: '2031-01-01T00:00:00.000Z', id: 'not-uuid' }),
    ]) {
      const res = await auditRequest(A.reader!.cookie, query);
      expect(res.statusCode, query).toBe(422);
    }

    // 游标分页：两页一组遍历 success，按时间倒序不重复，覆盖 2031 合成事件。
    const seen: Array<{ occurredAt: string; action: string; summaryCode: string }> = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const query = '?limit=2&result=success' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const page = await auditRequest(A.reader!.cookie, query);
      expect(page.statusCode, page.body).toBe(200);
      const json = page.json() as {
        items: Array<{ occurredAt: string; action: string; summaryCode: string }>;
        nextCursor: string | null;
      };
      expect(json.items.length).toBeLessThanOrEqual(2);
      seen.push(...json.items.map((item) => ({ occurredAt: item.occurredAt, action: item.action, summaryCode: item.summaryCode })));
      cursor = json.nextCursor;
      if (!cursor) break;
    }
    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]!.occurredAt <= seen[index - 1]!.occurredAt).toBe(true);
    }
    const keys = seen.map((item) => item.occurredAt + '|' + item.action + '|' + item.summaryCode);
    expect(new Set(keys).size).toBe(keys.length);
    for (const expected of [EXPECTED_2031[0]!, EXPECTED_2031[1]!, EXPECTED_2031[3]!, EXPECTED_2031[4]!]) {
      expect(
        seen.some(
          (item) =>
            item.occurredAt === expected.occurredAt && item.action === expected.action,
        ),
      ).toBe(true);
    }
  });

  it('权限/身份/撤权边界：缺审计权、撤销、非运维与匿名均拒绝并写失败审计', async () => {
    const deniedRequestId = 'req-audit-denied-' + randomUUID();
    for (const cookie of [A.noPerm!.cookie, A.onlyOverview!.cookie]) {
      const denied = await auditRequest(cookie, '?limit=10', deniedRequestId);
      expect(denied.statusCode).toBe(403);
      expect(denied.headers['cache-control']).toBe('no-store');
    }
    const failedAudits = (
      await test.database.query<{ result: string; error_code: string | null; changes: string | null }>(
        `SELECT result,error_code,changes::text AS changes FROM audit_log
          WHERE request_id=$1 AND action='developer_audit.event.list'`,
        [deniedRequestId],
      )
    ).rows;
    expect(failedAudits).toHaveLength(2);
    expect(failedAudits.every((row) => row.result === 'fail' && row.error_code === 'FORBIDDEN' && row.changes === null)).toBe(true);

    for (const headers of [
      {},
      { cookie: 'qingdan_session=employee-token' },
      { cookie: A.reader!.cookie, authorization: 'Bearer synthetic-token' },
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/developer/audit-logs',
        headers,
      });
      expect(res.statusCode).toBe(401);
    }

    const initialDynamic = A.dynamic!;
    expect((await auditRequest(initialDynamic.cookie)).statusCode).toBe(403);
    await changeScopeGrant(test.database, A.dynamic!.id, 'developer_audit.read', true);
    // 授权变化撤销旧会话且不复活；用最终权限下的新会话验证 200。
    expect((await auditRequest(initialDynamic.cookie)).statusCode).toBe(401);
    A.dynamic = await freshAdminSession(initialDynamic);
    const granted = await auditRequest(A.dynamic!.cookie);
    expect(granted.statusCode, granted.body).toBe(200);
    assertNoSensitiveAuditData(granted.body);
    const grantedSession = A.dynamic!;
    await changeScopeGrant(test.database, A.dynamic!.id, 'developer_audit.read', false);
    expect((await auditRequest(grantedSession.cookie)).statusCode).toBe(401);
    A.dynamic = await freshAdminSession(grantedSession);
    expect((await auditRequest(A.dynamic!.cookie)).statusCode).toBe(403);
    expect((await auditRequest(initialDynamic.cookie)).statusCode).toBe(401);
  });

  it('MFA 认证动作与人工重置接入脱敏读取闭环：真实成功/失败审计与全部新增动作可读且不泄露', async () => {
    const mfaRing = createMfaTestKeyRing();
    const mfaApp = buildApp({
      config: testConfig({
        publicBaseUrl: ORIGIN,
        developerPasswordLoginEnabled: true,
        developerMfaKeyRing: mfaRing,
        developerMfaKeyFile: 'synthetic-audit-key',
        developerMfaKeyStatus: 'ready',
      }),
      database: test.database,
    });
    await mfaApp.ready();
    const mfaSensitive = {
      phone: '13900009999',
      password: 'mfa-raw-password-marker',
      secret: 'MFA_SECRET_MARKER_RAW',
      recoveryCode: 'MFA_RECOVERY_MARKER_RAW',
      sessionId: randomUUID(),
      code: '654321',
    };
    try {
      // 真实 MFA 绑定/验证/确认成功审计，以及真实恢复码换批失败审计。
      const mfaAccount = await insertAdmin({ name: '合成 MFA 审计操作' });
      await resetDeveloperPassword(test.database, {
        adminAccountId: mfaAccount.id,
        password: TEMP_PASSWORD,
        ttlMinutes: 30,
      });
      const flow = await completeDeveloperPasswordEnrollment({
        app: mfaApp,
        origin: ORIGIN,
        phone: mfaAccount.phone,
        tempPassword: TEMP_PASSWORD,
        finalPassword: FINAL_PASSWORD,
      });
      const wrongRegenerateMarker = '错误人工重置密码-9';
      const failedRegenerate = await mfaApp.inject({
        method: 'POST',
        url: '/api/v1/developer/auth/mfa/regenerate',
        headers: { origin: ORIGIN, cookie: flow.cookieHeader },
        payload: { password: wrongRegenerateMarker, code: totpCode(flow.secret) },
      });
      expect(failedRegenerate.statusCode, failedRegenerate.body).toBe(401);

      // 真实人工重置 CLI 成功审计（platform:ops:* -> 运维 CLI）。
      const resetTarget = await insertAdmin({ name: '合成人工重置目标' });
      const resetResult = await resetDeveloperMfaAndPassword(test.database, {
        adminAccountId: resetTarget.id,
        password: RESET_PASSWORD,
        ttlMinutes: 30,
        confirm: 'RESET-MFA',
      });
      expect(resetResult.mfaReset).toBe(true);

      // 合成 8 个 MFA 认证动作的成功/失败平台审计（含敏感原始 changes 与非法相邻动作）。
      const mfaActions = [
        ['api_integration.admin_auth.mfa_setup', 'admin_account'],
        ['api_integration.admin_auth.mfa_verify', 'admin_session'],
        ['api_integration.admin_auth.mfa_recover', 'admin_account'],
        ['api_integration.admin_auth.mfa_ack', 'admin_session'],
        ['api_integration.admin_auth.mfa_cancel', 'admin_account'],
        ['api_integration.admin_auth.mfa_regenerate', 'admin_session'],
        ['api_integration.admin_auth.logout_all', 'admin_session'],
        ['api_integration.admin_auth.security_events', 'admin_account'],
      ] as const;
      for (const [index, [action, targetType]] of mfaActions.entries()) {
        await insertAudit({
          occurredAt: `2031-01-01T00:00:01.${String(index).padStart(3, '0')}Z`,
          action,
          result: 'success',
          actorId: 'platform:' + FIXTURE.actorAdmin,
          objectType: targetType,
          changes: mfaSensitive,
        });
      }
      await insertAudit({
        occurredAt: '2031-01-01T00:00:01.008Z',
        action: 'api_integration.admin_auth.mfa_verify',
        result: 'fail',
        actorId: 'platform:' + FIXTURE.actorAdmin,
        objectType: 'admin_account',
        changes: mfaSensitive,
        errorCode: 'UNAUTHENTICATED',
      });
      await insertAudit({
        occurredAt: '2031-01-01T00:00:01.009Z',
        action: 'api_integration.admin_auth.mfa_unknown',
        result: 'success',
        actorId: 'platform:' + FIXTURE.actorAdmin,
        objectType: 'admin_account',
        changes: mfaSensitive,
      });

      const res = await auditRequest(A.reader!.cookie, '?limit=200');
      expect(res.statusCode, res.body).toBe(200);
      const items = (
        res.json() as {
          items: Array<{
            occurredAt: string;
            action: string;
            result: string;
            operator: { kind: string; displayName: string };
            targetType: string;
            summaryCode: string;
          }>;
        }
      ).items;
      for (const [action, targetType] of mfaActions) {
        expect(
          items.find(
            (item) =>
              item.occurredAt.startsWith('2031-01-01T00:00:01.') &&
              item.action === action &&
              item.result === 'success' &&
              item.operator.displayName === '审计操作员甲',
          ),
          action,
        ).toMatchObject({
          action,
          result: 'success',
          operator: { kind: 'admin', displayName: '审计操作员甲' },
          targetType,
          summaryCode: 'auth_event',
        });
      }
      expect(
        items.find(
          (item) =>
            item.action === 'api_integration.admin_auth.mfa_verify' &&
            item.result === 'fail' &&
            item.occurredAt === '2031-01-01T00:00:01.008Z',
        ),
      ).toMatchObject({
        action: 'api_integration.admin_auth.mfa_verify',
        result: 'fail',
        targetType: 'admin_account',
        summaryCode: 'auth_event',
      });
      expect(items.some((item) => item.action === 'api_integration.admin_auth.mfa_unknown')).toBe(
        false,
      );

      // 真实 HTTP 流程写入的新增动作审计可按脱敏规则读取。
      expect(
        items.find(
          (item) =>
            item.action === 'api_integration.admin_auth.mfa_setup' &&
            item.operator.displayName === '合成 MFA 审计操作',
        ),
      ).toMatchObject({
        result: 'success',
        operator: { kind: 'admin', displayName: '合成 MFA 审计操作' },
        targetType: 'admin_account',
        summaryCode: 'auth_event',
      });
      expect(
        items.find(
          (item) =>
            item.action === 'api_integration.admin_auth.mfa_verify' &&
            item.operator.displayName === '合成 MFA 审计操作',
        ),
      ).toMatchObject({
        result: 'success',
        targetType: 'admin_account',
        summaryCode: 'auth_event',
      });
      expect(
        items.find(
          (item) =>
            item.action === 'api_integration.admin_auth.mfa_ack' &&
            item.operator.displayName === '合成 MFA 审计操作',
        ),
      ).toMatchObject({
        result: 'success',
        targetType: 'admin_session',
        summaryCode: 'auth_event',
      });
      expect(
        items.find(
          (item) =>
            item.action === 'api_integration.admin_auth.mfa_regenerate' &&
            item.result === 'fail' &&
            item.operator.displayName === '合成 MFA 审计操作',
        ),
      ).toMatchObject({
        result: 'fail',
        operator: { kind: 'admin', displayName: '合成 MFA 审计操作' },
        targetType: 'admin_account',
        summaryCode: 'auth_event',
      });
      // 真实人工重置审计（运维 CLI）进入读取闭环并映射为有限摘要 mfa_reset。
      expect(
        items.find(
          (item) =>
            item.action === 'api_integration.admin_account.mfa_reset' &&
            item.operator.kind === 'ops_cli',
        ),
      ).toMatchObject({
        result: 'success',
        operator: { kind: 'ops_cli', displayName: '运维 CLI' },
        targetType: 'admin_account',
        summaryCode: 'mfa_reset',
      });

      // 原始 changes / 账号信息 / 验证材料 / 会话 / 来源 / 目标 id 均不进入读取结果。
      assertNoSensitiveAuditData(res.body);
      for (const marker of [
        mfaSensitive.phone,
        mfaSensitive.password,
        mfaSensitive.secret,
        mfaSensitive.recoveryCode,
        mfaSensitive.sessionId,
        mfaSensitive.code,
        mfaAccount.id,
        mfaAccount.phone,
        TEMP_PASSWORD,
        FINAL_PASSWORD,
        RESET_PASSWORD,
        wrongRegenerateMarker,
        flow.secret,
        flow.recoveryCodes[0]!,
        resetTarget.id,
        '127.0.0.1',
        'revokedSessions',
        'credentialVersion',
        'mustChange',
        'mfaReset',
        'ttlMinutes',
      ]) {
        expect(res.body, marker).not.toContain(marker);
      }
    } finally {
      await mfaApp.close();
    }
  });
});

describe('低权限数据库边界', () => {
  it('应用角色不能 SELECT audit_log 基表，只能经固定投影函数；函数内重检授权会话', async () => {
    await test.database.query('SET ROLE qingdan_app');
    try {
      const privileges = (
        await test.database.query<{
          tableSelect: boolean;
          listFn: boolean;
        }>(
          `SELECT has_table_privilege(current_user,'audit_log','SELECT') AS "tableSelect",
                  has_function_privilege(current_user,'developer_audit_list(uuid,uuid,timestamptz,uuid,text,integer)','EXECUTE') AS "listFn"`,
        )
      ).rows[0];
      expect(privileges).toEqual({ tableSelect: false, listFn: true });
      await expect(test.database.query('SELECT * FROM audit_log LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      });
      // 函数内部重检真实管理员会话与 developer_audit.read：伪造会话失败。
      await expect(
        test.database.query(
          `SELECT * FROM developer_audit_list($1::uuid,$2::uuid,NULL::timestamptz,NULL::uuid,NULL::text,10)`,
          [A.reader!.id, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      const ok = await auditRequest(A.reader!.cookie, '?limit=200');
      expect(ok.statusCode, ok.body).toBe(200);
      expect(
        ok.json().items.find(
          (item: { action: string; operator?: { displayName?: string } }) =>
            item.action === 'developer_audit.event.list' &&
            item.operator?.displayName === '审计读者',
        ),
      ).toMatchObject({
        action: 'developer_audit.event.list',
        operator: { kind: 'admin', displayName: '审计读者' },
        targetType: 'audit_log',
        summaryCode: 'audit_read',
      });
      assertNoSensitiveAuditData(ok.body);
    } finally {
      await test.database.query('RESET ROLE');
    }
    await test.database.query('SET ROLE qingdan_tenant_writer');
    try {
      const writer = (
        await test.database.query<{ listFn: boolean }>(
          `SELECT has_function_privilege(current_user,'developer_audit_list(uuid,uuid,timestamptz,uuid,text,integer)','EXECUTE') AS "listFn"`,
        )
      ).rows[0];
      expect(writer).toEqual({ listFn: false });
      await expect(test.database.query('SELECT * FROM audit_log LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await test.database.query('RESET ROLE');
    }
  });
});

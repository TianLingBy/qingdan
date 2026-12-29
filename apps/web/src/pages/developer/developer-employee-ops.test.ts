import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
  DeveloperCustomerEmployee,
  DeveloperEmployeeLoginStatus,
} from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import {
  EMPLOYEE_OPS_PAGE_LIMIT,
  bumpEmployeeVersionInInfiniteData,
  buildEmployeeLoginStatusIndex,
  canIssueEmployeePasswordForTarget,
  describeEmployeeLoginReadFailure,
  describeEmployeePasswordIssueError,
  employeeLoginStatusMatches,
  lastSeenText,
  lastSuccessfulLoginText,
  loginRecordStatusLabel,
  loginRecordStatusTone,
  matchEmployeeLoginStatus,
  passwordExpiresText,
  passwordStateLabel,
  passwordStateTone,
  successfulLoginText,
  validateIssuedEmployeePassword,
  type EmployeePasswordIssueTarget,
} from './developer-employee-ops';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const EMPLOYEE = '33333333-3333-4333-8333-333333333333';

const ISSUE_SCOPES = [
  'developer_employee_password.update',
  'developer_customer_accounts.read',
] as const;
const LOGIN_SCOPES = [
  'developer_employee_login.read',
  'developer_customer_accounts.read',
] as const;

function employee(overrides: Partial<DeveloperCustomerEmployee> = {}): DeveloperCustomerEmployee {
  return {
    id: EMPLOYEE,
    tenantId: TENANT,
    name: '合成员工甲',
    phoneMasked: '138****0001',
    status: '在职',
    isOwner: false,
    version: 4,
    ...overrides,
  };
}

function status(overrides: Partial<DeveloperEmployeeLoginStatus> = {}): DeveloperEmployeeLoginStatus {
  return {
    id: EMPLOYEE,
    tenantId: TENANT,
    name: '合成员工甲',
    phoneMasked: '138****0001',
    status: '在职',
    isOwner: false,
    version: 4,
    passwordState: 'temporary_pending_change',
    passwordExpiresAt: '2026-12-30T10:00:00.000Z',
    hasSuccessfulLogin: true,
    lastSuccessfulLoginAt: '2026-12-29T09:00:00.000Z',
    lastSeenAt: '2026-12-29T09:30:00.000Z',
    ...overrides,
  };
}

function issueTarget(): EmployeePasswordIssueTarget {
  return {
    identityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    tenantId: TENANT,
    tenantName: '合成客户甲',
    employeeId: EMPLOYEE,
    employeeName: '合成员工甲',
    phoneMasked: '138****0001',
    version: 4,
  };
}

describe('员工登录读取与临时密码签发门禁', () => {
  it('签发只认签发+目录读双授权，不依赖登录历史读；目标须启用租户在职且明确 isOwner=false', () => {
    expect(EMPLOYEE_OPS_PAGE_LIMIT).toBe(20);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee(),
      }),
    ).toBe(true);
    // 不需要 developer_employee_login.read。
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee(),
      }),
    ).toBe(true);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: LOGIN_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee(),
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ['developer_employee_password.update'],
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee(),
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: undefined,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee(),
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '停用',
        employee: employee(),
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee({ status: '停用' }),
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee({ isOwner: true }),
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: { ...employee(), isOwner: undefined as unknown as boolean },
      }),
    ).toBe(false);
    expect(
      canIssueEmployeePasswordForTarget({
        scopes: ISSUE_SCOPES,
        tenantId: TENANT,
        tenantStatus: '启用',
        employee: employee({ tenantId: OTHER_TENANT }),
      }),
    ).toBe(false);
  });
});

describe('登录状态严格同户同员工同版本匹配与展示', () => {
  it('同户同员工同版本且字段一致才匹配；乱序/相邻行/版本不符/姓名手机号不一致都不合并', () => {
    const target = employee();
    expect(employeeLoginStatusMatches(TENANT, target, status())).toBe(true);
    expect(employeeLoginStatusMatches(TENANT, target, status({ version: 5 }))).toBe(false);
    expect(employeeLoginStatusMatches(TENANT, target, status({ tenantId: OTHER_TENANT }))).toBe(false);
    expect(employeeLoginStatusMatches(TENANT, target, status({ id: randomUUID() }))).toBe(false);
    expect(employeeLoginStatusMatches(TENANT, target, status({ name: '另一个同名员工' }))).toBe(false);
    expect(employeeLoginStatusMatches(TENANT, target, status({ phoneMasked: '138****9999' }))).toBe(false);
    expect(employeeLoginStatusMatches(TENANT, target, status({ status: '停用' }))).toBe(false);
    expect(employeeLoginStatusMatches(TENANT, target, status({ isOwner: true }))).toBe(false);

    const otherEmployeeId = randomUUID();
    const otherEmployee = employee({ id: otherEmployeeId, name: '员工乙', phoneMasked: '138****0002', version: 7 });
    // 数组乱序 + 同名不同 id + 同 id 不同版本：只按精确键值匹配。
    const rows = [
      status({ id: otherEmployeeId, name: '合成员工甲', version: 4 }),
      status({ id: EMPLOYEE, version: 3 }),
      status({ id: otherEmployeeId, name: '员工乙', phoneMasked: '138****0002', version: 7 }),
      status(),
    ];
    const index = buildEmployeeLoginStatusIndex(TENANT, [...rows].reverse());
    expect(matchEmployeeLoginStatus(index, TENANT, target)?.version).toBe(4);
    expect(matchEmployeeLoginStatus(index, TENANT, otherEmployee)?.id).toBe(otherEmployeeId);
    expect(matchEmployeeLoginStatus(index, TENANT, { ...target, version: 9 })).toBeNull();
    expect(matchEmployeeLoginStatus(index, OTHER_TENANT, target)).toBeNull();
  });

  it('密码/登录/访问文案按服务端字段显示，null 与未知不冒充未设置/未登录', () => {
    expect(passwordStateLabel('not_set')).toBe('未设置');
    expect(passwordStateLabel('temporary_pending_change')).toBe('临时待改');
    expect(passwordStateLabel('temporary_expired')).toBe('临时已过期');
    expect(passwordStateLabel('changed')).toBe('已改密');
    expect(passwordStateLabel('other' as never)).toBe('未知');
    expect(passwordStateTone('not_set')).toBe('idle');
    expect(passwordStateTone('temporary_pending_change')).toBe('warn');
    expect(passwordStateTone('temporary_expired')).toBe('bad');
    expect(passwordStateTone('changed')).toBe('ok');

    expect(passwordExpiresText(status())).toBe('2026-12-30 18:00:00');
    expect(passwordExpiresText(status({ passwordState: 'changed', passwordExpiresAt: null }))).toBe('—');
    expect(passwordExpiresText(status({ passwordState: 'not_set', passwordExpiresAt: null }))).toBe('—');
    expect(
      passwordExpiresText(status({ passwordState: 'temporary_pending_change', passwordExpiresAt: null })),
    ).toBe('未知');
    expect(passwordExpiresText(null)).toBe('未知');

    expect(successfulLoginText(status())).toBe('有成功登录');
    expect(successfulLoginText(status({ hasSuccessfulLogin: false, lastSuccessfulLoginAt: null }))).toBe(
      '无成功登录',
    );
    expect(successfulLoginText(null)).toBe('未知');
    expect(lastSuccessfulLoginText(status())).toBe('2026-12-29 17:00:00');
    expect(
      lastSuccessfulLoginText(status({ hasSuccessfulLogin: false, lastSuccessfulLoginAt: null })),
    ).toBe('无成功登录记录');
    expect(
      lastSuccessfulLoginText(status({ hasSuccessfulLogin: true, lastSuccessfulLoginAt: null })),
    ).toBe('时间未知');
    expect(lastSuccessfulLoginText(null)).toBe('未知');
    expect(lastSeenText(status())).toBe('2026-12-29 17:30:00');
    expect(lastSeenText(status({ lastSeenAt: null }))).toBe('无访问记录');
    expect(lastSeenText(null)).toBe('未知');
    // 文案不得把最近访问/登录推断成在线。
    expect(lastSeenText(status())).not.toContain('在线');
    expect(lastSuccessfulLoginText(status())).not.toContain('在线');

    expect(loginRecordStatusLabel('active')).toBe('有效');
    expect(loginRecordStatusLabel('revoked')).toBe('已撤销');
    expect(loginRecordStatusLabel('expired')).toBe('已过期');
    expect(loginRecordStatusTone('active')).toBe('ok');
    expect(loginRecordStatusTone('revoked')).toBe('cancel');
    expect(loginRecordStatusTone('expired')).toBe('warn');
  });
});

describe('签发响应核对、错误安全文案与版本缓存更新', () => {
  it('成功响应必须严格匹配目标与新版；错误/多字段/错目标/旧版本都拒绝且不返回明文', () => {
    const target = issueTarget();
    const secret = `synth-${randomUUID()}`;
    const valid = {
      tenantId: TENANT,
      employeeId: EMPLOYEE,
      version: 5,
      temporaryPassword: secret,
      expiresAt: '2026-12-30T10:00:00.000Z',
    };
    const ok = validateIssuedEmployeePassword(valid, target);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.issued.version).toBe(5);
      expect(ok.issued.temporaryPassword.length > 0).toBe(true);
    }
    const expectRejected = (
      result: ReturnType<typeof validateIssuedEmployeePassword>,
      reason: 'invalid' | 'target' | 'version',
    ) => {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe(reason);
    };
    expectRejected(validateIssuedEmployeePassword({ ...valid, tenantId: OTHER_TENANT }, target), 'target');
    expectRejected(validateIssuedEmployeePassword({ ...valid, employeeId: randomUUID() }, target), 'target');
    expectRejected(validateIssuedEmployeePassword({ ...valid, version: 4 }, target), 'version');
    expectRejected(validateIssuedEmployeePassword({ ...valid, version: 3 }, target), 'version');
    expectRejected(validateIssuedEmployeePassword({ ...valid, extra: 'no' }, target), 'invalid');
    expectRejected(validateIssuedEmployeePassword({ ...valid, temporaryPassword: 'short' }, target), 'invalid');
    expectRejected(validateIssuedEmployeePassword(null, target), 'invalid');
  });

  it('签发/读取错误只给固定安全文案，不透传原始异常内容', () => {
    const secretMarker = `SECRET_RAW_${randomUUID()}`;
    const cases: Array<[number, string, keyof ReturnType<typeof describeEmployeePasswordIssueError>]> = [
      [401, 'UNAUTHENTICATED', 'kind'],
      [403, 'FORBIDDEN', 'kind'],
      [409, 'VERSION_CONFLICT', 'kind'],
      [428, 'PRECONDITION_REQUIRED', 'kind'],
      [0, 'NETWORK_ERROR', 'kind'],
      [503, 'INTERNAL_ERROR', 'kind'],
      [404, 'NOT_FOUND', 'kind'],
      [422, 'VALIDATION_FAILED', 'kind'],
    ];
    for (const [statusCode, code] of cases) {
      const view = describeEmployeePasswordIssueError(
        new ApiError({ status: statusCode, code, message: secretMarker }),
      );
      expect(JSON.stringify(view)).not.toContain(secretMarker);
      expect(JSON.stringify(view)).not.toContain('INTERNAL');
    }
    expect(describeEmployeePasswordIssueError(new Error(secretMarker)).kind).toBe('uncertain');
    expect(JSON.stringify(describeEmployeePasswordIssueError(new Error(secretMarker)))).not.toContain(
      secretMarker,
    );
    expect(describeEmployeePasswordIssueError(new ApiError({ status: 401, code: 'X', message: secretMarker })).kind).toBe('blocked');
    expect(describeEmployeePasswordIssueError(new ApiError({ status: 403, code: 'X', message: secretMarker })).kind).toBe('blocked');
    expect(describeEmployeePasswordIssueError(new ApiError({ status: 409, code: 'X', message: secretMarker })).kind).toBe('conflict');
    expect(describeEmployeePasswordIssueError(new ApiError({ status: 428, code: 'X', message: secretMarker })).kind).toBe('conflict');
    expect(describeEmployeePasswordIssueError(new ApiError({ status: 0, code: 'X', message: secretMarker })).kind).toBe('uncertain');
    expect(describeEmployeePasswordIssueError(new ApiError({ status: 500, code: 'X', message: secretMarker })).kind).toBe('uncertain');

    for (const scope of ['statuses', 'records'] as const) {
      for (const statusCode of [401, 403, 500, 0]) {
        const view = describeEmployeeLoginReadFailure(
          new ApiError({ status: statusCode, code: 'X', message: secretMarker }),
          scope,
        );
        expect(JSON.stringify(view)).not.toContain(secretMarker);
      }
    }
  });

  it('签发成功只按目标租户+员工更新缓存版本，保持其他行与分页结构不变', () => {
    const pages = {
      pages: [
        {
          items: [employee({ version: 4 }), employee({ id: randomUUID(), tenantId: OTHER_TENANT, version: 9 })],
          nextCursor: 'next',
        },
      ],
      pageParams: [undefined],
    };
    const updated = bumpEmployeeVersionInInfiniteData(pages, TENANT, EMPLOYEE, 5) as typeof pages;
    expect(updated.pages[0]?.items[0]?.version).toBe(5);
    expect(updated.pages[0]?.items[1]?.version).toBe(9);
    expect(updated.pages[0]?.nextCursor).toBe('next');
    expect(updated.pages[0]?.items[0]?.name).toBe(pages.pages[0]?.items[0]?.name);
    expect(bumpEmployeeVersionInInfiniteData(undefined, TENANT, EMPLOYEE, 5)).toBeUndefined();
    expect(
      (bumpEmployeeVersionInInfiniteData(pages, OTHER_TENANT, EMPLOYEE, 5) as typeof pages).pages[0]
        ?.items[0]?.version,
    ).toBe(4);
  });
});

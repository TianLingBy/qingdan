import type {
  DeveloperCustomerEmployee,
  DeveloperEmployeeLoginRecordStatus,
  DeveloperEmployeeLoginStatus,
  DeveloperEmployeePasswordIssued,
  EmployeeLoginPasswordState,
} from '@qingdan/contracts';
import { DeveloperEmployeePasswordIssuedSchema } from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import { formatShanghaiDateTime } from '../../lib/date';
import {
  canIssueEmployeeTemporaryPassword,
  canReadEmployeeLogin,
  type DeveloperScopes,
} from '../../lib/developer-access';

/**
 * #659 第五阶段 C：员工登录状态读取与单人临时密码签发纯逻辑（不触网、不持有密码）。
 *
 * - 登录读取必须双授权：developer_employee_login.read + developer_customer_accounts.read；
 * - 签发必须 developer_employee_password.update + developer_customer_accounts.read，不依赖登录读；
 * - 状态只与同户、同员工、同版本且字段一致的员工目录行合并，不按姓名/顺序/号码猜；
 * - 错误只给固定安全文案，不透传原始异常；成功响应只在调用方内存核对后再交付。
 */

export const EMPLOYEE_OPS_PAGE_LIMIT = 20;

export function canUseEmployeeLoginRead(scopes: DeveloperScopes): boolean {
  return canReadEmployeeLogin(scopes);
}

export function canUseEmployeePasswordIssue(scopes: DeveloperScopes): boolean {
  return canIssueEmployeeTemporaryPassword(scopes);
}

export interface EmployeePasswordTargetEligibility {
  readonly scopes: DeveloperScopes;
  readonly tenantId: string;
  readonly tenantStatus: string;
  readonly employee: DeveloperCustomerEmployee | null | undefined;
}

export function canIssueEmployeePasswordForTarget(input: EmployeePasswordTargetEligibility): boolean {
  if (!canUseEmployeePasswordIssue(input.scopes)) return false;
  if (!input.tenantId || input.tenantStatus !== '启用') return false;
  const employee = input.employee;
  if (!employee) return false;
  if (employee.tenantId !== input.tenantId) return false;
  if (employee.status !== '在职') return false;
  // 必须明确 isOwner === false；缺失/falsey 不得当作普通员工。
  if (employee.isOwner !== false) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 登录状态行与员工目录行必须同户、同员工、同版本，且基本展示字段一致；否则一律视为未匹配。
 * 不按姓名、数组顺序或手机号合并。
 */
export function employeeLoginStatusMatches(
  tenantId: string,
  directoryEmployee: Pick<
    DeveloperCustomerEmployee,
    'id' | 'tenantId' | 'name' | 'phoneMasked' | 'status' | 'isOwner' | 'version'
  >,
  status: DeveloperEmployeeLoginStatus,
): boolean {
  return (
    status.tenantId === tenantId &&
    directoryEmployee.tenantId === tenantId &&
    status.id === directoryEmployee.id &&
    status.version === directoryEmployee.version &&
    status.name === directoryEmployee.name &&
    status.phoneMasked === directoryEmployee.phoneMasked &&
    status.status === directoryEmployee.status &&
    status.isOwner === directoryEmployee.isOwner
  );
}

export function buildEmployeeLoginStatusIndex(
  tenantId: string,
  statuses: readonly DeveloperEmployeeLoginStatus[],
): ReadonlyMap<string, readonly DeveloperEmployeeLoginStatus[]> {
  const index = new Map<string, DeveloperEmployeeLoginStatus[]>();
  for (const status of statuses) {
    if (status.tenantId !== tenantId) continue;
    const key = `${status.tenantId}:${status.id}`;
    const existing = index.get(key);
    if (existing) existing.push(status);
    else index.set(key, [status]);
  }
  return index;
}

export function matchEmployeeLoginStatus(
  index: ReadonlyMap<string, readonly DeveloperEmployeeLoginStatus[]>,
  tenantId: string,
  employee: Pick<
    DeveloperCustomerEmployee,
    'id' | 'tenantId' | 'name' | 'phoneMasked' | 'status' | 'isOwner' | 'version'
  >,
): DeveloperEmployeeLoginStatus | null {
  if (employee.tenantId !== tenantId) return null;
  const rows = index.get(`${tenantId}:${employee.id}`);
  if (!rows) return null;
  for (const row of rows) {
    if (employeeLoginStatusMatches(tenantId, employee, row)) return row;
  }
  return null;
}

export type EmployeeOpsTone = 'idle' | 'warn' | 'bad' | 'ok' | 'cancel';

const PASSWORD_STATE_LABELS: Readonly<Record<EmployeeLoginPasswordState, string>> = {
  not_set: '未设置',
  temporary_pending_change: '临时待改',
  temporary_expired: '临时已过期',
  changed: '已改密',
};

const PASSWORD_STATE_TONES: Readonly<Record<EmployeeLoginPasswordState, EmployeeOpsTone>> = {
  not_set: 'idle',
  temporary_pending_change: 'warn',
  temporary_expired: 'bad',
  changed: 'ok',
};

export function passwordStateLabel(state: EmployeeLoginPasswordState | string): string {
  return PASSWORD_STATE_LABELS[state as EmployeeLoginPasswordState] ?? '未知';
}

export function passwordStateTone(state: EmployeeLoginPasswordState | string): EmployeeOpsTone {
  return PASSWORD_STATE_TONES[state as EmployeeLoginPasswordState] ?? 'idle';
}

export function formatEmployeeOpsTime(iso: string): string {
  return formatShanghaiDateTime(iso);
}

export function passwordExpiresText(status: DeveloperEmployeeLoginStatus | null): string {
  if (!status) return '未知';
  if (status.passwordExpiresAt !== null) return formatEmployeeOpsTime(status.passwordExpiresAt);
  if (
    status.passwordState === 'temporary_pending_change' ||
    status.passwordState === 'temporary_expired'
  ) {
    return '未知';
  }
  return '—';
}

export function successfulLoginText(status: DeveloperEmployeeLoginStatus | null): string {
  if (!status) return '未知';
  return status.hasSuccessfulLogin ? '有成功登录' : '无成功登录';
}

export function lastSuccessfulLoginText(status: DeveloperEmployeeLoginStatus | null): string {
  if (!status) return '未知';
  if (status.lastSuccessfulLoginAt !== null) return formatEmployeeOpsTime(status.lastSuccessfulLoginAt);
  return status.hasSuccessfulLogin ? '时间未知' : '无成功登录记录';
}

export function lastSeenText(status: DeveloperEmployeeLoginStatus | null): string {
  if (!status) return '未知';
  if (status.lastSeenAt !== null) return formatEmployeeOpsTime(status.lastSeenAt);
  return '无访问记录';
}

const RECORD_STATUS_LABELS: Readonly<Record<DeveloperEmployeeLoginRecordStatus, string>> = {
  active: '有效',
  revoked: '已撤销',
  expired: '已过期',
};

const RECORD_STATUS_TONES: Readonly<Record<DeveloperEmployeeLoginRecordStatus, EmployeeOpsTone>> = {
  active: 'ok',
  revoked: 'cancel',
  expired: 'warn',
};

export function loginRecordStatusLabel(status: DeveloperEmployeeLoginRecordStatus | string): string {
  return RECORD_STATUS_LABELS[status as DeveloperEmployeeLoginRecordStatus] ?? '未知';
}

export function loginRecordStatusTone(status: DeveloperEmployeeLoginRecordStatus | string): EmployeeOpsTone {
  return RECORD_STATUS_TONES[status as DeveloperEmployeeLoginRecordStatus] ?? 'idle';
}

export interface EmployeePasswordIssueTarget {
  readonly identityId: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly employeeId: string;
  readonly employeeName: string;
  readonly phoneMasked: string;
  readonly version: number;
}

export type IssuedEmployeePasswordCheck =
  | { readonly ok: true; readonly issued: DeveloperEmployeePasswordIssued }
  | { readonly ok: false; readonly reason: 'invalid' | 'target' | 'version' };

/** 成功响应必须严格符合契约、匹配目标租户/员工且版本前进；否则不交付明文。 */
export function validateIssuedEmployeePassword(
  raw: unknown,
  target: Pick<EmployeePasswordIssueTarget, 'tenantId' | 'employeeId' | 'version'>,
): IssuedEmployeePasswordCheck {
  const parsed = DeveloperEmployeePasswordIssuedSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const issued = parsed.data;
  if (issued.tenantId !== target.tenantId || issued.employeeId !== target.employeeId) {
    return { ok: false, reason: 'target' };
  }
  if (!Number.isSafeInteger(issued.version) || issued.version <= target.version) {
    return { ok: false, reason: 'version' };
  }
  if (!Number.isFinite(Date.parse(issued.expiresAt))) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, issued };
}

export type EmployeeOpsProblemKind = 'blocked' | 'conflict' | 'uncertain' | 'missing' | 'generic';

export interface EmployeeOpsProblemView {
  readonly kind: EmployeeOpsProblemKind;
  readonly title: string;
  readonly desc: string;
}

/** 签发失败只给固定安全文案：不包含服务端 message、错误堆栈、目标数据或任何密码。 */
export function describeEmployeePasswordIssueError(error: unknown): EmployeeOpsProblemView {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return {
        kind: 'blocked',
        title: '需要登录开发者后台',
        desc: '当前开发者会话无效或已过期，请重新登录开发者后台后核对状态。',
      };
    }
    if (error.status === 403) {
      return {
        kind: 'blocked',
        title: '未获签发权限',
        desc: '当前开发者账号没有签发临时密码的权限，或授权已变更，请刷新核对。',
      };
    }
    if (error.status === 409 || error.status === 428) {
      return {
        kind: 'conflict',
        title: '员工版本已变化',
        desc: '已重新加载最新目录与状态，请核对后再操作；不会自动重试或自动再签发。',
      };
    }
    if (error.status === 404) {
      return {
        kind: 'missing',
        title: '目标员工不存在或已变化',
        desc: '已重新加载最新目录与状态，请核对后再操作；不会自动重试。',
      };
    }
    if (error.status === 422) {
      return {
        kind: 'generic',
        title: '签发请求未通过校验',
        desc: '请刷新目录后重新核对目标；不会自动重试或自动再签发。',
      };
    }
    if (error.status === 0 || error.status >= 500) {
      return {
        kind: 'uncertain',
        title: '签发结果未确认',
        desc: '网络中断或响应不确定，签发可能已生效，请刷新状态核对；不会自动重试或自动再签发。',
      };
    }
  }
  return {
    kind: 'uncertain',
    title: '签发结果未确认',
    desc: '网络中断或响应不确定，签发可能已生效，请刷新状态核对；不会自动重试或自动再签发。',
  };
}

/** 登录状态/历史读取错误只给固定安全文案，不透传原始异常。 */
export function describeEmployeeLoginReadFailure(
  error: unknown,
  scope: 'statuses' | 'records',
): EmployeeOpsProblemView {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return {
        kind: 'blocked',
        title: '需要登录开发者后台',
        desc: '当前开发者会话无效或已过期，请重新登录开发者后台。',
      };
    }
    if (error.status === 403) {
      return {
        kind: 'blocked',
        title: '未获查看权限',
        desc:
          scope === 'statuses'
            ? '当前开发者账号没有查看员工登录状态的权限，或授权已变更，请刷新核对。'
            : '当前开发者账号没有查看员工登录记录的权限，或授权已变更，请刷新核对。',
      };
    }
    if (error.status === 404) {
      return {
        kind: 'missing',
        title: '目标不存在或已变化',
        desc: '请刷新目录后重试。',
      };
    }
  }
  return {
    kind: 'generic',
    title: scope === 'statuses' ? '员工登录状态加载失败' : '员工登录记录加载失败',
    desc: '网络波动或服务暂不可用，请稍后重试。',
  };
}

/**
 * 只更新缓存中同一租户+员工行的 version（签发成功后的新版），不写入明文/完整响应，
 * 保留无限查询的 pages/pageParams 及行内其他字段。
 */
export function bumpEmployeeVersionInInfiniteData<T>(
  data: T | undefined,
  tenantId: string,
  employeeId: string,
  version: number,
): T | undefined {
  if (!isRecord(data)) return data;
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.pages)) return data;
  let anyChanged = false;
  const pages = record.pages.map((page) => {
    if (!isRecord(page) || !Array.isArray(page.items)) return page;
    let pageChanged = false;
    const items = page.items.map((item) => {
      if (
        isRecord(item) &&
        item.id === employeeId &&
        item.tenantId === tenantId &&
        typeof item.version === 'number'
      ) {
        pageChanged = true;
        return { ...item, version };
      }
      return item;
    });
    if (!pageChanged) return page;
    anyChanged = true;
    return { ...page, items };
  });
  if (!anyChanged) return data;
  return { ...record, pages } as T;
}

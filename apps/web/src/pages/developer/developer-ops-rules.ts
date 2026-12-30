import {
  DELEGATABLE_DEVELOPER_PERMISSIONS,
  type DelegatableDeveloperPermission,
} from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import {
  canConfigureEmployeePasswordGrant,
  canEditAccountPermissions,
  canEnterDeveloperConsole,
  canManageAccountStatus,
  canReadAccountPermissions,
  canReadDeveloperAudit,
  canReadDeveloperOverview,
  canToggleAdminAccount,
  canViewAccountPermissions,
  type DeveloperAccountLike,
  type DeveloperScopes,
} from '../../lib/developer-access';

/**
 * #659 第五阶段 B：开发者运维页面纯规则（登录落点、逐行双门禁、中文状态映射）。
 *
 * 所有判断只认真实 scopes 与后端 capabilities，缺失默认拒绝；不按姓名、手机号、
 * 序号、职位或任何前端推断放行。映射不到的值返回固定中文兜底，不把原始自由文本画上屏。
 */

export type DeveloperLandingPath =
  | '/developer/overview'
  | '/developer/audit-logs'
  | '/developer/customers'
  | '/developer/business'
  | '/developer';

function hasScope(scopes: DeveloperScopes, scope: string): boolean {
  return scopes !== undefined && scopes.includes(scope);
}

/**
 * 登录成功后的私有落点：
 * 1. 可读运维工作台优先；2. 可读运维审计；3. 保留仅目录读者进入客户页；
 * 4. D111 业务只读；5. 管理员名册（api_integration.read）；无可访问项返回 null。
 */
export function developerLandingPath(scopes: DeveloperScopes): DeveloperLandingPath | null {
  if (canReadDeveloperOverview(scopes)) return '/developer/overview';
  if (canReadDeveloperAudit(scopes)) return '/developer/audit-logs';
  if (hasScope(scopes, 'developer_customer_accounts.read')) return '/developer/customers';
  if (hasScope(scopes, 'developer_business.read')) return '/developer/business';
  if (canEnterDeveloperConsole(scopes)) return '/developer';
  return null;
}

export function canReadDeveloperBusiness(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'developer_business.read');
}

export function canReadCustomerDirectory(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'developer_customer_accounts.read');
}

/** 账号行可带展示字段（姓名/手机号/职位等），但授权判定只读 capabilities 与 scopes。 */
export interface DeveloperAccountRowLike extends DeveloperAccountLike {
  readonly name?: string;
  readonly phone?: string;
  readonly position?: string;
}

export interface AccountSnapshotConsistencyInput {
  readonly accountId: string;
  readonly status: string;
  readonly version: number;
}

export interface AccountRowConsistencyInput extends DeveloperAccountRowLike {
  readonly id?: string;
  readonly version?: number;
}

function capabilityFlags(
  capabilities: DeveloperAccountLike['capabilities'] | undefined,
): readonly boolean[] {
  return [
    capabilities?.canViewPermissions === true,
    capabilities?.canManageStatus === true,
    capabilities?.canConfigureEmployeePasswordGrant === true,
  ];
}

/** 列表刷新后，状态/版本/三项能力位任一变化都视为当前行已变化。 */
export function accountRowChanged(
  previous: AccountRowConsistencyInput | null | undefined,
  current: AccountRowConsistencyInput | null | undefined,
): boolean {
  if (!previous || !current) return true;
  if (previous.status !== current.status) return true;
  if (previous.version !== current.version) return true;
  const before = capabilityFlags(previous.capabilities);
  const after = capabilityFlags(current.capabilities);
  return before.some((value, index) => value !== after[index]);
}

/**
 * 权限快照必须与当前名册行完全一致，且本次操作者未变化：
 * accountId / status / version 任一不符（包括快照更新版本或已启用）都不得套用到旧意图。
 */
export function isAccountSnapshotConsistent(
  snapshot: AccountSnapshotConsistencyInput,
  account: AccountRowConsistencyInput | null | undefined,
  openedBy: string | null | undefined,
  currentOperatorId: string | null | undefined,
): boolean {
  if (!account || account.id === undefined || account.version === undefined) return false;
  if (openedBy === undefined || openedBy === null || openedBy.length === 0) return false;
  if (currentOperatorId === undefined || currentOperatorId === null || openedBy !== currentOperatorId) {
    return false;
  }
  return (
    snapshot.accountId === account.id &&
    snapshot.status === account.status &&
    snapshot.version === account.version
  );
}

/** 账号启停：真实 `api_integration.update` scope 与行级 canManageStatus 能力位双门禁。 */
export function canToggleAdminAccountRow(
  account: DeveloperAccountRowLike | null | undefined,
  scopes: DeveloperScopes,
): boolean {
  return canToggleAdminAccount(scopes) && canManageAccountStatus(account);
}

/** 查看权限快照：真实 `developer_access.read` scope 与行级 canViewPermissions 能力位双门禁。 */
export function canViewAccountPermissionsRow(
  account: DeveloperAccountRowLike | null | undefined,
  scopes: DeveloperScopes,
): boolean {
  return canReadAccountPermissions(scopes) && canViewAccountPermissions(account);
}

/** 修改权限：`developer_access.update` + 可查看能力位 + 目标停用态，缺一不可。 */
export function canEditAccountPermissionsRow(
  account: DeveloperAccountRowLike | null | undefined,
  scopes: DeveloperScopes,
): boolean {
  return canEditAccountPermissions(account, scopes);
}

/**
 * 独立签发权开关：需同时具备 `developer_access.update` 与
 * `developer_employee_password.update` scope，以及后端行级能力位
 * canConfigureEmployeePasswordGrant（隐含唯一主账号 + 停用预置子账号范围）。
 */
export function canConfigureEmployeePasswordGrantRow(
  account: DeveloperAccountRowLike | null | undefined,
  scopes: DeveloperScopes,
): boolean {
  return (
    hasScope(scopes, 'developer_access.update') &&
    hasScope(scopes, 'developer_employee_password.update') &&
    canConfigureEmployeePasswordGrant(account)
  );
}

/** 权限集按契约规范顺序去重过滤；空集允许（撤权），未知值丢弃。 */
export function orderedPermissions(selected: readonly string[]): DelegatableDeveloperPermission[] {
  const set = new Set(selected);
  return DELEGATABLE_DEVELOPER_PERMISSIONS.filter((permission) => set.has(permission));
}

export function isVersionConflictError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 409 || error.status === 428);
}

export interface DeveloperLogoutFailureOutcome {
  readonly confirmed: boolean;
  readonly message: string;
}

/**
 * 开发者退出失败分类：
 * - 只有 401（明确会话已失效）可视为已退出；
 * - 网络断连、5xx、403 及其他错误一律未确认，必须给出「未确认退出，请勿离开设备」警告。
 * 成功（2xx resolve）由调用方直接按已确认处理。
 */
export function describeDeveloperLogoutFailure(error: unknown): DeveloperLogoutFailureOutcome {
  if (error instanceof ApiError && error.status === 401) {
    return { confirmed: true, message: '' };
  }
  const warning = '未确认退出，请勿离开设备。';
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return { confirmed: false, message: `${warning}网络连接中断，请检查网络后重试退出。` };
    }
    if (error.status === 403) {
      return { confirmed: false, message: `${warning}服务端未允许当前退出请求，请重试退出。` };
    }
    if (error.status >= 500) {
      return { confirmed: false, message: `${warning}服务暂时不可用，请稍后重试退出。` };
    }
  }
  return { confirmed: false, message: `${warning}请检查网络后重试退出。` };
}

/* ------------------------------ 中文状态映射 ------------------------------ */

const NOTICE_LABELS: Readonly<Record<string, string>> = {
  DEPLOYMENT_SUMMARY_MISSING: '摘要文件缺失',
  DEPLOYMENT_SUMMARY_INVALID: '摘要格式无效',
  DEPLOYMENT_SUMMARY_OVERSIZED: '摘要文件超过大小限制',
  DEPLOYMENT_SUMMARY_UNREADABLE: '摘要文件无法读取',
  DEPLOYMENT_SUMMARY_STALE: '摘要已过时（非当前状态）',
  DEPLOYMENT_SUMMARY_FUTURE: '摘要采集时间异常（未来）',
  DEPLOYMENT_ALERT_WARNING: '存在警告级别告警',
  DEPLOYMENT_ALERT_CRITICAL: '存在严重级别告警',
  DEPLOYMENT_LATEST_BACKUP_FAILED: '最新一次备份失败',
  DEPLOYMENT_BACKUP_UNKNOWN: '没有备份记录，备份状态未知',
};

export function overviewNoticeLabel(notice: string): string {
  return NOTICE_LABELS[notice] ?? '未知提示';
}

const DEPLOYMENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  ok: '正常',
  stale: '已过时',
  missing: '缺失',
  invalid: '格式无效',
  oversized: '超过大小限制',
  unreadable: '无法读取',
};

export function deploymentStatusLabel(status: string): string {
  return DEPLOYMENT_STATUS_LABELS[status] ?? '未知状态';
}

const SERVICE_STATUS_LABELS: Readonly<Record<string, string>> = {
  ok: '正常',
  degraded: '降级',
  unknown: '未知',
};

export function serviceStatusLabel(status: string): string {
  return SERVICE_STATUS_LABELS[status] ?? '未知';
}

const ALERT_CODE_LABELS: Readonly<Record<string, string>> = {
  backup_failed: '备份失败',
  backup_stale: '备份过期',
  deployment_unhealthy: '部署异常',
  certificate_expiring: '证书即将过期',
  disk_pressure: '磁盘压力',
};

export function alertCodeLabel(code: string): string {
  return ALERT_CODE_LABELS[code] ?? '未知告警';
}

const ALERT_LEVEL_LABELS: Readonly<Record<string, string>> = {
  info: '提示',
  warning: '警告',
  critical: '严重',
};

export function alertLevelLabel(level: string): string {
  return ALERT_LEVEL_LABELS[level] ?? '未知级别';
}

const BACKUP_RESULT_LABELS: Readonly<Record<string, string>> = {
  success: '成功',
  failed: '失败',
};

export function backupResultLabel(result: string): string {
  return BACKUP_RESULT_LABELS[result] ?? '未知结果';
}

const AUDIT_ACTION_PREFIX_LABELS: readonly [prefix: string, label: string][] = [
  ['developer_overview.', '运维工作台'],
  ['developer_audit.', '运维审计'],
  ['developer_access.', '运维授权'],
  ['developer_customer_accounts.', '客户账号目录'],
  ['developer_tenants.', '客户整户管理'],
  ['developer_business.', '业务只读'],
  ['developer_employee_login.', '员工登录读取'],
  ['developer_employee_password.', '临时密码签发'],
  ['api_integration.admin_auth.', '开发者认证'],
  ['api_integration.admin_account.', '管理员名册'],
];

const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  'api_integration.admin_auth.mfa_setup': '绑定运维 MFA',
  'api_integration.admin_auth.mfa_verify': '运维 MFA 验证',
  'api_integration.admin_auth.mfa_recover': '恢复码验证',
  'api_integration.admin_auth.mfa_ack': '确认已保存恢复码',
  'api_integration.admin_auth.mfa_cancel': '取消 MFA 验证',
  'api_integration.admin_auth.mfa_regenerate': '重新生成恢复码',
  'api_integration.admin_auth.logout_all': '退出全部运维设备',
  'api_integration.admin_auth.security_events': '查看登录安全提醒',
  'api_integration.admin_account.mfa_reset': '人工重置 MFA 与密码',
};

export function auditActionLabel(action: string): string {
  const exact = AUDIT_ACTION_LABELS[action];
  if (exact !== undefined) return exact;
  for (const [prefix, label] of AUDIT_ACTION_PREFIX_LABELS) {
    if (action.startsWith(prefix)) return label;
  }
  return '未知动作';
}

const AUDIT_SUMMARY_LABELS: Readonly<Record<string, string>> = {
  account_bootstrapped: '首次开通账号',
  account_created: '新建管理员账号',
  account_updated: '修改管理员账号',
  account_listed: '查看管理员名册',
  grant_changed: '变更账号授权',
  scope_grant_changed: '变更独立域授权',
  primary_designated: '指定唯一主账号',
  company_grant_changed: '变更公司授权',
  dual_identity_granted: '授予双身份',
  password_reset: '重置登录密码',
  mfa_reset: '人工重置 MFA 与密码',
  accounts_provisioned: '预置运维账号',
  auth_event: '登录认证事件',
  permission_snapshot_read: '查看权限快照',
  permission_snapshot_updated: '修改权限快照',
  customer_directory_read: '查看客户目录',
  customer_employee_read: '查看客户员工',
  customer_employee_created: '新建客户员工',
  customer_employee_status_changed: '变更员工状态',
  customer_employee_renamed: '修改员工姓名',
  customer_employee_options_read: '查看员工候选',
  tenant_created: '新建客户',
  tenant_status_changed: '变更客户状态',
  tenant_renamed: '修改客户名称',
  employee_login_status_read: '查看员工登录状态',
  employee_login_records_read: '查看员工登录记录',
  employee_password_issued: '签发临时密码',
  employee_password_grant_updated: '变更签发权开关',
  business_read: '查看业务只读数据',
  overview_read: '查看运维工作台',
  audit_read: '查看运维审计',
  other_operation: '其他运维操作',
};

export function auditSummaryLabel(code: string): string {
  return AUDIT_SUMMARY_LABELS[code] ?? '未知摘要';
}

const TARGET_TYPE_LABELS: Readonly<Record<string, string>> = {
  admin_account: '管理员账号',
  admin_session: '管理员会话',
  admin_login_code: '登录验证码',
  tenant: '客户',
  employee: '员工',
  company: '公司',
  position: '岗位',
  developer_read_grant: '业务只读授权',
  developer_dual_identity_grant: '双身份授权',
  developer_business: '业务只读',
  overview: '运维工作台',
  audit_log: '运维审计',
  http_request: 'HTTP 请求',
  session: '员工会话',
  other: '其他',
};

export function targetTypeLabel(type: string): string {
  return TARGET_TYPE_LABELS[type] ?? '其他';
}

const OPERATOR_KIND_LABELS: Readonly<Record<string, string>> = {
  admin: '管理员',
  ops_cli: '运维 CLI',
  unknown: '未知操作人',
};

export function operatorKindLabel(kind: string): string {
  return OPERATOR_KIND_LABELS[kind] ?? '未知操作人';
}

const PERMISSION_LABELS: Readonly<Record<string, string>> = {
  'api_integration.create': '新建管理员账号',
  'api_integration.update': '启停管理员账号',
  'developer_customer_accounts.read': '查看客户账号目录',
  'developer_customer_accounts.create': '新建客户与员工账号',
  'developer_customer_accounts.update': '修改客户与员工账号',
  'developer_tenants.create': '新建客户与首家公司',
  'developer_tenants.update': '整户启停与改名',
};

export function permissionLabel(permission: string): string {
  return PERMISSION_LABELS[permission] ?? '未知权限';
}

const AUDIT_RESULT_LABELS: Readonly<Record<string, string>> = {
  success: '成功',
  fail: '失败',
};

export function auditResultLabel(result: string): string {
  return AUDIT_RESULT_LABELS[result] ?? '未知结果';
}

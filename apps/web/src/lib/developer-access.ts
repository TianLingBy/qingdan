/**
 * 开发者控制台的可见 / 可操作判断。
 *
 * 开发者后台使用**独立开发者会话**，身份来自 `GET /api/v1/developer/auth/me` 返回的
 * `scopes`（如 `api_integration.read`），不是员工 `ScopeMatrix`。这里不写任何职位判断：
 * - `api_integration.read`   → 进开发者控制台、看账号列表；
 * - `api_integration.create` → 新建账号；
 * - `api_integration.update` → 启用 / 停用账号。
 *
 * 前端判断只决定显不显示；后端端点由 `requireAdminScope` 兜底。
 */

export type DeveloperScopes = readonly string[] | undefined;

function hasScope(scopes: DeveloperScopes, scope: string): boolean {
  return scopes !== undefined && scopes.includes(scope);
}

export function canEnterDeveloperConsole(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'api_integration.read');
}

export function canCreateAdminAccount(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'api_integration.create');
}

export function canToggleAdminAccount(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'api_integration.update');
}

function hasAllScopes(scopes: DeveloperScopes, required: readonly string[]): boolean {
  return scopes !== undefined && required.every((scope) => scopes.includes(scope));
}

/** 工作台只读：独立 `developer_overview.read`，不从 `api_integration.read` 派生。 */
export function canReadDeveloperOverview(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'developer_overview.read');
}

/** 平台运维审计只读：独立 `developer_audit.read`。 */
export function canReadDeveloperAudit(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'developer_audit.read');
}

/**
 * 员工登录状态/记录读取：必须同时具备 `developer_employee_login.read` 与
 * `developer_customer_accounts.read`；目录读本身不等于能看登录，单独登录读也不放行。
 */
export function canReadEmployeeLogin(scopes: DeveloperScopes): boolean {
  return hasAllScopes(scopes, [
    'developer_employee_login.read',
    'developer_customer_accounts.read',
  ]);
}

/** 预置子账号权限快照只读：独立 `developer_access.read`。 */
export function canReadAccountPermissions(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'developer_access.read');
}

/** 修改预置停用子账号权限：独立 `developer_access.update`（目标还须停用，见 canEditAccountPermissions）。 */
export function canUpdateAccountPermissions(scopes: DeveloperScopes): boolean {
  return hasScope(scopes, 'developer_access.update');
}

/**
 * 单个普通员工临时密码签发：需要 `developer_employee_password.update` 与
 * `developer_customer_accounts.read`；刻意不依赖 `developer_employee_login.read`。
 */
export function canIssueEmployeeTemporaryPassword(scopes: DeveloperScopes): boolean {
  return hasAllScopes(scopes, [
    'developer_employee_password.update',
    'developer_customer_accounts.read',
  ]);
}

export interface DeveloperAccountCapabilitiesLike {
  readonly canViewPermissions?: boolean;
  readonly canManageStatus?: boolean;
  readonly canConfigureEmployeePasswordGrant?: boolean;
}

export interface DeveloperAccountLike {
  readonly status?: string;
  readonly capabilities?: DeveloperAccountCapabilitiesLike | null;
}

function capabilityFlag(
  account: DeveloperAccountLike | null | undefined,
  key: keyof DeveloperAccountCapabilitiesLike,
): boolean {
  // 缺失、null 或非布尔一律禁用；不按姓名、顺序、手机号或任何推断放行。
  return account?.capabilities?.[key] === true;
}

export function canViewAccountPermissions(account: DeveloperAccountLike | null | undefined): boolean {
  return capabilityFlag(account, 'canViewPermissions');
}

export function canManageAccountStatus(account: DeveloperAccountLike | null | undefined): boolean {
  return capabilityFlag(account, 'canManageStatus');
}

export function canConfigureEmployeePasswordGrant(
  account: DeveloperAccountLike | null | undefined,
): boolean {
  return capabilityFlag(account, 'canConfigureEmployeePasswordGrant');
}

/**
 * 修改账号权限必须是候选停用态，且同时具备更新 scope 与该行可查看权限快照的能力位。
 * 权限提交最终由后端权威校验兜底。
 */
export function canEditAccountPermissions(
  account: DeveloperAccountLike | null | undefined,
  scopes: DeveloperScopes,
): boolean {
  return (
    canUpdateAccountPermissions(scopes) &&
    account?.status === 'disabled' &&
    canViewAccountPermissions(account)
  );
}

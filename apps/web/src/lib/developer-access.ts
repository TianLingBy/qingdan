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
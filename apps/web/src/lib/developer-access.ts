import type { ScopeMatrix } from '@Qingdan/contracts';
import { allows } from './access';

/**
 * 开发者控制台的可见 / 可操作判断。
 *
 * 2026-12-08 用户拍板：**复用 `api_integration` 域**，不新增 domain，也不写任何职位判断。
 * 谁被授予了下面的 scope，谁就能做对应的事：
 * - `api_integration.read`   → 进开发者控制台、看账号列表；
 * - `api_integration.create` → 新建账号；
 * - `api_integration.update` → 启用 / 停用账号。
 *
 * 前端判断只决定显不显示；后端端点落地后由 `requireScope` 兜底。
 */

export function canEnterDeveloperConsole(scope: ScopeMatrix | undefined): boolean {
  return allows(scope, 'api_integration', 'read');
}

export function canCreateAdminAccount(scope: ScopeMatrix | undefined): boolean {
  return allows(scope, 'api_integration', 'create');
}

export function canToggleAdminAccount(scope: ScopeMatrix | undefined): boolean {
  return allows(scope, 'api_integration', 'update');
}

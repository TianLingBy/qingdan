import { describe, expect, it } from 'vitest';
import {
  canCreateAdminAccount,
  canEnterDeveloperConsole,
  canToggleAdminAccount,
} from './developer-access';

/** 开发者控制台按独立开发者会话的 scopes 判权（不是员工 ScopeMatrix）。 */
describe('developer-access（独立开发者 scopes）', () => {
  it('按 api_integration.read / create / update 分别放行', () => {
    expect(canEnterDeveloperConsole(undefined)).toBe(false);
    expect(canEnterDeveloperConsole([])).toBe(false);
    expect(canEnterDeveloperConsole(['api_integration.read'])).toBe(true);
    expect(canCreateAdminAccount(['api_integration.read'])).toBe(false);
    expect(canCreateAdminAccount(['api_integration.read', 'api_integration.create'])).toBe(true);
    expect(canToggleAdminAccount(['api_integration.read'])).toBe(false);
    expect(canToggleAdminAccount(['api_integration.read', 'api_integration.update'])).toBe(true);
  });
});
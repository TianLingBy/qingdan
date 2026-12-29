import { describe, expect, it } from 'vitest';
import {
  canConfigureEmployeePasswordGrant,
  canCreateAdminAccount,
  canEditAccountPermissions,
  canEnterDeveloperConsole,
  canIssueEmployeeTemporaryPassword,
  canManageAccountStatus,
  canReadAccountPermissions,
  canReadDeveloperAudit,
  canReadDeveloperOverview,
  canReadEmployeeLogin,
  canToggleAdminAccount,
  canUpdateAccountPermissions,
  canViewAccountPermissions,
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

  it('新只读域按独立 scope 判定，缺项/无 scopes/无关权限一律拒绝', () => {
    for (const scope of ['developer_overview.read', 'developer_audit.read']) {
      expect(canReadDeveloperOverview([scope])).toBe(scope === 'developer_overview.read');
      expect(canReadDeveloperAudit([scope])).toBe(scope === 'developer_audit.read');
    }
    expect(canReadDeveloperOverview(undefined)).toBe(false);
    expect(canReadDeveloperAudit(undefined)).toBe(false);
    expect(canReadDeveloperOverview([])).toBe(false);
    expect(canReadDeveloperAudit([])).toBe(false);
    expect(canReadDeveloperOverview(['api_integration.read'])).toBe(false);
    expect(canReadDeveloperAudit(['developer_overview.read'])).toBe(false);
    expect(
      canReadDeveloperOverview(['developer_overview.read', 'developer_audit.read']),
    ).toBe(true);
    expect(canReadDeveloperAudit(['developer_overview.read', 'developer_audit.read'])).toBe(true);
  });

  it('员工登录读取必须双授权：目录读不等于能看登录，单独登录读也不放行', () => {
    expect(canReadEmployeeLogin(undefined)).toBe(false);
    expect(canReadEmployeeLogin([])).toBe(false);
    expect(canReadEmployeeLogin(['developer_customer_accounts.read'])).toBe(false);
    expect(canReadEmployeeLogin(['developer_employee_login.read'])).toBe(false);
    expect(canReadEmployeeLogin(['api_integration.read'])).toBe(false);
    expect(
      canReadEmployeeLogin([
        'developer_customer_accounts.read',
        'developer_employee_login.read',
      ]),
    ).toBe(true);
  });

  it('权限快照/修改与签发按各自独立 scope 判定，签发不依赖登录历史权限', () => {
    expect(canReadAccountPermissions(undefined)).toBe(false);
    expect(canReadAccountPermissions(['developer_customer_accounts.read'])).toBe(false);
    expect(canReadAccountPermissions(['developer_access.read'])).toBe(true);
    expect(canReadAccountPermissions(['developer_access.update'])).toBe(false);
    expect(canUpdateAccountPermissions(undefined)).toBe(false);
    expect(canUpdateAccountPermissions(['developer_access.read'])).toBe(false);
    expect(canUpdateAccountPermissions(['developer_access.update'])).toBe(true);
    expect(canUpdateAccountPermissions(['api_integration.update'])).toBe(false);

    expect(canIssueEmployeeTemporaryPassword(undefined)).toBe(false);
    expect(canIssueEmployeeTemporaryPassword([])).toBe(false);
    expect(canIssueEmployeeTemporaryPassword(['developer_employee_password.update'])).toBe(false);
    expect(canIssueEmployeeTemporaryPassword(['developer_customer_accounts.read'])).toBe(false);
    expect(canIssueEmployeeTemporaryPassword(['developer_employee_login.read'])).toBe(false);
    expect(
      canIssueEmployeeTemporaryPassword([
        'developer_employee_password.update',
        'developer_customer_accounts.read',
      ]),
    ).toBe(true);
    // 目录读 + 签发权限即足够，不需要登录历史读权限。
    expect(
      canIssueEmployeeTemporaryPassword([
        'developer_employee_password.update',
        'developer_customer_accounts.read',
        'developer_employee_login.read',
      ]),
    ).toBe(true);
  });

  it('账号可操作性只认服务端能力位：缺失/非布尔/false 一律禁用，不按姓名/顺序/手机号猜', () => {
    const unknown = { name: '预置主账号', phone: '138****0001', status: 'disabled' } as never;
    expect(canViewAccountPermissions(undefined)).toBe(false);
    expect(canViewAccountPermissions(null)).toBe(false);
    expect(canViewAccountPermissions(unknown)).toBe(false);
    expect(canManageAccountStatus(unknown)).toBe(false);
    expect(canConfigureEmployeePasswordGrant(unknown)).toBe(false);
    expect(canViewAccountPermissions({ capabilities: {} })).toBe(false);
    expect(canViewAccountPermissions({ capabilities: { canViewPermissions: 'true' as never } })).toBe(false);
    expect(canViewAccountPermissions({ capabilities: { canViewPermissions: 1 as never } })).toBe(false);

    const off = {
      capabilities: {
        canViewPermissions: false,
        canManageStatus: false,
        canConfigureEmployeePasswordGrant: false,
      },
    };
    expect(canViewAccountPermissions(off)).toBe(false);
    expect(canManageAccountStatus(off)).toBe(false);
    expect(canConfigureEmployeePasswordGrant(off)).toBe(false);

    const on = {
      name: '任意名字',
      phone: '138****0002',
      status: 'disabled',
      position: '老板',
      capabilities: {
        canViewPermissions: true,
        canManageStatus: true,
        canConfigureEmployeePasswordGrant: true,
      },
    };
    expect(canViewAccountPermissions(on)).toBe(true);
    expect(canManageAccountStatus(on)).toBe(true);
    expect(canConfigureEmployeePasswordGrant(on)).toBe(true);
  });

  it('修改权限必须同时具备更新 scope、权限快照能力位且目标为停用态', () => {
    const disabled = {
      status: 'disabled',
      capabilities: {
        canViewPermissions: true,
        canManageStatus: true,
        canConfigureEmployeePasswordGrant: false,
      },
    };
    const active = { ...disabled, status: 'active' };
    const update = ['developer_access.update'];
    expect(canEditAccountPermissions(disabled, update)).toBe(true);
    expect(canEditAccountPermissions(active, update)).toBe(false);
    expect(canEditAccountPermissions(disabled, ['developer_access.read'])).toBe(false);
    expect(canEditAccountPermissions(disabled, undefined)).toBe(false);
    expect(
      canEditAccountPermissions(
        { status: 'disabled', capabilities: { canViewPermissions: false } },
        update,
      ),
    ).toBe(false);
    expect(canEditAccountPermissions(undefined, update)).toBe(false);
    expect(
      canEditAccountPermissions({ status: 'disabled', name: '主账号' } as never, update),
    ).toBe(false);
  });
});

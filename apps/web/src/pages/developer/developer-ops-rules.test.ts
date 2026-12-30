import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import {
  accountRowChanged,
  alertCodeLabel,
  alertLevelLabel,
  auditActionLabel,
  auditSummaryLabel,
  backupResultLabel,
  canConfigureEmployeePasswordGrantRow,
  canEditAccountPermissionsRow,
  canToggleAdminAccountRow,
  canViewAccountPermissionsRow,
  deploymentStatusLabel,
  describeDeveloperLogoutFailure,
  developerLandingPath,
  isAccountSnapshotConsistent,
  operatorKindLabel,
  orderedPermissions,
  overviewNoticeLabel,
  permissionLabel,
  serviceStatusLabel,
  targetTypeLabel,
} from './developer-ops-rules';

/**
 * #659 第五阶段 B：开发者运维页面纯规则（落点、双门禁、中文状态映射）。
 * 合成数据、不触网；所有授权缺失默认拒绝，不按姓名/手机号/顺序猜。
 */

const ALL_SCOPES = [
  'api_integration.read',
  'api_integration.update',
  'developer_access.read',
  'developer_access.update',
  'developer_employee_password.update',
  'developer_overview.read',
  'developer_audit.read',
  'developer_customer_accounts.read',
  'developer_business.read',
];

const CAPABILITIES = {
  canViewPermissions: true,
  canManageStatus: true,
  canConfigureEmployeePasswordGrant: true,
};

describe('developerLandingPath 登录落点与授权优先顺序', () => {
  it('可读工作台最优先；其次审计；保留仅目录读者进入客户页；业务/名册各自可达', () => {
    expect(developerLandingPath(ALL_SCOPES)).toBe('/developer/overview');
    expect(
      developerLandingPath([
        'developer_audit.read',
        'api_integration.read',
        'developer_customer_accounts.read',
      ]),
    ).toBe('/developer/audit-logs');
    expect(
      developerLandingPath(['api_integration.read', 'developer_customer_accounts.read']),
    ).toBe('/developer/customers');
    expect(developerLandingPath(['api_integration.read', 'developer_business.read'])).toBe(
      '/developer/business',
    );
    expect(developerLandingPath(['api_integration.read'])).toBe('/developer');
  });

  it('无可访问项返回 null；不把无关权限或缺失 scopes 当成有权限', () => {
    expect(developerLandingPath(undefined)).toBeNull();
    expect(developerLandingPath([])).toBeNull();
    expect(developerLandingPath(['developer_access.read', 'developer_access.update'])).toBeNull();
    expect(developerLandingPath(['unknown.scope'])).toBeNull();
  });
});

describe('账号逐行 scope + 能力位双门禁', () => {
  const disabledSub = {
    name: '任意姓名',
    phone: '138****0001',
    status: 'disabled',
    capabilities: CAPABILITIES,
  };
  const activeSub = { ...disabledSub, status: 'active' };

  it('查看权限：developer_access.read + canViewPermissions 双通过，缺一不可', () => {
    expect(canViewAccountPermissionsRow(disabledSub, ALL_SCOPES)).toBe(true);
    expect(canViewAccountPermissionsRow(disabledSub, ['api_integration.read'])).toBe(false);
    expect(
      canViewAccountPermissionsRow({ ...disabledSub, capabilities: undefined }, ALL_SCOPES),
    ).toBe(false);
    expect(
      canViewAccountPermissionsRow(
        { ...disabledSub, capabilities: { canViewPermissions: false } },
        ALL_SCOPES,
      ),
    ).toBe(false);
  });

  it('修改权限：须 developer_access.update + 可查看能力位 + 停用态', () => {
    expect(canEditAccountPermissionsRow(disabledSub, ALL_SCOPES)).toBe(true);
    expect(canEditAccountPermissionsRow(activeSub, ALL_SCOPES)).toBe(false);
    expect(
      canEditAccountPermissionsRow(disabledSub, [
        'developer_access.read',
        'api_integration.update',
      ]),
    ).toBe(false);
    expect(
      canEditAccountPermissionsRow(
        { ...disabledSub, capabilities: { canManageStatus: true } },
        ALL_SCOPES,
      ),
    ).toBe(false);
  });

  it('启停：api_integration.update + canManageStatus 双通过；普通旧账号只有能力位也可兼容', () => {
    expect(canToggleAdminAccountRow(disabledSub, ALL_SCOPES)).toBe(true);
    expect(canToggleAdminAccountRow(disabledSub, ['developer_overview.read'])).toBe(false);
    expect(
      canToggleAdminAccountRow(
        { status: 'active', capabilities: { canManageStatus: true } },
        ['api_integration.update'],
      ),
    ).toBe(true);
    expect(
      canToggleAdminAccountRow(
        { status: 'active', name: '预置主账号', phone: '138****0002' },
        ALL_SCOPES,
      ),
    ).toBe(false);
  });

  it('签发权开关：须同时有 developer_access.update 与 developer_employee_password.update 及能力位', () => {
    expect(canConfigureEmployeePasswordGrantRow(disabledSub, ALL_SCOPES)).toBe(true);
    expect(
      canConfigureEmployeePasswordGrantRow(disabledSub, [
        'developer_access.update',
        'developer_customer_accounts.read',
      ]),
    ).toBe(false);
    expect(
      canConfigureEmployeePasswordGrantRow(disabledSub, [
        'developer_employee_password.update',
        'developer_customer_accounts.read',
      ]),
    ).toBe(false);
    expect(
      canConfigureEmployeePasswordGrantRow(
        { ...disabledSub, capabilities: { canConfigureEmployeePasswordGrant: false } },
        ALL_SCOPES,
      ),
    ).toBe(false);
  });

  it('权限提交按契约顺序去重/过滤，空集允许保留为空', () => {
    expect(
      orderedPermissions([
        'developer_tenants.update',
        'api_integration.create',
        'api_integration.create',
        'unknown.scope',
      ]),
    ).toEqual(['api_integration.create', 'developer_tenants.update']);
    expect(orderedPermissions([])).toEqual([]);
  });

  it('账号快照必须与当前行 accountId/status/version 及本次操作者一致', () => {
    const account = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      status: 'disabled',
      version: 1,
      capabilities: CAPABILITIES,
    };
    const snapshot = {
      accountId: account.id,
      status: 'disabled' as const,
      version: 1,
      permissions: ['developer_tenants.update'],
      canIssueEmployeePassword: false,
    };
    expect(isAccountSnapshotConsistent(snapshot, account, 'op-1', 'op-1')).toBe(true);
    expect(isAccountSnapshotConsistent(snapshot, account, 'op-1', 'op-2')).toBe(false);
    expect(isAccountSnapshotConsistent(snapshot, account, undefined, 'op-1')).toBe(false);
    expect(isAccountSnapshotConsistent(snapshot, { ...account, id: 'other-account' }, 'op-1', 'op-1')).toBe(false);
    expect(isAccountSnapshotConsistent({ ...snapshot, status: 'active' }, account, 'op-1', 'op-1')).toBe(false);
    expect(isAccountSnapshotConsistent({ ...snapshot, version: 3 }, account, 'op-1', 'op-1')).toBe(false);
    expect(isAccountSnapshotConsistent(snapshot, null, 'op-1', 'op-1')).toBe(false);
  });

  it('名册行刷新比较状态、版本与三项能力位', () => {
    const base = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      status: 'disabled',
      version: 1,
      capabilities: CAPABILITIES,
    };
    expect(accountRowChanged(base, { ...base })).toBe(false);
    expect(accountRowChanged(base, { ...base, version: 2 })).toBe(true);
    expect(accountRowChanged(base, { ...base, status: 'active' })).toBe(true);
    expect(
      accountRowChanged(base, {
        ...base,
        capabilities: { ...CAPABILITIES, canConfigureEmployeePasswordGrant: false },
      }),
    ).toBe(true);
    expect(accountRowChanged(base, { ...base, name: '只改姓名不应算能力变化' })).toBe(false);
    expect(accountRowChanged(base, null)).toBe(true);
    expect(accountRowChanged(null, base)).toBe(true);
  });
});

describe('中文状态/字段映射与稳定枚举', () => {
  it('服务降级/摘要/告警/备份/发布状态清楚区分', () => {
    expect(serviceStatusLabel('ok')).toBe('正常');
    expect(serviceStatusLabel('degraded')).toBe('降级');
    expect(serviceStatusLabel('unknown')).toBe('未知');
    expect(deploymentStatusLabel('ok')).toBe('正常');
    expect(deploymentStatusLabel('stale')).toContain('过时');
    expect(deploymentStatusLabel('missing')).toContain('缺失');
    expect(deploymentStatusLabel('invalid')).toContain('无效');
    expect(overviewNoticeLabel('DEPLOYMENT_ALERT_CRITICAL')).toContain('严重');
    expect(overviewNoticeLabel('DEPLOYMENT_LATEST_BACKUP_FAILED')).toContain('备份');
    expect(overviewNoticeLabel('DEPLOYMENT_SUMMARY_STALE')).toContain('过时');
    expect(overviewNoticeLabel('SOMETHING_UNKNOWN' as never)).toBe('未知提示');
    expect(alertCodeLabel('deployment_unhealthy')).toContain('部署');
    expect(alertCodeLabel('backup_failed')).toContain('备份');
    expect(alertLevelLabel('critical')).toBe('严重');
    expect(backupResultLabel('success')).toBe('成功');
    expect(backupResultLabel('failed')).toBe('失败');
  });

  it('审计脱敏投影字段有中文映射；未知值不编造、不回显自由敏感字段', () => {
    expect(auditActionLabel('developer_overview.workbench.read')).toContain('工作台');
    expect(auditActionLabel('developer_audit.event.list')).toContain('审计');
    expect(auditActionLabel('api_integration.admin_auth.mfa_setup')).toBe('绑定运维 MFA');
    expect(auditActionLabel('api_integration.admin_auth.mfa_verify')).toBe('运维 MFA 验证');
    expect(auditActionLabel('api_integration.admin_auth.mfa_recover')).toBe('恢复码验证');
    expect(auditActionLabel('api_integration.admin_auth.mfa_ack')).toBe('确认已保存恢复码');
    expect(auditActionLabel('api_integration.admin_auth.mfa_cancel')).toBe('取消 MFA 验证');
    expect(auditActionLabel('api_integration.admin_auth.mfa_regenerate')).toBe('重新生成恢复码');
    expect(auditActionLabel('api_integration.admin_auth.logout_all')).toBe('退出全部运维设备');
    expect(auditActionLabel('api_integration.admin_auth.security_events')).toBe('查看登录安全提醒');
    expect(auditActionLabel('api_integration.admin_account.mfa_reset')).toBe('人工重置 MFA 与密码');
    expect(auditActionLabel('unknown.action' as never)).toBe('未知动作');
    expect(auditSummaryLabel('overview_read')).toContain('工作台');
    expect(auditSummaryLabel('mfa_reset')).toBe('人工重置 MFA 与密码');
    expect(auditSummaryLabel('free text' as never)).toBe('未知摘要');
    expect(targetTypeLabel('admin_account')).toContain('管理员');
    expect(targetTypeLabel('audit_log')).toContain('审计');
    expect(targetTypeLabel('weird' as never)).toBe('其他');
    expect(operatorKindLabel('admin')).toBe('管理员');
    expect(operatorKindLabel('ops_cli')).toBe('运维 CLI');
    expect(operatorKindLabel('unknown')).toBe('未知操作人');
    expect(permissionLabel('api_integration.create')).toContain('新建');
    expect(permissionLabel('developer_customer_accounts.read')).toContain('查看');
    expect(permissionLabel('developer_tenants.update')).toContain('整户');
  });
});

describe('退出失败分类：仅明确成功/401 才可视为已退出', () => {
  it('401 是明确的会话失效，可确认退出', () => {
    expect(
      describeDeveloperLogoutFailure(
        new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: '会话已失效' }),
      ).confirmed,
    ).toBe(true);
  });

  it('网络错误、5xx、403 与未知错误都不得假装成功，必须提示未确认退出与可重试', () => {
    for (const error of [
      new ApiError({ status: 0, code: 'NETWORK_ERROR', message: '断网' }),
      new ApiError({ status: 503, code: 'INTERNAL_ERROR', message: '服务不可用' }),
      new ApiError({ status: 403, code: 'FORBIDDEN', message: '拒绝退出' }),
      new Error('unknown'),
    ]) {
      const outcome = describeDeveloperLogoutFailure(error);
      expect(outcome.confirmed).toBe(false);
      expect(outcome.message).toContain('未确认退出，请勿离开设备');
    }
  });
});

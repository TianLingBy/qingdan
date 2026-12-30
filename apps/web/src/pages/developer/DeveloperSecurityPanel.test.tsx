import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import type { DeveloperAuthApi } from '../../api/developer-auth';
import {
  DEVELOPER_SECURITY_EVENT_LIMIT,
  DEVELOPER_SECURITY_REGENERATED_DISPLAY_MS,
  DEVELOPER_SECURITY_EVENT_CATEGORY_LABELS,
  DeveloperSecurityPanel,
  describeDeveloperSecurityError,
  formatDeveloperSecurityTime,
  normalizeDeveloperSecurityCode,
  securityEventCategoryLabel,
  validateDeveloperSecurityRegenerateInput,
} from './DeveloperSecurityPanel';

const NO_API = {} as DeveloperAuthApi;

describe('账号安全面板纯规则', () => {
  it('六类安全提醒中文映射，未知类别不原样回显；上海时间 UTC+8 正确换算', () => {
    expect(DEVELOPER_SECURITY_EVENT_LIMIT).toBe(20);
    expect(DEVELOPER_SECURITY_REGENERATED_DISPLAY_MS).toBe(300_000);
    expect(Object.keys(DEVELOPER_SECURITY_EVENT_CATEGORY_LABELS)).toHaveLength(6);
    expect(securityEventCategoryLabel('login_failure_burst')).toContain('登录失败');
    expect(securityEventCategoryLabel('new_device_login')).toContain('新设备');
    expect(securityEventCategoryLabel('recovery_code_used')).toContain('恢复码');
    expect(securityEventCategoryLabel('factor_rebound')).toContain('绑定');
    expect(securityEventCategoryLabel('recovery_codes_regenerated')).toContain('重新生成');
    expect(securityEventCategoryLabel('all_sessions_revoked')).toContain('全部');
    expect(securityEventCategoryLabel('raw_unknown_category')).toBe('其他安全提醒');
    expect(formatDeveloperSecurityTime('2026-12-30T00:00:00.000Z')).toBe('2026-12-30 08:00:00');
    expect(formatDeveloperSecurityTime('2026-12-29T16:30:00.000Z')).toBe('2026-12-30 00:30:00');
    expect(formatDeveloperSecurityTime('not-a-date')).toBe('时间未知');
  });

  it('重生成恢复码校验：运维密码必填，6 位动态码保留前导零，空白归一', () => {
    expect(normalizeDeveloperSecurityCode(' 000 123 ')).toBe('000123');
    expect(validateDeveloperSecurityRegenerateInput({ password: '', code: '' })).toEqual({
      password: '请输入当前运维密码',
      code: '请输入 6 位数字动态码（可含前导零）',
    });
    expect(validateDeveloperSecurityRegenerateInput({ password: 'p', code: '12345' }).code).toContain('6 位');
    expect(validateDeveloperSecurityRegenerateInput({ password: 'p', code: 'abcdef' }).code).toContain('6 位');
    expect(validateDeveloperSecurityRegenerateInput({ password: 'x'.repeat(129), code: '000123' }).password).toContain('128');
    expect(validateDeveloperSecurityRegenerateInput({ password: 'my-pass-9', code: '000123' })).toEqual({});
  });

  it('安全面板错误文案：401/403/429/断网/5xx 可恢复，无自动重试与原始信息泄露', () => {
    const expired = describeDeveloperSecurityError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'raw-secret-marker' }),
      'events',
    );
    expect(expired.title).toContain('登录状态已失效');
    const regenExpired = describeDeveloperSecurityError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'raw-secret-marker' }),
      'regenerate',
    );
    expect(regenExpired.title).toContain('登录状态已失效');
    const forbidden = describeDeveloperSecurityError(
      new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }),
      'regenerate',
    );
    expect(forbidden.title).toContain('权限');
    const limited = describeDeveloperSecurityError(
      new ApiError({
        status: 429,
        code: 'RATE_LIMITED',
        message: 'x',
        details: { retryAfterSeconds: 30 },
      }),
      'regenerate',
    );
    expect(limited.title).toContain('操作太频繁');
    expect(limited.desc).toContain('30 秒');
    expect(limited.desc).toContain('不会自动重试');
    const network = describeDeveloperSecurityError(
      new ApiError({ status: 0, code: 'NETWORK_ERROR', message: 'socket-detail' }),
      'events',
    );
    expect(network.title).toContain('无法连接');
    expect(network.desc).toContain('不会自动重发');
    const server = describeDeveloperSecurityError(
      new ApiError({ status: 500, code: 'INTERNAL_ERROR', message: 'db-detail' }),
      'events',
    );
    expect(server.title).toContain('操作未完成');
    for (const problem of [expired, regenExpired, forbidden, limited, network, server]) {
      const text = `${problem.title}${problem.desc}`;
      expect(text).not.toContain('raw-secret-marker');
      expect(text).not.toContain('socket-detail');
      expect(text).not.toContain('db-detail');
      expect(text).not.toContain('员工登录');
      expect(text).not.toContain('短信');
    }
  });
});

describe('账号安全面板 SSR', () => {
  it('展示中文面板、提醒加载态、旧码整批作废警告、密码+动态码输入与退出全部设备入口', () => {
    const html = renderToStaticMarkup(
      <DeveloperSecurityPanel api={NO_API} identityName="合成运维甲" onClose={() => {}} />,
    );
    expect(html).toContain('账号安全');
    expect(html).toContain('当前账号：合成运维甲');
    expect(html).toContain('登录安全提醒');
    expect(html).toContain('正在加载安全提醒');
    expect(html).toContain('上海时间');
    expect(html).toContain('重新生成恢复码');
    expect(html).toContain('整批作废');
    expect(html).toContain('旧恢复码');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('name="code"');
    expect(html).toContain('placeholder="6 位数字（可含前导零）"');
    expect(html).toContain('退出全部设备');
    expect(html).toContain('关闭');
    expect(html).not.toContain('员工登录');
    expect(html).not.toContain('短信');
  });
});

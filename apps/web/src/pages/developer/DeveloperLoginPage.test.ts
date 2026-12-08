import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { describeDeveloperAuthError, validateDeveloperLoginInput } from './DeveloperLoginPage';

/** 开发者登录页的输入与错误口径（不触网）。 */

describe('开发者登录页规则', () => {
  it('输入校验：11 位手机号 + 6 位验证码', () => {
    expect(validateDeveloperLoginInput({ phone: '18900000001', code: '123456' })).toBeNull();
    expect(validateDeveloperLoginInput({ phone: '', code: '123456' })).toContain('手机号');
    expect(validateDeveloperLoginInput({ phone: '18900000001', code: '12' })).toContain('验证码');
  });

  it('401 与 403 文案分开，429 明示频繁，不引导员工登录', () => {
    expect(describeDeveloperAuthError(new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }))).toMatchObject({
      title: '手机号或验证码无效',
    });
    expect(describeDeveloperAuthError(new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }))).toMatchObject({
      title: '没有开发者后台权限',
    });
    expect(describeDeveloperAuthError(new ApiError({ status: 429, code: 'RATE_LIMITED', message: 'x' }))).toMatchObject({
      title: '操作太频繁',
    });
    for (const status of [401, 403, 429]) {
      const text = describeDeveloperAuthError(new ApiError({ status, code: 'X', message: 'x' })).desc;
      expect(text).not.toContain('员工登录');
    }
  });
});

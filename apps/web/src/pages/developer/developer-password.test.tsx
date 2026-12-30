import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import {
  DeveloperPasswordChangeForm,
  DeveloperPasswordLoginForm,
  describeDeveloperPasswordChangeError,
  describeDeveloperPasswordLoginError,
  validateDeveloperPasswordChangeInput,
  validateDeveloperPasswordLoginInput,
} from './DeveloperLoginPage';

/** 开发者后台独立运维密码登录（合成占位数据，不触网的真实请求）。 */

const SYNTH_PHONE = '10000000002';
const SYNTH_TEMP_PASSWORD = 'Temp-Pass-1234';
const SYNTH_NEW_PASSWORD = 'New-Pass-5678';

describe('开发者运维密码登录页（SSR / 纯函数）', () => {
  it('密码登录表单只有手机号 + 密码，无验证码字段，不提供短信或员工登录', () => {
    const html = renderToStaticMarkup(
      <DeveloperPasswordLoginForm onLogin={async () => 'totp_required'} />,
    );
    expect(html).toContain('手机号');
    expect(html).toContain('密码');
    expect(html).toContain('name="phone"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('dev-cust__section');
    expect(html).toContain('下一步');
    expect(html).not.toContain('name="code"');
    expect(html).not.toContain('发送验证码');
    expect(html).not.toContain('员工登录');
    expect(html).not.toContain('验证码登录');
  });

  it('改密表单要求新密码 + 确认新密码，给出首次登录/重置提示', () => {
    const html = renderToStaticMarkup(
      <DeveloperPasswordChangeForm
        onSubmit={async () => {}}
        onBack={() => {}}
      />,
    );
    expect(html).toContain('首次登录或重置后需先设置新密码');
    expect(html).toContain('name="newPassword"');
    expect(html).toContain('name="confirmPassword"');
    expect(html).toContain('type="password"');
    expect(html).toContain('确认修改');
    expect(html).toContain('取消并返回登录');
    expect(html).toContain('由服务端');
    expect(html).toContain('不能与临时密码相同');
    expect(html).not.toContain('员工登录');
    expect(html).not.toContain('验证码登录');
    expect(html).not.toContain(SYNTH_TEMP_PASSWORD);
  });

  it('密码登录校验：11 位手机号 + 密码非空', () => {
    expect(validateDeveloperPasswordLoginInput({ phone: '', password: '' })).toEqual({
      phone: '手机号必须是 11 位数字、以 1 开头',
      password: '请输入密码',
    });
    expect(validateDeveloperPasswordLoginInput({ phone: '1000000000', password: 'x' }).phone).toBe(
      '手机号必须是 11 位数字、以 1 开头',
    );
    expect(
      validateDeveloperPasswordLoginInput({ phone: SYNTH_PHONE, password: SYNTH_TEMP_PASSWORD }),
    ).toEqual({});
  });

  it('改密校验：8–128 位、两次一致、不能与临时密码相同', () => {
    expect(
      validateDeveloperPasswordChangeInput({
        newPassword: '',
        confirmPassword: '',
      }),
    ).toEqual({
      newPassword: '请输入新密码',
      confirmPassword: '请再次输入新密码',
    });
    expect(
      validateDeveloperPasswordChangeInput({
        newPassword: 'short',
        confirmPassword: 'short',
      }).newPassword,
    ).toContain('8–128');
    expect(
      validateDeveloperPasswordChangeInput({
        newPassword: 'a'.repeat(129),
        confirmPassword: 'a'.repeat(129),
      }).newPassword,
    ).toContain('8–128');
    expect(
      validateDeveloperPasswordChangeInput({
        newPassword: SYNTH_NEW_PASSWORD,
        confirmPassword: 'New-Pass-5679',
      }).confirmPassword,
    ).toBe('两次输入的新密码不一致');
    expect(
      validateDeveloperPasswordChangeInput({
        newPassword: SYNTH_NEW_PASSWORD,
        confirmPassword: SYNTH_NEW_PASSWORD,
      }),
    ).toEqual({});
  });

  it('密码登录错误文案：401 不暴露账号是否存在，403/429/422 各有话术', () => {
    const unauthorized = describeDeveloperPasswordLoginError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
    );
    expect(unauthorized.title).toBe('手机号或密码不正确');
    expect(`${unauthorized.title}${unauthorized.desc}`).not.toContain('不存在');
    expect(`${unauthorized.title}${unauthorized.desc}`).not.toContain('验证码登录');

    const forbidden = describeDeveloperPasswordLoginError(
      new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }),
    );
    expect(`${forbidden.title}${forbidden.desc}`).toContain('未开启');
    expect(`${forbidden.title}${forbidden.desc}`).toContain('无权限');

    const limited = describeDeveloperPasswordLoginError(
      new ApiError({ status: 429, code: 'RATE_LIMITED', message: 'x' }),
    );
    expect(`${limited.title}${limited.desc}`).toContain('稍后再试');

    const phoneError = describeDeveloperPasswordLoginError(
      new ApiError({
        status: 422,
        code: 'VALIDATION_FAILED',
        message: 'x',
        details: { field: 'phone' },
      }),
    );
    expect(phoneError.title).toContain('手机号');
    const passwordError = describeDeveloperPasswordLoginError(
      new ApiError({
        status: 422,
        code: 'VALIDATION_FAILED',
        message: 'x',
        details: { field: 'password' },
      }),
    );
    expect(passwordError.title).toContain('密码');

    for (const problem of [unauthorized, forbidden, limited, phoneError, passwordError]) {
      expect(`${problem.title}${problem.desc}`).not.toContain('员工登录');
      expect(`${problem.title}${problem.desc}`).not.toContain('短信');
      expect(`${problem.title}${problem.desc}`).not.toContain(SYNTH_TEMP_PASSWORD);
    }
  });

  it('改密错误文案：401/403/429/422 规则提示，不出现短信或员工登录', () => {
    const unauthorized = describeDeveloperPasswordChangeError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
    );
    expect(`${unauthorized.title}${unauthorized.desc}`).toContain('改密挑战');

    const forbidden = describeDeveloperPasswordChangeError(
      new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }),
    );
    expect(`${forbidden.title}${forbidden.desc}`).toContain('未开启');
    expect(`${forbidden.title}${forbidden.desc}`).toContain('无权限');

    const limited = describeDeveloperPasswordChangeError(
      new ApiError({ status: 429, code: 'RATE_LIMITED', message: 'x' }),
    );
    expect(`${limited.title}${limited.desc}`).toContain('稍后再试');

    const invalid = describeDeveloperPasswordChangeError(
      new ApiError({
        status: 422,
        code: 'VALIDATION_FAILED',
        message: 'x',
        details: { issues: [{ path: 'newPassword' }] },
      }),
    );
    expect(`${invalid.title}${invalid.desc}`).toContain('8–128');
    expect(`${invalid.title}${invalid.desc}`).toContain('不能与临时密码相同');

    for (const problem of [unauthorized, forbidden, limited, invalid]) {
      expect(`${problem.title}${problem.desc}`).not.toContain('员工登录');
      expect(`${problem.title}${problem.desc}`).not.toContain('短信');
      expect(`${problem.title}${problem.desc}`).not.toContain('验证码登录');
    }
  });
});

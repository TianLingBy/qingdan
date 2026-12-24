import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError } from '../../api/client';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import {
  DeveloperPasswordChangeForm,
  DeveloperPasswordEntry,
  DeveloperPasswordLoginForm,
  describeDeveloperPasswordChangeError,
  describeDeveloperPasswordLoginError,
  validateDeveloperPasswordChangeInput,
  validateDeveloperPasswordLoginInput,
} from './DeveloperLoginPage';

/** 开发者后台独立内测密码登录（合成占位数据，不触网的真实请求）。 */

const SYNTH_PHONE = '10000000002';
const SYNTH_TEMP_PASSWORD = 'Temp-Pass-1234';
const SYNTH_NEW_PASSWORD = 'New-Pass-5678';
const SYNTH_IDENTITY = {
  id: 'dev-synth-1',
  name: '合成开发甲',
  scopes: ['developer_customer_accounts.read'],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('developer-auth 内测密码接口', () => {
  it('login-options / password/login / password/change 路径、方法、body 正确且带 Cookie', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createDeveloperAuthApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          const url = String(input);
          calls.push({ url, init: init ?? {} });
          if (url.endsWith('/developer/auth/login-options')) {
            return jsonResponse({ passwordLoginEnabled: true });
          }
          if (url.endsWith('/developer/auth/password/login')) {
            return jsonResponse({ status: 'password_change_required' });
          }
          if (url.endsWith('/developer/auth/password/change')) {
            return jsonResponse(SYNTH_IDENTITY);
          }
          return jsonResponse({}, 404);
        },
      }),
    );

    await expect(api.loginOptions()).resolves.toEqual({ passwordLoginEnabled: true });
    await expect(
      api.passwordLogin({ phone: SYNTH_PHONE, password: SYNTH_TEMP_PASSWORD }),
    ).resolves.toEqual({ status: 'password_change_required' });
    await expect(
      api.passwordChange({
        phone: SYNTH_PHONE,
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: SYNTH_NEW_PASSWORD,
      }),
    ).resolves.toEqual(SYNTH_IDENTITY);

    expect(calls.map((call) => call.url)).toEqual([
      '/api/v1/developer/auth/login-options',
      '/api/v1/developer/auth/password/login',
      '/api/v1/developer/auth/password/change',
    ]);
    expect(calls[0]?.init.method ?? 'GET').toBe('GET');
    expect(calls[1]?.init.method).toBe('POST');
    expect(calls[2]?.init.method).toBe('POST');
    expect(calls[1]?.init.body).toBe(
      JSON.stringify({ phone: SYNTH_PHONE, password: SYNTH_TEMP_PASSWORD }),
    );
    expect(calls[2]?.init.body).toBe(
      JSON.stringify({
        phone: SYNTH_PHONE,
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: SYNTH_NEW_PASSWORD,
      }),
    );
    for (const call of calls) {
      expect(call.init.credentials).toBe('include');
      expect(new Headers(call.init.headers).get('Authorization')).toBeNull();
    }
  });
});

describe('开发者内测密码登录页（SSR / 纯函数）', () => {
  it('开关关闭隐藏入口，开启才出现切换按钮', () => {
    expect(renderToStaticMarkup(<DeveloperPasswordEntry enabled={false} onSwitch={() => {}} />)).toBe(
      '',
    );
    const html = renderToStaticMarkup(<DeveloperPasswordEntry enabled onSwitch={() => {}} />);
    expect(html).toContain('使用内测密码登录');
    expect(html).toContain('dev-cust__section-h');
  });

  it('密码登录表单只有手机号 + 密码，无验证码字段，并可返回验证码登录', () => {
    const html = renderToStaticMarkup(
      <DeveloperPasswordLoginForm
        onLogin={async () => 'ok'}
        onSwitchToSms={() => {}}
      />,
    );
    expect(html).toContain('手机号');
    expect(html).toContain('密码');
    expect(html).toContain('name="phone"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('dev-cust__section');
    expect(html).toContain('返回验证码登录');
    expect(html).not.toContain('name="code"');
    expect(html).not.toContain('发送验证码');
    expect(html).not.toContain('员工登录');
  });

  it('改密表单要求新密码 + 确认新密码，给出首次登录/重置提示', () => {
    const html = renderToStaticMarkup(
      <DeveloperPasswordChangeForm
        currentPassword={SYNTH_TEMP_PASSWORD}
        onSubmit={async () => {}}
        onBack={() => {}}
      />,
    );
    expect(html).toContain('首次登录或重置后需先设置新密码');
    expect(html).toContain('name="newPassword"');
    expect(html).toContain('name="confirmPassword"');
    expect(html).toContain('type="password"');
    expect(html).toContain('确认修改');
    expect(html).toContain('返回验证码登录');
    expect(html).not.toContain('员工登录');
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
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: '',
        confirmPassword: '',
      }),
    ).toEqual({
      newPassword: '请输入新密码',
      confirmPassword: '请再次输入新密码',
    });
    expect(
      validateDeveloperPasswordChangeInput({
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: 'short',
        confirmPassword: 'short',
      }).newPassword,
    ).toContain('8–128');
    expect(
      validateDeveloperPasswordChangeInput({
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: 'a'.repeat(129),
        confirmPassword: 'a'.repeat(129),
      }).newPassword,
    ).toContain('8–128');
    expect(
      validateDeveloperPasswordChangeInput({
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: SYNTH_NEW_PASSWORD,
        confirmPassword: 'New-Pass-5679',
      }).confirmPassword,
    ).toBe('两次输入的新密码不一致');
    expect(
      validateDeveloperPasswordChangeInput({
        currentPassword: SYNTH_TEMP_PASSWORD,
        newPassword: SYNTH_TEMP_PASSWORD,
        confirmPassword: SYNTH_TEMP_PASSWORD,
      }).newPassword,
    ).toBe('新密码不能与临时密码相同');
    expect(
      validateDeveloperPasswordChangeInput({
        currentPassword: SYNTH_TEMP_PASSWORD,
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
      expect(`${problem.title}${problem.desc}`).not.toContain(SYNTH_TEMP_PASSWORD);
    }
  });

  it('改密错误文案：401/403/429/422 规则提示，不出现员工登录', () => {
    const unauthorized = describeDeveloperPasswordChangeError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
    );
    expect(`${unauthorized.title}${unauthorized.desc}`).toContain('手机号或密码不正确');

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

    for (const problem of [unauthorized, forbidden, limited, invalid]) {
      expect(`${problem.title}${problem.desc}`).not.toContain('员工登录');
      expect(`${problem.title}${problem.desc}`).not.toContain(SYNTH_NEW_PASSWORD);
    }
  });
});

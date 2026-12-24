import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError } from '../../api/client';
import {
  createAuthApi,
  describePasswordChangeError,
  describePasswordLoginError,
  validatePasswordChangeForm,
  validatePasswordLoginForm,
} from './auth-api';
import {
  LoginForm,
  LoginPasswordForm,
  PasswordChangeForm,
  PasswordLoginEntry,
} from './LoginPage';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('员工内测密码登录前端接口', () => {
  it('查询登录方式 / 密码登录 / 改密路径与请求体正确', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createAuthApi(
      new ApiClient({
        baseUrl: '/api/v1',
        fetchImpl: async (input, init) => {
          const url = String(input);
          calls.push({ url, init: init ?? {} });
          if (url.endsWith('/auth/login-options')) {
            return jsonResponse({ passwordLoginEnabled: true });
          }
          if (url.endsWith('/auth/password/login')) {
            return jsonResponse({ status: 'password_change_required' });
          }
          if (url.endsWith('/auth/password/change')) {
            return jsonResponse({ employeeId: 'e1', tenantId: 't1', displayName: '李强' });
          }
          return jsonResponse({}, 404);
        },
      }),
    );

    await expect(api.loginOptions()).resolves.toEqual({ passwordLoginEnabled: true });
    await expect(api.passwordLogin({ phone: '10000000002', password: 'Temp-Pass-1234' })).resolves.toEqual({
      status: 'password_change_required',
    });
    await expect(
      api.passwordChange({
        phone: '10000000002',
        currentPassword: 'Temp-Pass-1234',
        newPassword: 'New-Pass-5678',
      }),
    ).resolves.toMatchObject({ employeeId: 'e1' });

    expect(calls.map((c) => c.url)).toEqual([
      '/api/v1/auth/login-options',
      '/api/v1/auth/password/login',
      '/api/v1/auth/password/change',
    ]);
    expect(calls[0]?.init.method ?? 'GET').toBe('GET');
    expect(calls[1]?.init.method).toBe('POST');
    expect(calls[1]?.init.body).toBe(
      '{"phone":"10000000002","password":"Temp-Pass-1234"}',
    );
    expect(calls[2]?.init.body).toBe(
      '{"phone":"10000000002","currentPassword":"Temp-Pass-1234","newPassword":"New-Pass-5678"}',
    );
    expect(calls.every((c) => c.init.credentials === 'include')).toBe(true);
  });
});

describe('员工内测密码表单校验与文案', () => {
  it('密码登录：手机号 11 位且密码必填', () => {
    expect(validatePasswordLoginForm({ phone: '', password: '' })).toEqual({
      phone: '请输入手机号',
      password: '请输入密码',
    });
    expect(validatePasswordLoginForm({ phone: '1000000000', password: 'x' }).phone).toBe(
      '手机号需为 11 位数字',
    );
    expect(
      validatePasswordLoginForm({ phone: '10000000002', password: 'Temp-Pass-1234' }),
    ).toEqual({});
  });

  it('改密：新密码 8–128 位、两次一致、不能与当前密码相同', () => {
    expect(
      validatePasswordChangeForm({
        currentPassword: 'Temp-Pass-1234',
        newPassword: '',
        confirmPassword: '',
      }),
    ).toMatchObject({
      newPassword: '请输入新密码',
      confirmPassword: '请再次输入新密码',
    });

    expect(
      validatePasswordChangeForm({
        currentPassword: 'Temp-Pass-1234',
        newPassword: 'short',
        confirmPassword: 'short',
      }).newPassword,
    ).toContain('8');

    expect(
      validatePasswordChangeForm({
        currentPassword: 'Temp-Pass-1234',
        newPassword: 'New-Pass-5678',
        confirmPassword: 'New-Pass-5679',
      }).confirmPassword,
    ).toBe('两次输入的新密码不一致');

    expect(
      validatePasswordChangeForm({
        currentPassword: 'Temp-Pass-1234',
        newPassword: 'Temp-Pass-1234',
        confirmPassword: 'Temp-Pass-1234',
      }).newPassword,
    ).toBe('新密码不能与当前密码相同');

    expect(
      validatePasswordChangeForm({
        currentPassword: 'Temp-Pass-1234',
        newPassword: 'New-Pass-5678',
        confirmPassword: 'New-Pass-5678',
      }),
    ).toEqual({});
  });

  it('错误文案：401 不暴露账号是否存在，429/403 有话术', () => {
    const wrong = describePasswordLoginError(
      new ApiError({ code: 'UNAUTHENTICATED', message: '未登录', status: 401, requestId: 'req-p1' }),
    );
    expect(wrong.message).toContain('手机号或密码不正确');
    expect(wrong.message).not.toContain('不存在');

    const limited = describePasswordLoginError(
      new ApiError({ code: 'RATE_LIMITED', message: 'too many', status: 429 }),
    );
    expect(limited.message).toContain('稍后再试');

    const disabled = describePasswordLoginError(
      new ApiError({ code: 'FORBIDDEN', message: '未开启', status: 403 }),
    );
    expect(disabled.message).toContain('未开启');

    const changeWrong = describePasswordChangeError(
      new ApiError({ code: 'UNAUTHENTICATED', message: '未登录', status: 401 }),
    );
    expect(changeWrong.message).toContain('当前密码');
  });
});

describe('员工内测密码登录页（不改既有视觉底座）', () => {
  it('登录方式关闭时不渲染密码入口，开启时才出现切换按钮', () => {
    expect(renderToStaticMarkup(<PasswordLoginEntry enabled={false} onSwitch={() => {}} />)).toBe('');
    const html = renderToStaticMarkup(<PasswordLoginEntry enabled onSwitch={() => {}} />);
    expect(html).toContain('lg-alt');
    expect(html).toContain('使用内测密码登录');
  });

  it('短信登录表单默认不出现密码入口，传入入口时显示在表单内', () => {
    const plain = renderToStaticMarkup(<LoginForm onLogin={async () => {}} />);
    expect(plain).not.toContain('内测密码登录');

    const withEntry = renderToStaticMarkup(
      <LoginForm
        onLogin={async () => {}}
        passwordEntry={<PasswordLoginEntry enabled onSwitch={() => {}} />}
      />,
    );
    expect(withEntry).toContain('使用内测密码登录');
    expect(withEntry).toContain('验证码');
  });

  it('密码登录表单复用 lg-* 样式：手机号 + 密码，无验证码字段', () => {
    const html = renderToStaticMarkup(
      <LoginPasswordForm
        onLogin={async () => 'ok'}
        onSwitchToSms={() => {}}
      />,
    );
    expect(html).toContain('密码登录');
    expect(html).toContain('id="phone"');
    expect(html).toContain('id="login-password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('lg-field');
    expect(html).toContain('lg-submit');
    expect(html).not.toContain('id="code"');
    expect(html).not.toContain('获取验证码');
    expect(html).toContain('返回验证码登录');
  });

  it('改密表单要求新密码与确认，带返回入口', () => {
    const html = renderToStaticMarkup(
      <PasswordChangeForm phone="10000000002" onSubmit={async () => {}} onBack={() => {}} />,
    );
    expect(html).toContain('首次登录或重置后需先设置新密码');
    expect(html).toContain('id="new-password"');
    expect(html).toContain('id="confirm-password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('lg-submit');
    expect(html).toContain('返回密码登录');
  });
});

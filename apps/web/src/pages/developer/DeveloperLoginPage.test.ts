import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import type { DeveloperAuthApi } from '../../api/developer-auth';
import {
  DEVELOPER_CHALLENGE_DEADLINE_MS,
  DeveloperPasswordChangeForm,
  DeveloperPasswordLoginForm,
  describeDeveloperPasswordChangeError,
  describeDeveloperPasswordLoginError,
  validateDeveloperPasswordChangeInput,
  validateDeveloperPasswordLoginInput,
} from './DeveloperLoginPage';
import {
  DEVELOPER_MFA_CODE_LENGTH,
  DEVELOPER_MFA_RECOVERY_CODE_COUNT,
  DeveloperMfaPanel,
  describeDeveloperMfaError,
  normalizeDeveloperTotpCode,
  validateDeveloperRecoveryCode,
  validateDeveloperTotpCode,
} from './DeveloperMfaPanel';

/** 开发者运维登录页规则与 SSR（不触网）。 */

const SYNTH_PHONE = '10000000002';
const SYNTH_TEMP_PASSWORD = 'Temp-Pass-1234';
const SYNTH_NEW_PASSWORD = 'New-Pass-5678';
const NO_API = {} as DeveloperAuthApi;

function assertNoForbiddenFallback(text: string, markers: readonly string[] = []) {
  expect(text).not.toContain('员工登录');
  expect(text).not.toContain('短信');
  expect(text).not.toContain('验证码登录');
  for (const marker of markers) expect(text).not.toContain(marker);
}

describe('开发者运维登录页规则：仅运维密码 + 双重验证', () => {
  it('密码登录校验：11 位手机号 + 非空密码', () => {
    expect(DEVELOPER_CHALLENGE_DEADLINE_MS).toBe(300_000);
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

  it('密码与 MFA 错误文案不引导短信/员工登录、不回显输入或原始响应', () => {
    const unauthorized = describeDeveloperPasswordLoginError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'raw-secret-should-not-leak' }),
    );
    expect(unauthorized.title).toBe('手机号或密码不正确');
    assertNoForbiddenFallback(`${unauthorized.title}${unauthorized.desc}`, ['raw-secret-should-not-leak']);
    expect(`${unauthorized.title}${unauthorized.desc}`).not.toContain('不存在');

    const forbidden = describeDeveloperPasswordLoginError(
      new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }),
    );
    expect(`${forbidden.title}${forbidden.desc}`).toContain('未开启');
    expect(`${forbidden.title}${forbidden.desc}`).toContain('无权限');
    assertNoForbiddenFallback(`${forbidden.title}${forbidden.desc}`);

    const limited = describeDeveloperPasswordLoginError(
      new ApiError({ status: 429, code: 'RATE_LIMITED', message: 'x' }),
    );
    expect(`${limited.title}${limited.desc}`).toContain('稍后再试');
    assertNoForbiddenFallback(`${limited.title}${limited.desc}`);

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

    const changeUnauthorized = describeDeveloperPasswordChangeError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
    );
    expect(`${changeUnauthorized.title}${changeUnauthorized.desc}`).toContain('改密挑战');
    assertNoForbiddenFallback(`${changeUnauthorized.title}${changeUnauthorized.desc}`);

    const changeForbidden = describeDeveloperPasswordChangeError(
      new ApiError({ status: 403, code: 'FORBIDDEN', message: 'x' }),
    );
    expect(`${changeForbidden.title}${changeForbidden.desc}`).toContain('未开启');
    expect(`${changeForbidden.title}${changeForbidden.desc}`).toContain('无权限');

    const changeLimited = describeDeveloperPasswordChangeError(
      new ApiError({ status: 429, code: 'RATE_LIMITED', message: 'x' }),
    );
    expect(`${changeLimited.title}${changeLimited.desc}`).toContain('稍后再试');
    const changeInvalid = describeDeveloperPasswordChangeError(
      new ApiError({
        status: 422,
        code: 'VALIDATION_FAILED',
        message: 'x',
        details: { issues: [{ path: 'newPassword' }] },
      }),
    );
    expect(`${changeInvalid.title}${changeInvalid.desc}`).toContain('8–128');
    expect(`${changeInvalid.title}${changeInvalid.desc}`).toContain('不能与临时密码相同');
    for (const problem of [
      unauthorized,
      forbidden,
      limited,
      phoneError,
      passwordError,
      changeUnauthorized,
      changeForbidden,
      changeLimited,
      changeInvalid,
    ]) {
      assertNoForbiddenFallback(`${problem.title}${problem.desc}`, [SYNTH_TEMP_PASSWORD]);
    }
  });

  it('MFA 动态码 6 位含前导零、恢复码 8–64 位、错误映射区分 401/429/断网且不自动重试', () => {
    expect(DEVELOPER_MFA_CODE_LENGTH).toBe(6);
    expect(DEVELOPER_MFA_RECOVERY_CODE_COUNT).toBe(10);
    expect(normalizeDeveloperTotpCode(' 000 123 ')).toBe('000123');
    expect(validateDeveloperTotpCode('000123')).toBeNull();
    expect(validateDeveloperTotpCode(' 000123 ')).toBeNull();
    expect(validateDeveloperTotpCode('12345')).toContain('6 位');
    expect(validateDeveloperTotpCode('1234567')).toContain('6 位');
    expect(validateDeveloperTotpCode('abcdef')).toContain('6 位');
    expect(validateDeveloperRecoveryCode('ABCD-EFGH-0000')).toBeNull();
    expect(validateDeveloperRecoveryCode('short')).toContain('恢复码');
    expect(validateDeveloperRecoveryCode('bad_code!')).toContain('恢复码');

    const verify401 = describeDeveloperMfaError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'raw-response-marker' }),
      'verify',
    );
    expect(verify401.title).toContain('动态码');
    expect(verify401.desc).toContain('挑战');
    assertNoForbiddenFallback(`${verify401.title}${verify401.desc}`, ['raw-response-marker']);
    const recover401 = describeDeveloperMfaError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
      'recover',
    );
    expect(recover401.title).toContain('恢复码');
    const setup401 = describeDeveloperMfaError(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'x' }),
      'setup',
    );
    expect(setup401.title).toContain('挑战');

    const limited = describeDeveloperMfaError(
      new ApiError({
        status: 429,
        code: 'RATE_LIMITED',
        message: 'x',
        details: { retryAfterSeconds: 30 },
      }),
      'verify',
    );
    expect(limited.title).toContain('尝试次数过多');
    expect(limited.desc).toContain('30 秒');
    expect(limited.desc).toContain('不会自动重试');
    const limitedNoDetails = describeDeveloperMfaError(
      new ApiError({ status: 429, code: 'RATE_LIMITED', message: 'x' }),
      'verify',
    );
    expect(limitedNoDetails.desc).toContain('稍后再试');
    const network = describeDeveloperMfaError(
      new ApiError({ status: 0, code: 'NETWORK_ERROR', message: 'socket details' }),
      'verify',
    );
    expect(network.title).toContain('无法连接');
    expect(network.desc).toContain('不会自动重发');
    assertNoForbiddenFallback(`${network.title}${network.desc}`, ['socket details']);
    const conflict = describeDeveloperMfaError(
      new ApiError({ status: 409, code: 'STATE_CONFLICT', message: 'x' }),
      'verify',
    );
    expect(conflict.title).toContain('状态');
    const invalidAck = describeDeveloperMfaError(
      new ApiError({ status: 422, code: 'VALIDATION_FAILED', message: 'x' }),
      'ack',
    );
    expect(invalidAck.title).toContain('确认');
    for (const problem of [verify401, recover401, setup401, limited, network, conflict, invalidAck]) {
      assertNoForbiddenFallback(`${problem.title}${problem.desc}`);
    }
  });
});

describe('开发者登录页 SSR：仅密码表单与 MFA 下一步，无短信/员工入口', () => {
  it('密码登录表单只有手机号 + 密码，不出现验证码/短信/员工登录', () => {
    const html = renderToStaticMarkup(
      createElement(DeveloperPasswordLoginForm, {
        onLogin: async () => 'totp_required' as const,
      }),
    );
    expect(html).toContain('开发者登录');
    expect(html).toContain('name="phone"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('下一步');
    expect(html).not.toContain('name="code"');
    expect(html).not.toContain('发送验证码');
    assertNoForbiddenFallback(html, ['验证码']);
  });

  it('改密表单要求新密码 + 确认新密码，并只提供取消返回登录', () => {
    const html = renderToStaticMarkup(
      createElement(DeveloperPasswordChangeForm, {
        onSubmit: async () => {},
        onBack: () => {},
      }),
    );
    expect(html).toContain('首次登录或重置后需先设置新密码');
    expect(html).toContain('name="newPassword"');
    expect(html).toContain('name="confirmPassword"');
    expect(html).toContain('type="password"');
    expect(html).toContain('确认修改');
    expect(html).toContain('取消并返回登录');
    expect(html).toContain('由服务端');
    expect(html).toContain('不能与临时密码相同');
    assertNoForbiddenFallback(html, [SYNTH_TEMP_PASSWORD]);
  });

  it('已绑定 MFA 面板只提供 6 位动态码与恢复码重新绑定，不出现短信/员工登录', () => {
    const html = renderToStaticMarkup(
      createElement(DeveloperMfaPanel, {
        api: NO_API,
        initialNext: 'totp_required',
        onVerified: () => {},
        onCancel: () => {},
      }),
    );
    expect(html).toContain('验证身份验证器');
    expect(html).toContain('name="code"');
    expect(html).toContain('placeholder="6 位数字（可含前导零）"');
    expect(html).toContain('验证并进入后台');
    expect(html).toContain('改用恢复码');
    expect(html).toContain('取消并返回登录');
    assertNoForbiddenFallback(html);
  });

  it('新绑定 MFA 面板先显示加载态（不在 SSR 泄露绑定材料），仍可取消返回', () => {
    const html = renderToStaticMarkup(
      createElement(DeveloperMfaPanel, {
        api: NO_API,
        initialNext: 'enrollment_required',
        onVerified: () => {},
        onCancel: () => {},
      }),
    );
    expect(html).toContain('绑定身份验证器');
    expect(html).toContain('正在获取绑定信息');
    expect(html).toContain('取消并返回登录');
    expect(html).not.toContain('otpauth://');
    expect(html).not.toContain('mfa-setup-secret');
    assertNoForbiddenFallback(html);
  });
});

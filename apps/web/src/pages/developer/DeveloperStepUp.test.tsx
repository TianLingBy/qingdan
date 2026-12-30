import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import {
  DEVELOPER_STEP_UP_CODE_INVALID_MESSAGE,
  DEVELOPER_STEP_UP_RATE_LIMITED_MESSAGE,
  DEVELOPER_STEP_UP_WAIT_NEXT_CODE_MESSAGE,
  DeveloperStepUp,
  describeDeveloperStepUpError,
  isStepUpCodeValid,
  normalizeStepUpCode,
  readStepUpRetryAfterSeconds,
} from './DeveloperStepUp';

/**
 * #659 6A：通用 6 位动态码确认组件（合成数据；不触网、不持久化）。
 * 重点：前导零保留、只收 6 位数字、目标摘要与错误提示、429 等待语义。
 */

describe('DeveloperStepUp 通用动态码确认（表现层与纯函数）', () => {
  it('动态码规整保留前导零、只取数字且最多 6 位', () => {
    expect(normalizeStepUpCode('000123')).toBe('000123');
    expect(normalizeStepUpCode(' 00a1-23 4567')).toBe('001234');
    expect(normalizeStepUpCode('123456789')).toBe('123456');
    expect(normalizeStepUpCode('')).toBe('');
    expect(normalizeStepUpCode('abc')).toBe('');
  });

  it('只接受恰好 6 位数字（前导零有效）', () => {
    expect(isStepUpCodeValid('000123')).toBe(true);
    expect(isStepUpCodeValid('123456')).toBe(true);
    expect(isStepUpCodeValid('12345')).toBe(false);
    expect(isStepUpCodeValid('1234567')).toBe(false);
    expect(isStepUpCodeValid('12345a')).toBe(false);
    expect(isStepUpCodeValid('')).toBe(false);
  });

  it('组件渲染目标摘要、可访问标签、6 位输入与不泄露/不自动重试说明', () => {
    const html = renderToStaticMarkup(
      <DeveloperStepUp
        target={{
          action: '停用管理员账号',
          target: '账号：合成子账号（138****0001）',
          detail: '提交版本：v7（强 If-Match）',
        }}
        code="000123"
        onChange={() => {}}
        error="动态码不正确或该时间步已使用，请等待下一码后再试。"
        pending={false}
      />,
    );
    expect(html).toContain('停用管理员账号');
    expect(html).toContain('账号：合成子账号（138****0001）');
    expect(html).toContain('提交版本：v7（强 If-Match）');
    expect(html).toContain('身份验证器 6 位动态码');
    expect(html).toContain('name="step-up-code"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('maxLength="6"');
    expect(html).toContain('value="000123"');
    expect(html).toContain('不写入请求体');
    expect(html).toContain('不会自动重试');
    expect(html).toContain('请等待下一码');
    expect(html).toContain(DEVELOPER_STEP_UP_WAIT_NEXT_CODE_MESSAGE);
    expect(html).toContain('role="alert"');
  });

  it('提交中/禁用时禁用输入且不渲染错误条；空错误不产生 alert', () => {
    const html = renderToStaticMarkup(
      <DeveloperStepUp
        target={{ action: '新建管理员账号', target: '姓名：合成账号｜手机号：138****0001' }}
        code=""
        onChange={() => {}}
        error={null}
        pending
      />,
    );
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('提交版本');
  });

  it('错误文案：401 提示等待下一码，422 保留服务端/本地格式提示，429 保留重试等待语义', () => {
    expect(
      describeDeveloperStepUpError(new ApiError({ code: 'UNAUTHENTICATED', message: '动态码无效', status: 401 })),
    ).toBe(DEVELOPER_STEP_UP_WAIT_NEXT_CODE_MESSAGE);
    expect(
      describeDeveloperStepUpError(new ApiError({ code: 'VALIDATION_FAILED', message: '动态码格式错误', status: 422 })),
    ).toBe('动态码格式错误');
    expect(
      describeDeveloperStepUpError(new ApiError({ code: 'VALIDATION_FAILED', message: '', status: 422 })),
    ).toBe(DEVELOPER_STEP_UP_CODE_INVALID_MESSAGE);
    expect(
      describeDeveloperStepUpError(
        new ApiError({
          code: 'RATE_LIMITED',
          message: '尝试次数过多',
          status: 429,
          details: { retryAfterSeconds: 37 },
        }),
      ),
    ).toBe('动态码尝试次数过多，请等待 37 秒后再试；本页不会自动重试。');
    expect(
      describeDeveloperStepUpError(new ApiError({ code: 'RATE_LIMITED', message: '尝试次数过多', status: 429 })),
    ).toBe(DEVELOPER_STEP_UP_RATE_LIMITED_MESSAGE);
    expect(readStepUpRetryAfterSeconds({ retryAfterSeconds: 12.2 })).toBe(13);
    expect(readStepUpRetryAfterSeconds({ retryAfterSeconds: 0 })).toBeNull();
    expect(readStepUpRetryAfterSeconds({ retryAfterSeconds: '30' })).toBeNull();
    expect(readStepUpRetryAfterSeconds(null)).toBeNull();
    expect(describeDeveloperStepUpError(new Error('网络连接中断')).includes('网络连接中断')).toBe(true);
  });
});

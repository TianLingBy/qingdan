import { AppError } from '@qingdan/contracts';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../../platform/config.js';
import { confirmMockPayment } from '../usecases/mock-confirm.js';
import {
  assertPaymentModeOnStartup,
  paymentMode,
  type PaymentMode,
} from './payment-mode.js';
import { paymentProvider } from './provider.js';

/**
 * #561 的验收回归：生产环境不允许用默认值跑成 mock。
 *
 * 这几条断言是对「什么都不配也能收钱」这个缺陷的上锁：
 * 只要有人把生产门槛改回默认 mock、或把 mock 确认端点在生产放行，这里就会红。
 */

const baseEnv = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;

describe('paymentMode：模式解析', () => {
  it('开发环境未设置时默认 mock（本地零配置跑通整条链路）', () => {
    expect(paymentMode({} as NodeJS.ProcessEnv)).toBe<PaymentMode>('mock');
    expect(paymentMode({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBe<PaymentMode>('mock');
    expect(paymentMode({ NODE_ENV: 'test' } as NodeJS.ProcessEnv)).toBe<PaymentMode>('mock');
  });

  it('生产环境未设置时启动即失败，错误信息点名变量与两种合法取值', () => {
    expect(() => paymentMode(baseEnv)).toThrow(ConfigError);
    expect(() => paymentMode(baseEnv)).toThrow(/QINGDAN_PAYMENT_MODE=live 或 off/);
  });

  it('生产环境显式写 mock 被拒绝，并说明匿名确认端点的问题', () => {
    const env = { ...baseEnv, QINGDAN_PAYMENT_MODE: 'mock' } as NodeJS.ProcessEnv;
    expect(() => paymentMode(env)).toThrow(ConfigError);
    expect(() => paymentMode(env)).toThrow(/mock 不允许在生产环境/);
  });

  it('生产环境 live / off 都通过', () => {
    expect(paymentMode({ ...baseEnv, QINGDAN_PAYMENT_MODE: 'live' } as NodeJS.ProcessEnv)).toBe<
      PaymentMode
    >('live');
    expect(paymentMode({ ...baseEnv, QINGDAN_PAYMENT_MODE: 'off' } as NodeJS.ProcessEnv)).toBe<
      PaymentMode
    >('off');
  });

  it('大小写与首尾空白按 trim + 小写处理', () => {
    expect(paymentMode({ QINGDAN_PAYMENT_MODE: '  LIVE  ' } as NodeJS.ProcessEnv)).toBe<PaymentMode>(
      'live',
    );
    expect(paymentMode({ QINGDAN_PAYMENT_MODE: 'Off' } as NodeJS.ProcessEnv)).toBe<PaymentMode>('off');
  });

  it('拼错的值不回退默认值，抛 VALIDATION_FAILED 并点名变量', () => {
    const env = { QINGDAN_PAYMENT_MODE: 'production' } as NodeJS.ProcessEnv;
    let caught: unknown;
    try {
      paymentMode(env);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('VALIDATION_FAILED');
    expect((caught as AppError).message).toContain('QINGDAN_PAYMENT_MODE');
  });
});

describe('assertPaymentModeOnStartup：把失败提前到 listen 之前', () => {
  it('生产 + off 正常返回', () => {
    expect(
      assertPaymentModeOnStartup({ ...baseEnv, QINGDAN_PAYMENT_MODE: 'off' } as NodeJS.ProcessEnv),
    ).toBe<PaymentMode>('off');
  });

  it('生产 + 未设置直接抛（等价于进程退出码 1）', () => {
    expect(() => assertPaymentModeOnStartup(baseEnv)).toThrow(ConfigError);
  });
});

describe('paymentProvider：off 模式的报错要能和 live 的缺口区分开', () => {
  it('off → STATE_CONFLICT，文案指向线下登记收款', async () => {
    const provider = paymentProvider('off');
    await expect(
      provider.createRequest({
        paymentRequestId: 'PR-1',
        providerOrderNo: 'PO-1',
        amount: '10.00',
        channel: 'wechat',
        subject: '测试',
      }),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  });

  it('mock → 扫码地址指向本地假支付页', async () => {
    const provider = paymentProvider('mock');
    const result = await provider.createRequest({
      paymentRequestId: 'PR-2',
      providerOrderNo: 'PO-2',
      amount: '10.00',
      channel: 'wechat',
      subject: '测试',
    });
    expect(result.payUrl).toBe('/mock-pay/PO-2');
  });
});

describe('mock 确认端点在非 mock 模式下按不存在处理', () => {
  it('生产 + off：连数据库都不碰，直接 NOT_FOUND', async () => {
    const previous = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.QINGDAN_PAYMENT_MODE = 'off';
    try {
      await expect(
        confirmMockPayment({
          request: { params: { providerOrderNo: 'PO-3' } },
          reply: {},
        } as never),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { operationId: 'payment.mock.confirm' } });
    } finally {
      process.env = previous;
    }
  });
});

import { AppError } from '@qingdan/contracts';
import { ConfigError } from '../../../platform/config.js';

/**
 * 支付运行模式（#101 / #561）。
 *
 * - `mock`：二维码指向本地假支付页，用 `POST /api/v1/payments/mock/{providerOrderNo}/confirm`
 *   模拟第三方「已付款」，本地与测试机零配置即可跑通「发起 → 付款 → 入账 → 对账」整条链路；
 * - `live`：走真实商户下单（当前版本对接真实商户的部分未实现，见 `provider.ts`）；
 * - `off`：明确关闭在线支付。发起支付给出可读的错误，mock 确认端点按不存在处理。
 *
 * **为什么 production 必须显式选**：mock 模式看起来能收钱、实际一分钱没进账，
 * 而 mock 确认端点还是匿名可调用的（`publicAccess: true`，它冒充第三方平台）。
 * 上线时漏配 `QINGDAN_PAYMENT_MODE` 就等于把「谁都能匿名确认一笔收款」暴露到公网。
 * 所以生产环境只接受 `live` 或 `off`，未设置一律启动失败（#561 的验收要求）。
 */

export type PaymentMode = 'mock' | 'live' | 'off';

const MODE_ENV = 'QINGDAN_PAYMENT_MODE';
const MODES: ReadonlySet<string> = new Set(['mock', 'live', 'off']);

/**
 * 读当前模式。默认值只在非生产环境生效：
 * 生产未设置时直接抛配置错误，绝不静默回到 mock。
 */
export function paymentMode(env: NodeJS.ProcessEnv = process.env): PaymentMode {
  const nodeEnv = (env.NODE_ENV ?? 'development').trim();
  const isProduction = nodeEnv === 'production';
  const raw = env[MODE_ENV];

  if (raw === undefined || raw.trim() === '') {
    if (isProduction) {
      throw new ConfigError(
        `生产环境必须显式设置 ${MODE_ENV}=live 或 off（当前未设置）：` +
          '默认值 mock 的支付确认端点匿名可调用，等于让任何人对着一笔"收款"点确认。' +
          '首发不收款请设 off；已具备商户资质请设 live。',
      );
    }
    return 'mock';
  }

  const value = raw.trim().toLowerCase();
  if (!MODES.has(value)) {
    // 拼错（`Live` / `production` / `real`）时不回退默认值：静默按 mock 跑
    // 会让人以为在收钱，实际只是本地假支付页。
    throw new AppError('VALIDATION_FAILED', `环境变量 ${MODE_ENV} 只能是 mock、live 或 off`, {
      env: MODE_ENV,
    });
  }

  if (isProduction && value === 'mock') {
    throw new ConfigError(
      `${MODE_ENV}=mock 不允许在生产环境使用：mock 确认端点匿名可写收款，` +
        '钱不会真的到账。上线前请改成 live（已具备商户资质）或 off（首发不收款）。',
    );
  }

  return value as PaymentMode;
}

/**
 * 启动时的模式自检（`apps/api/src/main.ts` 在 listen 之前调用）。
 *
 * 存在的意义不是"多校验一次"，而是把失败提前到进程启动：
 * `paymentMode()` 在请求路径上已经会抛，但那时服务已经对外可连，
 * 运维看到的是「登录正常、点支付报错」，而不是「服务没起来」。
 */
export function assertPaymentModeOnStartup(env: NodeJS.ProcessEnv = process.env): PaymentMode {
  return paymentMode(env);
}

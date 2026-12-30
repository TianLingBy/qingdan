import type {
  DeveloperMfaAckOutput,
  DeveloperMfaCancelOutput,
  DeveloperMfaLogoutAllOutput,
  DeveloperMfaNext,
  DeveloperMfaRecoverOutput,
  DeveloperMfaRegenerateInput,
  DeveloperMfaRegenerateOutput,
  DeveloperMfaSecurityEventsOutput,
  DeveloperMfaSetupOutput,
  DeveloperMfaVerifyOutput,
} from '@qingdan/contracts';
import type { DeveloperIdentity } from './developer-customers';
import { ApiClient, apiClient } from './client';
import { developerInteractionHeaders } from './developer-interaction';

/**
 * 开发者后台独立运维认证客户端（#659 公网双重验证）：
 * - 契约真源：packages/contracts/src/{admin-accounts,developer-mfa}.ts 与 apps/api 的 mfa-auth.ts；
 * - 只走独立运维 Cookie（credentials: include），不发送员工会话、bearer 或旧短信登录；
 * - password/login 只返回下一步（Next），首改只发 { newPassword }；
 * - 8 个 MFA 端点严格只传契约字段：setup/verify/recover/ack/cancel/regenerate/logout-all/security-events；
 * - 不缓存/持久化响应中的绑定密钥、动态码与恢复码，原样上抛 ApiError 供页面做受控错误提示。
 */
export interface DeveloperLoginOptions {
  readonly passwordLoginEnabled: boolean;
}

export interface DeveloperPasswordLoginInput {
  readonly phone: string;
  readonly password: string;
}

export interface DeveloperPasswordChangeInput {
  readonly newPassword: string;
}

export type DeveloperPasswordLoginResult = DeveloperMfaNext;

export interface DeveloperMfaVerifyInput {
  readonly code: string;
}

export interface DeveloperMfaRecoverInput {
  readonly recoveryCode: string;
}

export interface DeveloperMfaAckInput {
  readonly confirmed: true;
}

export function createDeveloperAuthApi(client: ApiClient = apiClient) {
  return {
    logout() {
      return client.post<{ ok: true }>('/developer/auth/logout', {});
    },
    me() {
      return client.get<DeveloperIdentity>('/developer/auth/me');
    },
    /** 运维密码登录开关（默认关闭）：关闭时页面不得展示密码表单或降级到短信/员工登录。 */
    loginOptions() {
      return client.get<DeveloperLoginOptions>('/developer/auth/login-options');
    },
    /** 密码第一步：只返回下一步，不签发会话。 */
    passwordLogin(input: DeveloperPasswordLoginInput) {
      return client.post<DeveloperMfaNext>('/developer/auth/password/login', {
        phone: input.phone,
        password: input.password,
      });
    },
    /** 首改/重置后强改：只发 newPassword，挑战令牌只走独立 HttpOnly Cookie。 */
    passwordChange(input: DeveloperPasswordChangeInput) {
      return client.post<DeveloperMfaNext>('/developer/auth/password/change', {
        newPassword: input.newPassword,
      });
    },
    /** 仅当前 enrollment 挑战返回绑定材料（二维码 URI 与手动录入密钥）。 */
    mfaSetup() {
      return client.post<DeveloperMfaSetupOutput>('/developer/auth/mfa/setup', {});
    },
    /** 已绑定登录返回身份；新绑定返回一次 10 个恢复码与 ack 下一步。 */
    mfaVerify(input: DeveloperMfaVerifyInput) {
      return client.post<DeveloperMfaVerifyOutput>('/developer/auth/mfa/verify', {
        code: input.code,
      });
    },
    /** 消费一个未用恢复码并进入强制重新绑定。 */
    mfaRecover(input: DeveloperMfaRecoverInput) {
      return client.post<DeveloperMfaRecoverOutput>('/developer/auth/mfa/recover', {
        recoveryCode: input.recoveryCode,
      });
    },
    /** 明确确认已离线保存恢复码后才允许签发会话。 */
    mfaAck(input: DeveloperMfaAckInput) {
      return client.post<DeveloperMfaAckOutput>('/developer/auth/mfa/ack', {
        confirmed: input.confirmed,
      });
    },
    /** 取消当前挑战并清理服务端挑战 Cookie（幂等）。 */
    mfaCancel() {
      return client.post<DeveloperMfaCancelOutput>('/developer/auth/mfa/cancel', {});
    },
    /** 有效会话内凭密码与新动态码重新生成 10 个恢复码。 */
    mfaRegenerate(input: DeveloperMfaRegenerateInput) {
      return client.post<DeveloperMfaRegenerateOutput>(
        '/developer/auth/mfa/regenerate',
        {
          password: input.password,
          code: input.code,
        },
        { headers: developerInteractionHeaders('manual') },
      );
    },
    /** 有效会话内退出本人全部运维设备。 */
    logoutAll() {
      return client.post<DeveloperMfaLogoutAllOutput>('/developer/auth/logout-all', {});
    },
    /** 有效会话内读取当前账号的脱敏安全提醒。 */
    securityEvents() {
      return client.get<DeveloperMfaSecurityEventsOutput>('/developer/auth/security-events');
    },
  };
}

export type DeveloperAuthApi = ReturnType<typeof createDeveloperAuthApi>;

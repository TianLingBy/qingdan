import type { DeveloperIdentity } from './developer-customers';
import { ApiClient, apiClient } from './client';

/**
 * 开发者后台独立登录（#600 收尾）：
 * - POST /api/v1/developer/auth/code   { phone }
 * - POST /api/v1/developer/auth/login  { phone, code } → 独立 HttpOnly Cookie
 * - POST /api/v1/developer/auth/logout
 * - GET  /api/v1/developer/auth/me
 * - GET  /api/v1/developer/auth/login-options（公开只读）
 * - POST /api/v1/developer/auth/password/login  { phone, password }
 * - POST /api/v1/developer/auth/password/change { phone, currentPassword, newPassword }
 *
 * 严格只传契约字段，不发送员工会话 / bearer，也不做可控外站 returnTo。
 */
export interface DeveloperLoginInput {
  readonly phone: string;
  readonly code: string;
}

export interface DeveloperLoginOptions {
  readonly passwordLoginEnabled: boolean;
}

export interface DeveloperPasswordLoginInput {
  readonly phone: string;
  readonly password: string;
}

export type DeveloperPasswordLoginResult =
  | ({ readonly status: 'ok' } & DeveloperIdentity)
  | { readonly status: 'password_change_required' };

export interface DeveloperPasswordChangeInput {
  readonly phone: string;
  readonly currentPassword: string;
  readonly newPassword: string;
}

export function createDeveloperAuthApi(client: ApiClient = apiClient) {
  return {
    sendCode(phone: string) {
      return client.post<{ sent: true }>('/developer/auth/code', { phone });
    },
    login(input: DeveloperLoginInput) {
      return client.post<DeveloperIdentity>('/developer/auth/login', {
        phone: input.phone,
        code: input.code,
      });
    },
    logout() {
      return client.post<{ ok: true }>('/developer/auth/logout', {});
    },
    me() {
      return client.get<DeveloperIdentity>('/developer/auth/me');
    },
    /** 内测密码登录开关（默认关闭）：关闭时前端必须隐藏入口。 */
    loginOptions() {
      return client.get<DeveloperLoginOptions>('/developer/auth/login-options');
    },
    passwordLogin(input: DeveloperPasswordLoginInput) {
      return client.post<DeveloperPasswordLoginResult>('/developer/auth/password/login', {
        phone: input.phone,
        password: input.password,
      });
    },
    /** 首次登录 / 重置后的强制改密；成功后服务端下发独立会话 Cookie。 */
    passwordChange(input: DeveloperPasswordChangeInput) {
      return client.post<DeveloperIdentity>('/developer/auth/password/change', {
        phone: input.phone,
        currentPassword: input.currentPassword,
        newPassword: input.newPassword,
      });
    },
  };
}

export type DeveloperAuthApi = ReturnType<typeof createDeveloperAuthApi>;

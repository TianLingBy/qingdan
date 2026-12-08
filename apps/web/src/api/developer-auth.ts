import type { DeveloperIdentity } from './developer-customers';
import { ApiClient, apiClient } from './client';

/**
 * 开发者后台独立登录（#600 收尾）：
 * - POST /api/v1/developer/auth/code   { phone }
 * - POST /api/v1/developer/auth/login  { phone, code } → 独立 HttpOnly Cookie
 * - POST /api/v1/developer/auth/logout
 * - GET  /api/v1/developer/auth/me
 *
 * 严格只传契约字段，不发送员工会话 / bearer，也不做可控外站 returnTo。
 */
export interface DeveloperLoginInput {
  readonly phone: string;
  readonly code: string;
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
  };
}

export type DeveloperAuthApi = ReturnType<typeof createDeveloperAuthApi>;

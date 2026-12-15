import { ApiClient, apiClient } from './client';

/**
 * 管理员账号（开发者控制台）API。
 *
 * 走真实契约端点（`packages/contracts/src/admin-accounts.ts`）：
 * - `GET   /api/v1/admin-accounts`        列表（游标分页；手机号由服务端脱敏）
 * - `POST  /api/v1/admin-accounts`        新建（新账号默认只读）
 * - `PATCH /api/v1/admin-accounts/{id}`   启停（强 ETag：`If-Match: "<version>"`）
 *
 * 这三条使用**独立开发者会话**鉴权（`admin_session`），与员工会话互斥；
 * 调用方必须先通过 `/developer/auth/me` 确认开发者身份。
 */

export type AdminAccountStatus = 'active' | 'disabled';

export interface AdminAccount {
  readonly id: string;
  readonly name: string;
  /** 服务端返回的脱敏手机号（`138****0001`），不是明文。 */
  readonly phone: string;
  readonly status: AdminAccountStatus;
  readonly createdAt: string;
  readonly version: number;
}

export interface AdminAccountCreateInput {
  readonly name: string;
  readonly phone: string;
}

export interface AdminAccountPage {
  readonly items: readonly AdminAccount[];
  readonly nextCursor: string | null;
}

export interface AdminAccountListQuery {
  readonly cursor?: string | null;
  readonly limit?: number;
}

export interface AdminAccountsApi {
  list(query?: AdminAccountListQuery): Promise<AdminAccountPage>;
  create(input: AdminAccountCreateInput): Promise<AdminAccount>;
  /** 启用 / 停用；`version` 拼进 If-Match，对不上时后端回 409。 */
  setStatus(id: string, status: AdminAccountStatus, version: number): Promise<AdminAccount>;
}

export const adminAccountKeys = {
  list: ['developer', 'admin-accounts'] as const,
  /** 开发者的独立身份查询键：与员工 `authKeys.me` 分开，避免串用两套会话。 */
  me: ['developer', 'auth', 'me'] as const,
};

export function createAdminAccountsApi(client: ApiClient = apiClient): AdminAccountsApi {
  return {
    list(query: AdminAccountListQuery = {}) {
      return client.get<AdminAccountPage>('/admin-accounts', {
        query: {
          cursor: query.cursor ?? undefined,
          limit: query.limit,
        },
      });
    },
    create(input: AdminAccountCreateInput) {
      return client.post<AdminAccount>('/admin-accounts', input);
    },
    setStatus(id: string, status: AdminAccountStatus, version: number) {
      return client.patch<AdminAccount>(
        `/admin-accounts/${encodeURIComponent(id)}`,
        { status },
        { headers: { 'If-Match': `"${version}"` } },
      );
    },
  };
}

export const adminAccountsApi: AdminAccountsApi = createAdminAccountsApi();
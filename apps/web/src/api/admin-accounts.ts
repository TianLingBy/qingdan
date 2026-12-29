import { ApiClient, apiClient } from './client';

/**
 * 管理员账号（开发者控制台）API。
 *
 * 走真实契约端点（`packages/contracts/src/admin-accounts.ts`）：
 * - `GET   /api/v1/admin-accounts`        列表（游标分页；手机号由服务端脱敏）
 * - `POST  /api/v1/admin-accounts`        新建（新账号默认只读）
 * - `PATCH /api/v1/admin-accounts/{id}`   启停（强 ETag：`If-Match: "<version>"`）
 *
 * 响应中的 `capabilities` 是服务端按当前调用者与该行计算的只读可操作性元数据，
 * 前端只按能力位判断能否查看权限/管理启停/配置签发开关，不按姓名、顺序或手机号猜。
 *
 * 这三条使用**独立开发者会话**鉴权（`admin_session`），与员工会话互斥；
 * 调用方必须先通过 `/developer/auth/me` 确认开发者身份。
 */

export type AdminAccountStatus = 'active' | 'disabled';

export interface AdminAccountCapabilities {
  readonly canViewPermissions: boolean;
  readonly canManageStatus: boolean;
  readonly canConfigureEmployeePasswordGrant: boolean;
}

export interface AdminAccount {
  readonly id: string;
  readonly name: string;
  /** 服务端返回的脱敏手机号（`138****0001`），不是明文。 */
  readonly phone: string;
  readonly status: AdminAccountStatus;
  readonly createdAt: string;
  readonly version: number;
  /** 当前调用者针对该行的只读可操作性能力位；缺失时前端一律按禁用处理。 */
  readonly capabilities: AdminAccountCapabilities;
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

export interface AdminAccountsRequestOptions {
  readonly signal?: AbortSignal;
}

export interface AdminAccountsApi {
  list(query?: AdminAccountListQuery, options?: AdminAccountsRequestOptions): Promise<AdminAccountPage>;
  create(input: AdminAccountCreateInput, options?: AdminAccountsRequestOptions): Promise<AdminAccount>;
  /** 启用 / 停用；`version` 拼进 If-Match，对不上时后端回 409。 */
  setStatus(
    id: string,
    status: AdminAccountStatus,
    version: number,
    options?: AdminAccountsRequestOptions,
  ): Promise<AdminAccount>;
}

export const adminAccountKeys = {
  list: ['developer', 'admin-accounts'] as const,
  /** 开发者的独立身份查询键：与员工 `authKeys.me` 分开，避免串用两套会话。 */
  me: ['developer', 'auth', 'me'] as const,
};

export function createAdminAccountsApi(client: ApiClient = apiClient): AdminAccountsApi {
  return {
    list(query: AdminAccountListQuery = {}, options?: AdminAccountsRequestOptions) {
      return client.get<AdminAccountPage>('/admin-accounts', {
        query: {
          cursor: query.cursor ?? undefined,
          limit: query.limit,
        },
        signal: options?.signal,
      });
    },
    create(input: AdminAccountCreateInput, options?: AdminAccountsRequestOptions) {
      // 只构造契约字段，不把调用方运行时的额外属性透传给后端。
      return client.post<AdminAccount>(
        '/admin-accounts',
        { name: input.name, phone: input.phone },
        { signal: options?.signal },
      );
    },
    setStatus(
      id: string,
      status: AdminAccountStatus,
      version: number,
      options?: AdminAccountsRequestOptions,
    ) {
      return client.patch<AdminAccount>(
        `/admin-accounts/${encodeURIComponent(id)}`,
        { status },
        { headers: { 'If-Match': `"${version}"` }, signal: options?.signal },
      );
    },
  };
}

export const adminAccountsApi: AdminAccountsApi = createAdminAccountsApi();

import type {
  DeveloperCustomerCreateInput,
  DeveloperCustomerCreated,
  DeveloperCustomerDirectoryPage,
  DeveloperCustomerDirectoryQuery,
  DeveloperCustomerEmployee,
  DeveloperCustomerEmployeeCreateInput,
  DeveloperCustomerEmployeeListQuery,
  DeveloperCustomerEmployeeOptions,
  DeveloperCustomerEmployeePage,
  DeveloperCustomerEmployeeStatusInput,
  DeveloperTenantStatus,
  DeveloperTenantSummary,
} from '@qingdan/contracts';
import { ApiClient, apiClient } from './client';
import {
  developerInteractionHeaders,
  type DeveloperInteractionOptions,
} from './developer-interaction';

/**
 * #600 F1：轻单客户账号目录只读数据接线（不负责页面/路由）。
 *
 * 端点（后端已提供，action = developer_customer_accounts.read，GET 无需 If-Match）：
 * - GET /api/v1/developer/customers
 * - GET /api/v1/developer/customers/{tenantId}/employees
 *
 * 只沿用 `/api/v1` 的通用客户端：会话是独立的开发者 HttpOnly Cookie（credentials: include），
 * 401/403 一律以 ApiError 上抛，不在前端回退假数据、也不改走员工登录。
 * 查询参数与响应直接使用 packages/contracts/src/developer-customers.ts 的类型，不复制模型。
 */
export interface DeveloperIdentity {
  readonly id: string;
  readonly name: string;
  /** 独立开发者会话的 scope 列表（如 `developer_customer_accounts.update`）。 */
  readonly scopes: readonly string[];
}

export interface DeveloperCustomersRequestOptions extends DeveloperInteractionOptions {
  readonly signal?: AbortSignal;
  /**
   * #659 6B：敏感写本次确认的 6 位动态码。
   * 只进本次请求头的 X-Developer-TOTP + X-Developer-Interaction: manual，
   * 不写入 body、URL、缓存或持久化；读取端点不接受也不发送该头。
   */
  readonly totp?: string;
}

/** 个人账号启停只用当前员工 `version` 拼强 ETag，不从 body 里传版本。 */
function strongETag(version: number): Record<string, string> {
  return { 'If-Match': `"${version}"` };
}

function writeOptions(
  version: number | null,
  options?: DeveloperCustomersRequestOptions,
) {
  const headers: Record<string, string> = {};
  if (version !== null) Object.assign(headers, strongETag(version));
  if (options?.totp !== undefined) {
    headers['X-Developer-TOTP'] = options.totp;
    Object.assign(headers, developerInteractionHeaders('manual'));
  }
  Object.assign(headers, developerInteractionHeaders(options?.interaction));
  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
}

function readOptions(options?: DeveloperCustomersRequestOptions) {
  const headers = developerInteractionHeaders(options?.interaction);
  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
}

export function createDeveloperCustomersApi(client: ApiClient = apiClient) {
  return {
    /** 当前开发者会话身份与 scope；只用于判断是否显示个人启停操作。 */
    getMe() {
      return client.get<DeveloperIdentity>('/developer/auth/me');
    },

    /** 退出独立开发者会话（HttpOnly Cookie）；不触碰员工会话。 */
    logout() {
      return client.post<{ ok: true }>('/developer/auth/logout', {});
    },

    /** 目录：按 tenantId 稳定分组的分页列表；owners 全量（可为空数组）。 */
    listCustomers(
      query: DeveloperCustomerDirectoryQuery = {},
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.get<DeveloperCustomerDirectoryPage>('/developer/customers', {
        query: {
          limit: query.limit,
          cursor: query.cursor,
          keyword: query.keyword,
        },
        ...readOptions(options),
      });
    },

    /** 指定客户的员工列表：tenantId 来自目录项，个人状态与家人（tenant）状态分开。 */
    listEmployees(
      tenantId: string,
      query: DeveloperCustomerEmployeeListQuery = {},
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.get<DeveloperCustomerEmployeePage>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employees`,
        {
          query: {
            limit: query.limit,
            cursor: query.cursor,
            keyword: query.keyword,
          },
          ...readOptions(options),
        },
      );
    },

    /**
     * 停用 / 恢复指定客户的单个员工账号。
     * - 独立域 `developer_customer_accounts.update`，后端 `requireAdminScope` 兜底；
     * - 强 ETag：`If-Match: "<当前员工 version>"`，版本过期由后端回 409；
     * - body 只有 `{ status }`，租户与员工都走路径，不重复传版本。
     */
    setEmployeeStatus(
      tenantId: string,
      employeeId: string,
      input: DeveloperCustomerEmployeeStatusInput,
      version: number,
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.patch<DeveloperCustomerEmployee>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employees/${encodeURIComponent(employeeId)}/status`,
        input,
        writeOptions(version, options),
      );
    },

    /** 改客户姓名：共享原 `developer_tenants.update`，body 只有 name，强 If-Match。 */
    renameCustomer(
      tenantId: string,
      name: string,
      version: number,
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.patch<{ tenantId: string; name: string; version: number }>(
        `/developer/customers/${encodeURIComponent(tenantId)}/name`,
        { name },
        writeOptions(version, options),
      );
    },

    /** 改普通员工本人姓名：共享原 `developer_customer_accounts.update`，body 只有 name。 */
    renameEmployee(
      tenantId: string,
      employeeId: string,
      name: string,
      version: number,
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.patch<DeveloperCustomerEmployee>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employees/${encodeURIComponent(employeeId)}/name`,
        { name },
        writeOptions(version, options),
      );
    },

    /**
     * 新建员工表单的合法候选：该客户内**启用**的公司与岗位，只回 id/name。
     * 与新建同一授权点（`developer_customer_accounts.create`），不借目录 read。
     */
    getEmployeeOptions(tenantId: string, options?: DeveloperCustomersRequestOptions) {
      return client.get<DeveloperCustomerEmployeeOptions>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employee-options`,
        readOptions(options),
      );
    },

    /**
     * 在指定客户下新建普通员工（不是新开户、不建主账号）。
     * - `tenantId` 只走路径；body 严格只有 name/phone/companyIds/positionIds；
     * - 新建不需要 If-Match，201 返回掩码员工实体与真实 version；
     * - 公司/岗位必须来自 `getEmployeeOptions`，前端不写死任何 UUID。
     */
    createEmployee(
      tenantId: string,
      input: DeveloperCustomerEmployeeCreateInput,
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.post<DeveloperCustomerEmployee>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employees`,
        input,
        writeOptions(null, options),
      );
    },

    /**
     * 新开轻单客户：tenant + 首家公司 + 零权限岗位 + 首位 owner 一次事务。
     * 写入需要后端可选专用写池；前端只按 201/错误展示，不伪造成功。
     */
    createCustomer(
      input: DeveloperCustomerCreateInput,
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.post<DeveloperCustomerCreated>(
        '/developer/customers',
        input,
        writeOptions(null, options),
      );
    },

    /** 整户统计（确认框与 If-Match 版本都从这里来，不按当前页估算）。 */
    getTenantSummary(tenantId: string, options?: DeveloperCustomersRequestOptions) {
      return client.get<DeveloperTenantSummary>(
        `/developer/customers/${encodeURIComponent(tenantId)}/status-summary`,
        readOptions(options),
      );
    },

    /** 整户暂停/恢复：独立 update 授予；If-Match 用 summary.version。 */
    setTenantStatus(
      tenantId: string,
      status: DeveloperTenantStatus['status'],
      version: number,
      options?: DeveloperCustomersRequestOptions,
    ) {
      return client.patch<DeveloperTenantStatus>(
        `/developer/customers/${encodeURIComponent(tenantId)}/status`,
        { status },
        writeOptions(version, options),
      );
    },
  };
}

export type DeveloperCustomersApi = ReturnType<typeof createDeveloperCustomersApi>;

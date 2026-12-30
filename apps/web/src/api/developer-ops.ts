import type {
  DeveloperAccountPermissions,
  DeveloperAccountPermissionsUpdateInput,
  DeveloperAuditEventPage,
  DeveloperAuditQuery,
  DeveloperEmployeeLoginRecordList,
  DeveloperEmployeeLoginRecordsQuery,
  DeveloperEmployeeLoginStatusPage,
  DeveloperEmployeeLoginStatusQuery,
  DeveloperEmployeePasswordGrantInput,
  DeveloperEmployeePasswordIssueInput,
  DeveloperEmployeePasswordIssued,
  DeveloperOverview,
} from '@qingdan/contracts';
import { ApiClient, ApiError, apiClient } from './client';
import {
  developerInteractionHeaders,
  type DeveloperInteractionOptions,
} from './developer-interaction';

/**
 * #659 第五阶段 A：开发者运维 API 接线（仅客户端，不包含页面/路由）。
 *
 * 全部使用独立开发者 HttpOnly Cookie（ApiClient 统一 credentials: include），
 * 401/403/409/428 一律以 ApiError 上抛，由后续页面决定展示与重试；不在前端回退
 * 员工会话、业务接口或假数据。
 *
 * 8 条真实契约：
 * - GET  /developer/overview                                                   developer_overview.read
 * - GET  /developer/audit-logs                                                developer_audit.read
 * - GET  /developer/customers/{tenantId}/employee-login-statuses              developer_employee_login.read
 *                                                                             + developer_customer_accounts.read
 * - GET  /developer/customers/{tenantId}/employees/{employeeId}/login-records 同上
 * - GET  /admin-accounts/{id}/permissions                                     developer_access.read
 * - PATCH /admin-accounts/{id}/permissions                                    developer_access.update（仅停用子账号）
 * - PATCH /admin-accounts/{id}/employee-password-grant                        有权主账号独立开关
 * - POST /developer/customers/{tenantId}/employees/{employeeId}/temporary-password
 *                                                                             developer_employee_password.update
 *                                                                             + developer_customer_accounts.read
 *
 * 查询参数与响应直接复用 `@qingdan/contracts` 类型，不复制模型；每次只构造契约允许字段。
 * 写操作版本通过强 `If-Match: "<version>"` 传递，不在 body 里重复。
 * 临时密码签发结果只在本次调用返回给页面内存，不进入 query/mutation cache、持久化、日志、
 * URL 或幂等键；客户端也不自动重试。
 */

export interface DeveloperOpsRequestOptions extends DeveloperInteractionOptions {
  readonly signal?: AbortSignal;
  /**
   * #659 6A：敏感写本次确认的 6 位动态码（当前仅权限修改与签发权开关使用）。
   * 仅进本次请求头的 X-Developer-TOTP + X-Developer-Interaction: manual，
   * 不写入 body、URL、query cache 或持久化；读取与其他写方法忽略。
   */
  readonly totp?: string;
}

function strongETag(version: number): Record<string, string> {
  return { 'If-Match': `"${version}"` };
}

function readOptions(options?: DeveloperOpsRequestOptions) {
  const headers = developerInteractionHeaders(options?.interaction);
  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
}

function stepUpHeaders(totp: string | undefined): Record<string, string> | undefined {
  if (totp === undefined) return undefined;
  return {
    'X-Developer-TOTP': totp,
    ...developerInteractionHeaders('manual'),
  };
}

function mutationOptions(
  version: number,
  options?: DeveloperOpsRequestOptions,
  withStepUp = false,
) {
  return {
    headers: {
      ...strongETag(version),
      ...(withStepUp ? (stepUpHeaders(options?.totp) ?? {}) : {}),
      ...developerInteractionHeaders(options?.interaction),
    },
    ...(options?.signal ? { signal: options.signal } : {}),
  };
}

function validationFailure(message: string): Promise<never> {
  return Promise.reject(
    new ApiError({
      code: 'VALIDATION_FAILED',
      message,
      status: 0,
    }),
  );
}

export function createDeveloperOpsApi(client: ApiClient = apiClient) {
  return {
    /** 工作台只读聚合：不传 query、不需要 If-Match。 */
    getOverview(options?: DeveloperOpsRequestOptions) {
      return client.get<DeveloperOverview>('/developer/overview', readOptions(options));
    },

    /**
     * 平台运维审计列表：按时间倒序有界游标分页 + result 筛选。
     * 只发送契约允许的 cursor/limit/result，未传字段不进入 URL。
     */
    listAuditEvents(query: DeveloperAuditQuery = {}, options?: DeveloperOpsRequestOptions) {
      return client.get<DeveloperAuditEventPage>('/developer/audit-logs', {
        query: {
          cursor: query.cursor,
          limit: query.limit,
          result: query.result,
        },
        ...readOptions(options),
      });
    },

    /**
     * 指定客户员工登录/密码状态分页：双授权只读，keyword/limit/cursor 白名单编码。
     */
    listEmployeeLoginStatuses(
      tenantId: string,
      query: DeveloperEmployeeLoginStatusQuery = {},
      options?: DeveloperOpsRequestOptions,
    ) {
      return client.get<DeveloperEmployeeLoginStatusPage>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employee-login-statuses`,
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
     * 单一员工最近实际成功登录记录：只接受有界 limit；不传 cursor（避免游标携带会话标识）。
     */
    listEmployeeLoginRecords(
      tenantId: string,
      employeeId: string,
      query: DeveloperEmployeeLoginRecordsQuery = {},
      options?: DeveloperOpsRequestOptions,
    ) {
      return client.get<DeveloperEmployeeLoginRecordList>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employees/${encodeURIComponent(employeeId)}/login-records`,
        {
          query: {
            limit: query.limit,
          },
          ...readOptions(options),
        },
      );
    },

    /** 预置子账号权限快照只读：不传 If-Match、无请求体。 */
    getAccountPermissions(accountId: string, options?: DeveloperOpsRequestOptions) {
      return client.get<DeveloperAccountPermissions>(
        `/admin-accounts/${encodeURIComponent(accountId)}/permissions`,
        readOptions(options),
      );
    },

    /**
     * 按完整七项权限集修改预置停用子账号权限：强 If-Match，body 严格只有 permissions。
     * 前端仅按能力位与停用态展示入口（见 lib/developer-access）；后端权威校验兜底。
     */
    updateAccountPermissions(
      accountId: string,
      input: DeveloperAccountPermissionsUpdateInput,
      version: number,
      options?: DeveloperOpsRequestOptions,
    ) {
      if (!input || !Array.isArray(input.permissions)) {
        return validationFailure('权限集不合法');
      }
      return client.patch<DeveloperAccountPermissions>(
        `/admin-accounts/${encodeURIComponent(accountId)}/permissions`,
        { permissions: [...input.permissions] },
        mutationOptions(version, options, true),
      );
    },

    /**
     * 唯一预置主账号本人对单个停用预置子账号设置独立签发开关：
     * 强 If-Match，body 严格只有 granted 布尔，不触碰七项权限。
     */
    setEmployeePasswordGrant(
      accountId: string,
      input: DeveloperEmployeePasswordGrantInput,
      version: number,
      options?: DeveloperOpsRequestOptions,
    ) {
      if (!input || typeof input.granted !== 'boolean') {
        return validationFailure('签发开关参数不合法');
      }
      return client.patch<DeveloperAccountPermissions>(
        `/admin-accounts/${encodeURIComponent(accountId)}/employee-password-grant`,
        { granted: input.granted },
        mutationOptions(version, options, true),
      );
    },

    /**
     * 对指定客户内单个普通员工签发临时密码。
     * - 单目标只走路径，强 If-Match 用员工当前 version；
     * - body 只允许显式 `{ confirm: true }`，不接收密码/有效期/手机号/批量/任意额外属性；
     * - 失败直接上抛且不自动重试，不发送 Idempotency-Key（避免幂等回放/复用临时密码）；
     * - 响应只返回本次临时密码，调用方必须只在内存交付，禁止缓存/持久化/日志。
     */
    issueTemporaryEmployeePassword(
      tenantId: string,
      employeeId: string,
      input: DeveloperEmployeePasswordIssueInput,
      version: number,
      options?: DeveloperOpsRequestOptions,
    ) {
      if (!input || input.confirm !== true) {
        return validationFailure('签发临时密码必须显式确认');
      }
      return client.post<DeveloperEmployeePasswordIssued>(
        `/developer/customers/${encodeURIComponent(tenantId)}/employees/${encodeURIComponent(employeeId)}/temporary-password`,
        { confirm: true },
        mutationOptions(version, options, true),
      );
    },
  };
}

export type DeveloperOpsApi = ReturnType<typeof createDeveloperOpsApi>;

export const developerOpsApi: DeveloperOpsApi = createDeveloperOpsApi();

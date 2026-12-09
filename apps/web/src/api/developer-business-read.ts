import type {
  DeveloperBusinessBatchDetail,
  DeveloperBusinessBatchList,
  DeveloperBusinessClearInput,
  DeveloperBusinessClearResult,
  DeveloperBusinessCompaniesQuery,
  DeveloperBusinessCompanySelectInput,
  DeveloperBusinessDetailQuery,
  DeveloperBusinessListQuery,
  DeveloperBusinessOptions,
  DeveloperBusinessOrderDetail,
  DeveloperBusinessOrderList,
  DeveloperBusinessSelection,
  DeveloperBusinessTenantSelectInput,
} from '@qingdan/contracts';
import { ApiClient, apiClient } from './client';

/**
 * #605 / #612 开发者主账号业务只读接线。
 *
 * 只接已批准的服务端 `/api/v1/developer/business` 11 条端点，全部 `developer_business.read`，
 * GET 不需要 If-Match；不新增端点、不改写路径、不在前端兜底 mock。
 *
 * 会话是独立开发者 HttpOnly Cookie（`credentials: include` 由 ApiClient 统一处理）：
 * 401 / 403 一律以 ApiError 上抛，由页面决定清空数据并给登录入口，绝不回退假数据。
 *
 * 查询 / 响应直接使用 `packages/contracts/src/developer-business-read.ts` 的类型，
 * 不复制模型；`selectionId` 是服务端签发的会话选择标识，客户端提交它不等于授权。
 */

/** 列表 query 只保留契约允许的字段（`.strict()` 多一个就 422）。 */
function toListQuery(query: DeveloperBusinessListQuery) {
  return {
    tenantId: query.tenantId,
    companyId: query.companyId,
    selectionId: query.selectionId,
    after: query.after,
    limit: query.limit,
  };
}

/** 详情 query 明确不带 `after` / `limit`。 */
function toDetailQuery(query: DeveloperBusinessDetailQuery) {
  return {
    tenantId: query.tenantId,
    companyId: query.companyId,
    selectionId: query.selectionId,
  };
}

export function createDeveloperBusinessReadApi(client: ApiClient = apiClient) {
  const root = '/developer/business';
  return {
    /** 可选客户：只来自授权记录，只回 id / name。 */
    listTenants() {
      return client.get<DeveloperBusinessOptions>(`${root}/tenants`);
    },

    /** 选客户：首次可省略 selectionId；切换即由服务端清除原公司。 */
    selectTenant(input: DeveloperBusinessTenantSelectInput) {
      return client.post<DeveloperBusinessSelection>(`${root}/tenant`, input);
    },

    /** 已选客户内的获准公司；必须带 tenantId + selectionId。 */
    listCompanies(query: DeveloperBusinessCompaniesQuery) {
      return client.get<DeveloperBusinessOptions>(`${root}/companies`, {
        query: { tenantId: query.tenantId, selectionId: query.selectionId },
      });
    },

    /** 选公司：tenantId / companyId / selectionId 三者必须匹配同一会话选择。 */
    selectCompany(input: DeveloperBusinessCompanySelectInput) {
      return client.post<DeveloperBusinessSelection>(`${root}/company`, input);
    },

    /** 清除服务端会话上的选户 / 选公司；只回 ok，不拿回旧选择内容。 */
    clearSelection(input: DeveloperBusinessClearInput) {
      return client.post<DeveloperBusinessClearResult>(`${root}/clear`, input);
    },

    listSales(query: DeveloperBusinessListQuery) {
      return client.get<DeveloperBusinessOrderList>(`${root}/sales`, { query: toListQuery(query) });
    },

    getSale(id: string, query: DeveloperBusinessDetailQuery) {
      return client.get<DeveloperBusinessOrderDetail>(
        `${root}/sales/${encodeURIComponent(id)}`,
        { query: toDetailQuery(query) },
      );
    },

    listPurchase(query: DeveloperBusinessListQuery) {
      return client.get<DeveloperBusinessOrderList>(`${root}/purchase`, { query: toListQuery(query) });
    },

    getPurchase(id: string, query: DeveloperBusinessDetailQuery) {
      return client.get<DeveloperBusinessOrderDetail>(
        `${root}/purchase/${encodeURIComponent(id)}`,
        { query: toDetailQuery(query) },
      );
    },

    listBatches(query: DeveloperBusinessListQuery) {
      return client.get<DeveloperBusinessBatchList>(`${root}/batches`, { query: toListQuery(query) });
    },

    getBatch(id: string, query: DeveloperBusinessDetailQuery) {
      return client.get<DeveloperBusinessBatchDetail>(
        `${root}/batches/${encodeURIComponent(id)}`,
        { query: toDetailQuery(query) },
      );
    },
  };
}

export type DeveloperBusinessReadApi = ReturnType<typeof createDeveloperBusinessReadApi>;

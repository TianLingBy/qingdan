import { createMockAdminAccountsApi } from './admin-accounts.mock';

/**
 * 管理员账号（开发者控制台）API —— **前端先行，后端尚无端点**（见 docs/design-admin-accounts.md）。
 *
 * 2026-12-08 用户拍板：先用 mock 把页面做出来，后端端点落地后只换本文件末尾的实现，
 * 页面与类型不动。接口形状按本仓惯例预留：列表分页、写操作带 `version`（将来走 If-Match）。
 *
 * ⚠️ 原型：当前数据只存在浏览器内存里，刷新即丢，**不能上生产**。
 */

export type AdminAccountStatus = 'active' | 'disabled';

export interface AdminAccount {
  readonly id: string;
  readonly name: string;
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
  readonly items: AdminAccount[];
  readonly nextCursor: string | null;
}

export interface AdminAccountsApi {
  list(): Promise<AdminAccountPage>;
  create(input: AdminAccountCreateInput): Promise<AdminAccount>;
  /** 启用 / 停用；`version` 对不上时抛 409（与后端 If-Match 语义一致）。 */
  setStatus(id: string, status: AdminAccountStatus, version: number): Promise<AdminAccount>;
}

export const adminAccountKeys = {
  list: ['developer', 'admin-accounts'] as const,
};

// TODO(后端端点落地后)：换成基于 ApiClient 的真实实现。
export const adminAccountsApi: AdminAccountsApi = createMockAdminAccountsApi();

import { ApiError } from './client';
import type {
  AdminAccount,
  AdminAccountCreateInput,
  AdminAccountsApi,
  AdminAccountStatus,
} from './admin-accounts';

/**
 * 管理员账号的内存 mock。错误用 `ApiError` 抛出，好让页面的错误分支与将来真接口一致：
 * - 手机号重复 → 409；
 * - 版本号对不上 → 409（模拟 If-Match 失败）；
 * - 找不到 → 404。
 */

const SEED: readonly AdminAccount[] = [
  {
    id: 'mock-admin-0001',
    name: '演示管理员',
    phone: '13800000001',
    status: 'active',
    createdAt: '2026-12-01T09:00:00.000Z',
    version: 1,
  },
];

function fail(status: number, message: string): never {
  throw new ApiError({ status, code: status === 404 ? 'NOT_FOUND' : 'CONFLICT', message });
}

export function createMockAdminAccountsApi(
  seed: readonly AdminAccount[] = SEED,
  now: () => Date = () => new Date(),
): AdminAccountsApi {
  let rows: AdminAccount[] = seed.map((row) => ({ ...row }));
  let seq = rows.length;

  return {
    async list() {
      return { items: rows.map((row) => ({ ...row })), nextCursor: null };
    },

    async create(input: AdminAccountCreateInput) {
      if (rows.some((row) => row.phone === input.phone)) fail(409, '该手机号已有账号');
      seq += 1;
      const row: AdminAccount = {
        id: `mock-admin-${String(seq).padStart(4, '0')}`,
        name: input.name,
        phone: input.phone,
        status: 'active',
        createdAt: now().toISOString(),
        version: 1,
      };
      rows = [...rows, row];
      return { ...row };
    },

    async setStatus(id: string, status: AdminAccountStatus, version: number) {
      const current = rows.find((row) => row.id === id);
      if (!current) fail(404, '账号不存在');
      if (current.version !== version) fail(409, '账号已被他人修改，请刷新后重试');
      const next: AdminAccount = { ...current, status, version: current.version + 1 };
      rows = rows.map((row) => (row.id === id ? next : row));
      return { ...next };
    },
  };
}

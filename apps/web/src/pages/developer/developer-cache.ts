import type { QueryClient } from '@tanstack/react-query';

/**
 * 开发者后台独立的敏感查询缓存清理。
 *
 * 只清开发者会话相关的 query key 前缀，不触碰员工会话（`authKeys` / 业务 query key）。
 * 注销、401/403、切换开发者身份与登录成功时调用，避免上一身份的数据串到下一身份。
 */
const DEVELOPER_QUERY_ROOTS = new Set([
  'developer',
  'developer-customer-accounts',
  'developer-ops',
]);

export function clearDeveloperCaches(queryClient: QueryClient): void {
  queryClient.removeQueries({
    predicate: (query) => {
      const root = query.queryKey[0];
      return typeof root === 'string' && DEVELOPER_QUERY_ROOTS.has(root);
    },
  });
}

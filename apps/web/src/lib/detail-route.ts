/**
 * 单据列表页的详情深链参数。
 *
 * 各单据页在同一个路由内用抽屉展示详情；库存流水等跨模块入口没有独立详情路由，
 * 因此统一用 `?id=<单据 id>` 打开抽屉，而不是只跳到列表页让用户重新查找。
 */
export function detailIdFromLocation(
  search = typeof window === 'undefined' ? '' : window.location.search,
): string | null {
  return new URLSearchParams(search).get('id');
}

import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { workbenchApi, workbenchKeys } from '../../pages/workbench/workbench-api';
import { Icon, type IconName } from '../icons/Icon';
import type { Domain, RouteSpec } from '../../router/routes';
import { buildNavGroups, defaultCollapsedDomains, isActiveRoute } from './nav-model';

/**
 * 侧边栏导航（#503，按 design/v3.0/index.html 的 .nav 逐块照抄 DOM 与类名）。
 *
 * - 外壳用 app-v30.css 的稿子原语类（.nav/.grp/.gh/.sub/.sub-in/.hl）；本文件在
 *   components/ 下，不受 component-only 关扫描（那关只扫 layouts/ 与 pages/）。
 * - 权限口径不变：`routes` 已按 scope 过滤，本组件不判权限；隐藏 ≠ 授权。
 * - 图标取稿子同名字段：路由 id 与图标名一致（见 Icon.tsx 的 58 枚）。
 */

export interface SidebarNavProps {
  readonly routes: readonly RouteSpec[];
  readonly currentPath: string;
  readonly onNavigate?: () => void;
}

/** 分组图标（稿子 .gh 首枚图标）：与稿子 .nav 的分组一一对应。 */
const GROUP_ICON: Record<Domain, IconName> = {
  公共: 'workbench',
  单据与结算: 'inbox',
  冲正: 'undo',
  主数据: 'products',
  库存: 'inventory',
  组织: 'employees',
  报表: 'trend',
  系统: 'settings',
};

function routeIcon(id: string): IconName {
  return id as IconName;
}

export function SidebarNav({ routes, currentPath, onNavigate }: SidebarNavProps) {
  const groups = useMemo(() => buildNavGroups(routes), [routes]);
  const todos = useQuery({
    queryKey: workbenchKeys.todos,
    queryFn: () => workbenchApi.todos(),
    enabled: routes.some((route) => route.id === 'workbench'),
    retry: false,
  });
  const badgeByRoute = useMemo(() => {
    const counts = new Map<string, number>();
    for (const todo of todos.data?.items ?? []) {
      if (todo.count <= 0) continue;
      counts.set(todo.routeId, (counts.get(todo.routeId) ?? 0) + todo.count);
    }
    return counts;
  }, [todos.data]);
  const totalBadge = [...badgeByRoute.values()].reduce((sum, count) => sum + count, 0);
  const routeBadge = (routeId: string) =>
    routeId === 'workbench' ? totalBadge : (badgeByRoute.get(routeId) ?? 0);
  const groupBadge = (group: { readonly routes: readonly RouteSpec[] }) =>
    group.routes.reduce((sum, route) => sum + routeBadge(route.id), 0);
  const [collapsed, setCollapsed] = useState<ReadonlySet<Domain>>(
    () => new Set(defaultCollapsedDomains(groups, currentPath)),
  );

  useEffect(() => {
    const active = groups.find((group) =>
      group.routes.some((route) => isActiveRoute(route.path, currentPath)),
    );
    if (!active) return;
    setCollapsed((previous) => {
      if (!previous.has(active.domain)) return previous;
      const next = new Set(previous);
      next.delete(active.domain);
      return next;
    });
  }, [currentPath, groups]);

  function toggle(domain: Domain) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  }

  const standalone = groups.filter((group) => group.domain === '公共');
  const grouped = groups.filter((group) => group.domain !== '公共');

  return (
    <nav className="nav" aria-label="主导航">
      <div className="hl" aria-hidden />
      {standalone.flatMap((group) =>
        group.routes.map((route) => (
          <Link
            key={route.id}
            to={route.path}
            onClick={onNavigate}
            activeProps={{ className: 'on' }}
            title={route.title}
            style={{ '--i': 0 } as CSSProperties}
          >
            <Icon name={routeIcon(route.id)} />
            <span>{route.title}</span>
            <em>{routeBadge(route.id) || ''}</em>
          </Link>
        )),
      )}

      {grouped.map((group) => {
        const isCollapsed = collapsed.has(group.domain);
        return (
          <div key={group.domain} className={isCollapsed ? 'grp' : 'grp open'}>
            <button
              type="button"
              className="gh"
              aria-expanded={!isCollapsed}
              onClick={() => toggle(group.domain)}
            >
              <Icon name={GROUP_ICON[group.domain]} />
              <span>{group.domain}</span>
              <em>{groupBadge(group) || ''}</em>
              <Icon name="right" className="cv" />
            </button>
            <div className="sub">
              <div className="sub-in">
                {group.routes.map((route, index) => (
                  <Link
                    key={route.id}
                    to={route.path}
                    onClick={onNavigate}
                    activeProps={{ className: 'on' }}
                    title={route.title}
                    style={{ '--i': index } as CSSProperties}
                  >
                    <span>{route.title}</span>
                    <em>{routeBadge(route.id) || ''}</em>
                  </Link>
                ))}
              </div>
            </div>
          </div>
        );
      })}
    </nav>
  );
}

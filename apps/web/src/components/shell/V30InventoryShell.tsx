import type { Domain, RouteSpec } from '../../router/routes';
import type { IconName } from '../icons/Icon';
import {
  Link,
  Outlet,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CSSProperties } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActiveCompanyProvider,
  clearActiveCompany,
  useActiveCompany,
  useCompanyDirectory,
} from '../../layouts/company-switcher';
import { visibleRoutes } from '../../lib/access';
import {
  applyTheme,
  type ResolvedTheme,
} from '../../lib/theme';
import { authApi, authKeys } from '../../pages/auth/auth-api';
import { workbenchApi, workbenchKeys } from '../../pages/workbench/workbench-api';
import { clearSessionCache } from '../../router/session-guard';
import {
  isActiveRoute,
} from '../nav/nav-model';
import { Icon } from '../icons/Icon';
import { ROUTE_TABLE, SETTINGS_ROUTE } from '../../router/routes';

export const V30_SHELL_PATHS = new Set([
  '/inventory',
  '/inventory-flows',
  '/stocktakes',
]);

export function usesV30InventoryShell(path: string): boolean {
  return V30_SHELL_PATHS.has(path);
}

/**
 * 库存三页专用路由布局。
 *
 * 它挂在 TanStack Router 的独立父路由上，只包住三个白名单页面；`AppLayout`
 * 仍服务其余页面。这样新外壳不会影响别人的页面，也不需要复制页面权限逻辑。
 */
export function V30InventoryLayout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const currentPath = useRouterState({
    select: (state) => state.location.pathname,
  });
  const me = useQuery({ queryKey: authKeys.me, queryFn: authApi.me });
  const routes = useMemo(
    () =>
      // 权限未知时**不要**把全部页面画出来：那是把「不知道你有没有权限」当成「全都有权限」，

      // 点进去才 403。/auth/me 还在加载或失败时，导航先留空，等 scope 到了再按它过滤。

      me.data ? visibleRoutes(me.data.scope) : [],
    [me.data],
  );
  const logout = useMutation({
    mutationFn: () => authApi.logout(),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: authKeys.me });
      await navigate({ to: '/login' });
      clearSessionCache();
      clearActiveCompany();
    },
  });

  return (
    <ActiveCompanyProvider>
      <V30InventoryShell
        routes={routes}
        currentPath={currentPath}
        companyIds={me.data?.companyIds ?? []}
        displayName={me.data?.displayName ?? '当前用户'}
        isOwner={me.data?.isOwner ?? false}
        logoutPending={logout.isPending}
        logoutError={
          logout.isError
            ? logout.error instanceof Error
              ? logout.error.message
              : '退出失败，请重试'
            : null
        }
        onLogout={() => logout.mutate()}
      />
    </ActiveCompanyProvider>
  );
}

type ViewState = 'filled' | 'empty' | 'loading' | 'error';

const VIEW_LABEL: Readonly<Record<ViewState, string>> = {
  filled: '数据态',
  empty: '空态',
  loading: '加载态',
  error: '错误态',
};

const GROUP_ICON: Readonly<Record<Domain, IconName>> = {
  公共: 'workbench',
  单据与结算: 'settlements',
  冲正: 'reversals',
  主数据: 'products',
  库存: 'inventory',
  组织: 'employees',
  报表: 'profit-report',
  系统: 'settings',
};

interface ShellNavGroup {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  readonly routes: readonly RouteSpec[];
}

const ROUTE_ICON: Readonly<Record<string, IconName>> = {
  workbench: 'workbench',
  flow: 'flow',
  'purchase-orders': 'purchase-orders',
  'processing-orders': 'processing-orders',
  'sales-orders': 'sales-orders',
  'internal-trades': 'internal-trades',
  settlements: 'settlements',
  reversals: 'reversals',
  products: 'products',
  customers: 'customers',
  suppliers: 'suppliers',
  processors: 'processors',
  'masterdata-dedupe': 'products',
  inventory: 'inventory',
  'inventory-flows': 'inventory-flows',
  stocktakes: 'stocktakes',
  employees: 'employees',
  permissions: 'permissions',
  companies: 'companies',
  'profit-report': 'profit-report',
  'audit-logs': 'audit-logs',
  'api-integration': 'api-integration',
  settings: 'settings',
};

function routeIcon(route: RouteSpec): IconName {
  return ROUTE_ICON[route.id] ?? 'right';
}

const ROUTE_LABEL: Readonly<Record<string, string>> = {
  customers: '客户档案',
  suppliers: '供应商档案',
  processors: '加工厂档案',
  reversals: '冲正单据 R/S/I',
};

function routeLabel(route: RouteSpec): string {
  return ROUTE_LABEL[route.id] ?? route.title;
}

export function buildShellNavGroups(routes: readonly RouteSpec[]): readonly ShellNavGroup[] {
  const routeById = new Map(routes.map((route) => [route.id, route]));
  const pick = (ids: readonly string[]) =>
    ids
      .map((id) => routeById.get(id))
      .filter((route): route is RouteSpec => route !== undefined);

  return [
    {
      key: 'public',
      label: '公共',
      icon: GROUP_ICON.公共,
      routes: pick(['workbench', 'flow']),
    },
    {
      key: 'documents',
      label: '单据与结算',
      icon: GROUP_ICON.单据与结算,
      routes: pick([
        'purchase-orders',
        'processing-orders',
        'sales-orders',
        'internal-trades',
        'settlements',
        'reversals',
      ]),
    },
    {
      key: 'companies',
      label: '公司档案',
      icon: GROUP_ICON.主数据,
      routes: pick(['products', 'customers', 'suppliers', 'processors', 'masterdata-dedupe']),
    },
    {
      key: 'inventory',
      label: '库存',
      icon: GROUP_ICON.库存,
      routes: pick(['inventory', 'inventory-flows', 'stocktakes']),
    },
    {
      key: 'organization-report',
      label: '组织与报表',
      icon: GROUP_ICON.组织,
      routes: pick([
        'profit-report',
        'employees',
        'permissions',
        'companies',
      ]),
    },
    {
      key: 'system',
      label: '系统',
      icon: GROUP_ICON.系统,
      routes: pick(['audit-logs', 'api-integration', 'settings']),
    },
  ].filter((group) => group.routes.length > 0);
}

export interface V30InventoryShellProps {
  readonly routes: readonly RouteSpec[];
  readonly currentPath: string;
  readonly companyIds: readonly string[];
  readonly displayName: string;
  readonly isOwner: boolean;
  readonly logoutPending: boolean;
  readonly logoutError: string | null;
  readonly onLogout: () => void;
}

/**
 * 库存三页专用的 v3.0 外壳。
 *
 * 只在 `V30_SHELL_PATHS` 内挂载，其他 19 页继续使用原 AppLayout。这样既满足
 * #433 当前负责页面的视觉验收，也不会把未完成页面一起带进这轮改动。
 */
export function V30InventoryShell({
  routes,
  currentPath,
  companyIds,
  displayName,
  isOwner,
  logoutPending,
  logoutError,
  onLogout,
}: V30InventoryShellProps) {
  const navigate = useNavigate();
  const activeCompany = useActiveCompany();
  const directory = useCompanyDirectory();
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
  const totalBadge = [...badgeByRoute.values()].reduce(
    (sum, count) => sum + count,
    0,
  );
  const groups = useMemo<readonly ShellNavGroup[]>(
    () => buildShellNavGroups(routes),
    [routes],
  );
  const allRoutes = useMemo(
    () => [SETTINGS_ROUTE, ...routes],
    [routes],
  );
  const currentRoute =
    allRoutes.find((route) => route.path === currentPath) ?? allRoutes[0]!;

  const [collapsed, setCollapsed] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [companyOpen, setCompanyOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [theme, setTheme] = useState<ResolvedTheme>(() =>
    typeof document !== 'undefined' &&
    document.documentElement.dataset.mode === 'dark'
      ? 'dark'
      : 'light',
  );
  const [viewState, setViewState] = useState<ViewState>('filled');
  const navRef = useRef<HTMLElement>(null);
  const previousPathRef = useRef(currentPath);
  const [highlight, setHighlight] = useState<{
    readonly top: number;
    readonly left: number;
    readonly right: number;
    readonly height: number;
  } | null>(null);

  // openGroups 存的是“折叠组”的 key（open = !openGroups.has(key)）；
  // 当前页所在组初始化时不在集合内；手工折叠允许保留，只有路径真正变化时才自动展开。
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        groups
          .filter(
            (group) =>
              !group.routes.some((route) =>
                isActiveRoute(route.path, currentPath),
              ),
          )
          .map((group) => group.key),
      ),
  );

  useEffect(() => {
    const activeGroup = groups.find((group) =>
      group.routes.some((route) => isActiveRoute(route.path, currentPath)),
    );
    if (!activeGroup || previousPathRef.current === currentPath) return;
    previousPathRef.current = currentPath;
    setOpenGroups((previous) => {
      if (!previous.has(activeGroup.key)) return previous;
      const next = new Set(previous);
      next.delete(activeGroup.key);
      return next;
    });
  }, [currentPath, groups]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    let frame = 0;
    let stopped = false;

    const activeLink = () => nav.querySelector<HTMLElement>('a.on');

    const isVisible = (active: HTMLElement) => {
      const app = nav.closest<HTMLElement>('.app');
      const sidebarCollapsed = app?.classList.contains('collapsed') ?? false;
      const group = active.closest<HTMLElement>('.grp');
      // 分组收起时当前项仍在 DOM 里，但不应保留悬空高亮；侧栏折叠模式例外（所有子项仍显示）。
      if (group && !sidebarCollapsed && !group.classList.contains('open')) return false;
      const subIn = active.closest<HTMLElement>('.sub-in');
      if (!sidebarCollapsed && subIn && getComputedStyle(subIn).visibility === 'hidden') return false;
      const style = getComputedStyle(active);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = active.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const sync = () => {
      const active = activeLink();
      if (!active || !isVisible(active)) {
        setHighlight((previous) => (previous === null ? previous : null));
        return;
      }
      const navRect = nav.getBoundingClientRect();
      const linkRect = active.getBoundingClientRect();
      const next = {
        top: linkRect.top - navRect.top + nav.scrollTop,
        left: linkRect.left - navRect.left,
        right: navRect.right - linkRect.right,
        height: linkRect.height,
      };
      setHighlight((previous) =>
        previous &&
        previous.top === next.top &&
        previous.left === next.left &&
        previous.right === next.right &&
        previous.height === next.height
          ? previous
          : next,
      );
    };

    // 只跟踪会改变链接位置/可见高度的过渡，避免 hover 背景色或无关动画驱动全子树读取。
    const isRelevantAnimation = (animation: Animation) => {
      if (animation.playState !== 'running') return false;
      const effect = animation.effect;
      const target = effect instanceof KeyframeEffect ? effect.target : null;
      if (!(target instanceof HTMLElement)) return false;
      const property = (animation as Animation & { transitionProperty?: string }).transitionProperty;
      if (target.classList.contains('sub') && property === 'grid-template-rows') return true;
      return target.matches('.sub a') && property === 'transform';
    };

    const hasRelevantAnimations = () =>
      typeof nav.getAnimations === 'function' &&
      nav.getAnimations({ subtree: true }).some(isRelevantAnimation);

    const tick = () => {
      frame = 0;
      sync();
      if (!stopped && hasRelevantAnimations()) frame = requestAnimationFrame(tick);
    };

    const schedule = () => {
      if (stopped || frame !== 0) return;
      frame = requestAnimationFrame(tick);
    };

    const isRelevantTransition = (event: TransitionEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return false;
      if (event.propertyName === 'grid-template-rows' && target.classList.contains('sub')) {
        return true;
      }
      return event.propertyName === 'transform' && target.matches('.sub a');
    };

    schedule();
    const observer = new ResizeObserver(schedule);
    observer.observe(nav);
    for (const element of nav.querySelectorAll<HTMLElement>('.grp, .sub')) {
      observer.observe(element);
    }
    nav.addEventListener('scroll', schedule, { passive: true });
    const onTransition = (event: Event) => {
      if (isRelevantTransition(event as TransitionEvent)) schedule();
    };
    const transitionEvents = [
      'transitionrun',
      'transitionstart',
      'transitionend',
      'transitioncancel',
    ] as const;
    for (const eventName of transitionEvents) {
      nav.addEventListener(eventName, onTransition, true);
    }
    return () => {
      stopped = true;
      if (frame !== 0) cancelAnimationFrame(frame);
      observer.disconnect();
      nav.removeEventListener('scroll', schedule);
      for (const eventName of transitionEvents) {
        nav.removeEventListener(eventName, onTransition, true);
      }
    };
  }, [collapsed, currentPath, openGroups, routes]);

  useEffect(() => {
    const readState = () => {
      const host = document.querySelector<HTMLElement>(
        'main.page [data-state], main.page[data-state]',
      );
      const next = host?.dataset.state;
      if (
        next === 'filled' ||
        next === 'empty' ||
        next === 'loading' ||
        next === 'error'
      ) {
        setViewState(next);
      }
    };
    readState();
    const observer = new MutationObserver(readState);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-state'],
      childList: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [currentPath]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(true);
      }
      if (event.key === 'Escape') {
        setPaletteOpen(false);
        setCompanyOpen(false);
        setUserOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    document.title = `${currentRoute.title} · 轻单`;
  }, [currentRoute.title]);

  const activeCompanyLabel =
    activeCompany.companyId === '' && companyIds.length === 1
      ? directory.label(companyIds[0]!)
      : activeCompany.companyId === ''
        ? `全部公司（${companyIds.length} 家）`
      : directory.label(activeCompany.companyId);

  const paletteItems = useMemo(() => {
    const query = paletteQuery.trim().toLocaleLowerCase();
    if (!query) return allRoutes;
    return allRoutes.filter((route) =>
      `${route.title} ${route.page} ${route.path}`
        .toLocaleLowerCase()
        .includes(query),
    );
  }, [allRoutes, paletteQuery]);

  const go = (path: string) => {
    setPaletteOpen(false);
    setNavOpen(false);
    setCompanyOpen(false);
    setUserOpen(false);
    void navigate({ to: path });
  };

  const publicGroup = groups.find((group) => group.key === 'public');
  const groupedDomains = groups.filter((group) => group.key !== 'public');

  const routeBadge = (routeId: string) =>
    routeId === 'workbench'
      ? totalBadge
      : (badgeByRoute.get(routeId) ?? 0);
  const groupBadge = (group: ShellNavGroup) =>
    group.routes.reduce((sum, route) => sum + routeBadge(route.id), 0);

  const toggleGroup = (key: string) => {
    setOpenGroups((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleTheme = () => {
    const next: ResolvedTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(applyTheme(next));
  };

  return (
    <>
      {navOpen ? (
        <div
          className="mask on"
          aria-hidden="true"
          onClick={() => setNavOpen(false)}
        />
      ) : null}
      <div className={`app${collapsed ? ' collapsed' : ''}${navOpen ? ' nav-open' : ''}`}>
        <aside className="sb" aria-label="主导航">
          <div className="sb-head">
            <div className="brand">
              <div className="logo">轻</div>
              <b>轻单</b>
              <i>v3.0</i>
            </div>
            <button
              type="button"
              className="co"
              title="切换公司（数据按公司隔离 D15）"
              onClick={() => setCompanyOpen((open) => !open)}
            >
              <Icon name="building" className="ic" />
              <span>{activeCompanyLabel}</span>
              <Icon name="chev" className="ic" />
            </button>
          </div>

          <nav ref={navRef} className="nav" aria-label="主导航">
            <div
              className="hl"
              style={
                highlight
                  ? {
                      top: highlight.top,
                      left: highlight.left,
                      right: highlight.right,
                      height: highlight.height,
                      opacity: 1,
                    }
                  : { opacity: 0 }
              }
            />
            {publicGroup?.routes.map((route) => (
              <Link
                key={route.id}
                to={route.path}
                onClick={() => setNavOpen(false)}
                className={isActiveRoute(route.path, currentPath) ? 'on' : undefined}
              >
                <Icon name={routeIcon(route)} className="ic" />
                <span>{routeLabel(route)}</span>
                <em>{routeBadge(route.id) || ''}</em>
              </Link>
            ))}

            {groupedDomains.map((group) => {
              const open = !openGroups.has(group.key);
              const active = group.routes.some((route) =>
                isActiveRoute(route.path, currentPath),
              );
              return (
                <div
                  key={group.key}
                  className={`grp${open ? ' open' : ''}`}
                >
                  <button
                    type="button"
                    className={`gh${active ? ' has' : ''}`}
                    aria-expanded={open}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <Icon name={group.icon} className="ic" />
                    <span>{group.label}</span>
                    <em>{groupBadge(group) || ''}</em>
                    <Icon name="right" className="ic cv" />
                  </button>
                  <div className="sub">
                    <div className="sub-in">
                      {group.routes.map((route, index) => (
                        <Link
                          key={route.id}
                          to={route.path}
                          onClick={() => setNavOpen(false)}
                          className={
                            isActiveRoute(route.path, currentPath)
                              ? 'on'
                              : undefined
                          }
                          style={{ '--i': index } as CSSProperties}
                        >
                          <Icon name={routeIcon(route)} className="ic" />
                          <span>{routeLabel(route)}</span>
                          <em>{routeBadge(route.id) || ''}</em>
                        </Link>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </nav>

          <div className="sb-foot">
            <button
              type="button"
              className="me"
              title="账号菜单"
              onClick={() => setUserOpen((open) => !open)}
            >
              <span className="ava">{displayName.slice(0, 1)}</span>
              <div>
                <b>{displayName} · {isOwner ? '老板' : '员工'}</b>
                <small>{isOwner ? '全权 + 看价' : '按权限访问'}</small>
              </div>
              <Icon name="chev" className="ic muted" />
            </button>
          </div>
        </aside>

        <div className="main">
          <header className="top">
            <button
              type="button"
              className="ib only-d"
              title="折叠 / 展开导航（[）"
              aria-label="折叠导航"
              onClick={() => setCollapsed((value) => !value)}
            >
              <Icon name="side" className="ic" />
            </button>
            <button
              type="button"
              className="ib only-m"
              aria-label="打开导航"
              onClick={() => setNavOpen(true)}
            >
              <Icon name="list" className="ic" />
            </button>
            <div className="crumb">
              <span>{currentRoute.domain}</span>
              <span>/</span>
              <b>{currentRoute.title}</b>
            </div>
            <div className="grow" />
            <button
              type="button"
              className="search"
              title="搜索页面、单号、命令"
              onClick={() => setPaletteOpen(true)}
            >
              <Icon name="search" className="ic" />
              <span>搜索页面、单号、命令…</span>
              <span className="kbd">Ctrl K</span>
            </button>
            <button
              type="button"
              className="view-btn"
              data-v={viewState}
              title="当前页面数据状态"
            >
              <i />
              <span>{VIEW_LABEL[viewState]}</span>
            </button>
            <button
              type="button"
              className="ib"
              title="切换亮 / 暗主题"
              aria-label="切换主题"
              onClick={toggleTheme}
            >
              <Icon name="theme" className="ic" />
            </button>
          </header>
          <div className="scroll">
            <main className="page">
              <Outlet />
            </main>
          </div>
        </div>
      </div>

      {companyOpen ? (
        <div
          className="pop"
          style={{ top: 104, left: 16, width: 216 }}
          aria-label="切换公司"
        >
          <h6>切换公司</h6>
          <button
            type="button"
            className={activeCompany.companyId === '' ? 'on' : undefined}
            onClick={() => {
              activeCompany.setCompanyId('');
              setCompanyOpen(false);
            }}
          >
            <div>
              <b>全部公司</b>
              <small>{companyIds.length} 家可见公司</small>
            </div>
          </button>
          {companyIds.map((id) => (
            <button
              key={id}
              type="button"
              className={activeCompany.companyId === id ? 'on' : undefined}
              onClick={() => {
                activeCompany.setCompanyId(id);
                setCompanyOpen(false);
              }}
            >
              <div>
                <b>{directory.label(id)}</b>
                <small>{id}</small>
              </div>
            </button>
          ))}
        </div>
      ) : null}

      {userOpen ? (
        <div
          className="pop"
          style={{ bottom: 64, left: 16, width: 216 }}
          aria-label="账号菜单"
        >
          <h6>当前账号</h6>
          <button type="button" onClick={() => go(SETTINGS_ROUTE.path)}>
            <div>
              <b>设置中心</b>
              <small>主题、资料与登录设备</small>
            </div>
          </button>
          <button type="button" disabled={logoutPending} onClick={onLogout}>
            <div>
              <b>{logoutPending ? '正在退出…' : '退出登录'}</b>
              <small>{logoutError ?? '结束当前会话'}</small>
            </div>
          </button>
        </div>
      ) : null}

      {paletteOpen ? (
        <>
          <div
            className="mask on"
            aria-hidden="true"
            onClick={() => setPaletteOpen(false)}
          />
          <div className="pal on" role="dialog" aria-label="命令面板">
            <div className="pal-i">
              <Icon name="search" className="ic" />
              <input
                autoFocus
                value={paletteQuery}
                onChange={(event) => setPaletteQuery(event.target.value)}
                placeholder="输入页面名称、单号或命令…"
                aria-label="全局搜索"
              />
              <span className="kbd">ESC</span>
            </div>
            <div className="pal-l">
              <h6>页面</h6>
              {paletteItems.length > 0 ? (
                paletteItems.map((route) => (
                  <button
                    key={route.id}
                    type="button"
                    className={route.path === currentPath ? 'on' : undefined}
                    onClick={() => go(route.path)}
                  >
                    <Icon name={routeIcon(route)} className="ic" />
                    <span>{routeLabel(route)}</span>
                    <small>{route.path}</small>
                  </button>
                ))
              ) : (
                <p>没有匹配的页面</p>
              )}
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}

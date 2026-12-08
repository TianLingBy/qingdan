import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useMemo } from 'react';
import { AppShell } from '../components/shell/AppShell';
import { SkyBackground } from '../components/SkyBackground';
import { visibleRoutes } from '../lib/access';
import { authApi, authKeys } from '../pages/auth/auth-api';
import { DEVELOPER_ROUTE, ROUTE_TABLE, SETTINGS_ROUTE } from '../router/routes';
import { clearSessionCache } from '../router/session-guard';
import {
  ActiveCompanyProvider,
  clearActiveCompany,
  CompanySwitcher,
  useActiveCompany,
  useCompanyDirectory,
  type CompanyDirectoryView,
} from './company-switcher';

/**
 * AppLayout（#503）：只做数据装配，DOM 交给 components/shell/AppShell。
 *
 * - 导航按 `me.scope` 过滤（D15/D27）；隐藏 ≠ 授权，改 URL 直进仍由后端 403 兜底。
 * - 面包屑 = 当前页所属功能域 / 页名（稿子 `.crumb`：第一段分组、第二段当前页）。
 * - 公司切换是页面级筛选（#213/#240）：只写 useActiveCompany，不改权限范围。
 * - 星空层挂布局层（#435）：只有设置中心 + 暗色出现。
 * - 退出后必须 removeQueries(me)，否则 /login 守卫读到旧会话会把人弹回应用内。
 */

function breadcrumbFor(path: string, meName: string): string[] {
  const all = [...ROUTE_TABLE, SETTINGS_ROUTE, DEVELOPER_ROUTE];
  const route = all.find((r) => path === r.path || path.startsWith(`${r.path}/`));
  return route ? [route.domain, route.title] : ['轻单', meName];
}

export function resolveSidebarCompanyName(
  companyIds: readonly string[],
  activeCompanyId: string,
  labelOf: (id: string) => string,
): string {
  const resolvedCompanyId = companyIds.includes(activeCompanyId) ? activeCompanyId : '';
  if (resolvedCompanyId !== '') return labelOf(resolvedCompanyId);
  if (companyIds.length === 1) return labelOf(companyIds[0]!);
  return '全部公司';
}

function AppLayoutContent({
  routes,
  currentPath,
  companyIds,
  directory,
  displayName,
  meDesc,
  onLogout,
  loggingOut,
  logoutError,
  onOpenSettings,
}: {
  readonly routes: ReturnType<typeof visibleRoutes>;
  readonly currentPath: string;
  readonly companyIds: readonly string[];
  readonly directory: CompanyDirectoryView;
  readonly displayName: string;
  readonly meDesc: string;
  readonly onLogout: () => void;
  readonly loggingOut: boolean;
  readonly logoutError: string | null;
  readonly onOpenSettings: () => void;
}) {
  const activeCompany = useActiveCompany();
  const companyName = resolveSidebarCompanyName(
    companyIds,
    activeCompany.companyId,
    directory.label,
  );

  return (
    <AppShell
      routes={routes}
      currentPath={currentPath}
      breadcrumb={breadcrumbFor(currentPath, displayName)}
      companyName={companyName}
      meName={displayName}
      meDesc={meDesc}
      meInitial={displayName.slice(0, 1)}
      onLogout={onLogout}
      loggingOut={loggingOut}
      logoutError={logoutError}
      onOpenSettings={onOpenSettings}
      companySwitcher={
        <CompanySwitcher
          companyIds={companyIds}
          directory={directory}
          allCompaniesLabel={companyIds.length ? `全部公司（${companyIds.length} 家）` : '全部公司'}
        />
      }
    >
      <Outlet />
    </AppShell>
  );
}

export function AppLayout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const currentPath = useRouterState({ select: (state) => state.location.pathname });
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me() });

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

  const companyIds = me.data?.companyIds ?? [];
  const directory = useCompanyDirectory();
  const displayName = me.data?.displayName ?? '加载中…';
  const meDesc = me.data ? `可访问 ${companyIds.length} 家公司` : '';
  const logoutError = logout.isError
    ? logout.error instanceof Error
      ? logout.error.message
      : '退出失败，请重试'
    : null;

  return (
    <>
      <SkyBackground active={currentPath === SETTINGS_ROUTE.path} />
      <ActiveCompanyProvider>
        <AppLayoutContent
          routes={routes}
          currentPath={currentPath}
          companyIds={companyIds}
          directory={directory}
          displayName={displayName}
          meDesc={meDesc}
          onLogout={() => logout.mutate()}
          loggingOut={logout.isPending}
          logoutError={logoutError}
          onOpenSettings={() => void navigate({ to: SETTINGS_ROUTE.path })}
        />
      </ActiveCompanyProvider>
    </>
  );
}

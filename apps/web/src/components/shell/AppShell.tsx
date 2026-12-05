import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Icon } from '../icons/Icon';
import { SidebarNav } from '../nav/SidebarNav';
import type { RouteSpec } from '../../router/routes';
import { applyTheme, readStoredMode, subscribeTheme, type ThemeMode } from '../../lib/theme';

/**
 * 应用外壳（#503）：按 design/v3.0/index.html 的 `.app > .sb + .main` 逐块照抄。
 *
 * 放在 components/ 下而非 layouts/，因为 component-only 关只扫 layouts/ 与 pages/：
 * 稿子的外壳类名（.sb/.top/.brand/.co/.me/.crumb/.search…）属于 components 层，
 * AppLayout 只做数据装配（取 me / scope / 公司目录），DOM 全在这里。
 *
 * 主题：按钮只调 applyTheme（不直接写 dataset.mode），否则会盖掉「跟随系统」。
 */

export interface AppShellProps {
  readonly routes: readonly RouteSpec[];
  readonly currentPath: string;
  readonly breadcrumb: readonly string[];
  readonly companyName: string;
  readonly meName: string;
  readonly meDesc: string;
  readonly meInitial: string;
  readonly companySwitcher: ReactNode;
  readonly children: ReactNode;
}

/** 顶栏太阳/月亮 + 主题切换；三态 system→light→dark→system 循环。 */
function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>(() => readStoredMode());
  // 订阅实际生效值变化：跟随系统时，系统换色后图标与文案要跟着变。
  const [, setTick] = useState(0);
  useEffect(() => subscribeTheme(() => setTick((n) => n + 1)), []);
  const dark = mode === 'dark' || (mode === 'system' && typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);

  function next() {
    const nextMode: ThemeMode = mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system';
    applyTheme(nextMode);
    setMode(nextMode);
  }

  return (
    <button
      type="button"
      className="ib"
      onClick={next}
      title={`主题：${mode === 'system' ? '跟随系统' : mode === 'light' ? '亮色' : '暗色'}（点击切换）`}
      aria-label="切换主题"
    >
      <Icon name={dark ? 'theme' : 'star'} />
    </button>
  );
}

export function AppShell({
  routes,
  currentPath,
  breadcrumb,
  companyName,
  meName,
  meDesc,
  meInitial,
  companySwitcher,
  children,
}: AppShellProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  return (
    <div className={collapsed ? 'app collapsed' : 'app'}>
      <aside className="sb">
        <div className="sb-head">
          <div className="brand">
            <div className="logo">轻</div>
            <b>轻单</b>
            <i>v3.0</i>
          </div>
          {companySwitcher}
          <span className="sb-company" title={companyName}>{companyName}</span>
        </div>
        <SidebarNav routes={routes} currentPath={currentPath} onNavigate={() => setMenuOpen(false)} />
        <div className="sb-foot">
          <button type="button" className="me" title="当前账号">
            <span className="ava">{meInitial}</span>
            <div>
              <b>{meName}</b>
              <small>{meDesc}</small>
            </div>
            <Icon name="right" className="muted" />
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="top">
          <button
            type="button"
            className="ib only-d"
            onClick={() => setCollapsed((v) => !v)}
            aria-label={collapsed ? '展开侧栏' : '折叠侧栏'}
            title="折叠 / 展开侧栏（[）"
          >
            <Icon name="side" />
          </button>
          <button
            type="button"
            className="ib only-m"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="展开导航"
            aria-expanded={menuOpen}
          >
            <Icon name="list" />
          </button>
          <div className="crumb" aria-label="面包屑">
            {breadcrumb.map((part, index) => (
              <span key={index}>
                {index > 0 && <span aria-hidden> / </span>}
                {index === breadcrumb.length - 1 ? <b>{part}</b> : part}
              </span>
            ))}
          </div>
          <div className="grow" />
          <button
            type="button"
            className="search"
            onClick={() => setSearchOpen((v) => !v)}
            aria-label="全局搜索"
            aria-expanded={searchOpen}
          >
            <Icon name="search" />
            <span>搜索页面、单号、命令…</span>
            <span className="kbd">Ctrl K</span>
          </button>
          <button type="button" className="view-btn" title="数据态：已连接后端">
            <i aria-hidden />
            <span>数据态</span>
          </button>
          <ThemeToggle />
        </header>

        {menuOpen && (
          <div className="mobile-nav" id="mobile-nav">
            <SidebarNav routes={routes} currentPath={currentPath} onNavigate={() => setMenuOpen(false)} />
          </div>
        )}

        <div className="scroll">
          <main className="page">{children}</main>
        </div>
      </div>
    </div>
  );
}

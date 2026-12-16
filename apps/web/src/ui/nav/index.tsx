import type { ReactNode } from 'react';
import { Icon, type IconName } from '../../components/icons/Icon';
import { Avatar } from '../primitive';

/**
 * ui/nav（#510 PR-3）：稿子外壳零件的组件化版本（.brand/.co/.me/.top/.crumb/.search/.view-btn）。
 * AppShell（#503）与其它布局从这里取零件，不再自己拼类名。
 */

export function Brand({ name = '轻单', version = 'v3.0' }: { readonly name?: string; readonly version?: string }) {
  return (
    <div className="brand">
      <div className="logo">轻</div>
      <b>{name}</b>
      <i>{version}</i>
    </div>
  );
}

export interface CompanySwitchProps {
  readonly name: string;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  /** 公司菜单是否展开（读屏与点击态）。 */
  readonly expanded?: boolean;
  readonly title?: string;
}

export function CompanySwitch({
  name,
  onClick,
  disabled,
  expanded,
  title = '切换公司（数据按公司隔离 D15）',
}: CompanySwitchProps) {
  return (
    <button
      type="button"
      className="co"
      data-pop="company"
      title={title}
      disabled={disabled}
      aria-haspopup="listbox"
      aria-expanded={disabled ? undefined : Boolean(expanded)}
      onClick={onClick}
    >
      <Icon name="building" />
      <span>{name}</span>
      <Icon name="chev" />
    </button>
  );
}

export interface UserCardProps {
  readonly initial: string;
  readonly name: string;
  readonly desc: string;
  readonly onClick?: () => void;
}

export function UserCard({ initial, name, desc, onClick }: UserCardProps) {
  return (
    <button type="button" className="me" title="当前账号" onClick={onClick}>
      <Avatar label={initial} />
      <div>
        <b>{name}</b>
        <small>{desc}</small>
      </div>
      <Icon name="chev" className="muted" />
    </button>
  );
}

export interface BreadcrumbProps {
  readonly parts: readonly string[];
}

export function Breadcrumb({ parts }: BreadcrumbProps) {
  return (
    <div className="crumb" aria-label="面包屑">
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 && <span aria-hidden> / </span>}
          {index === parts.length - 1 ? <b>{part}</b> : part}
        </span>
      ))}
    </div>
  );
}

export interface SearchTriggerProps {
  readonly placeholder: string;
  readonly kbd?: string;
  readonly onClick?: () => void;
}

export function SearchTrigger({ placeholder, kbd = 'Ctrl K', onClick }: SearchTriggerProps) {
  return (
    <button type="button" className="search" onClick={onClick} aria-label="全局搜索">
      <Icon name="search" />
      <span>{placeholder}</span>
      <span className="kbd">{kbd}</span>
    </button>
  );
}

export function DataStateChip({ label = '数据态' }: { readonly label?: string }) {
  return (
    <button type="button" className="view-btn" title="数据态：已连接后端">
      <i aria-hidden />
      <span>{label}</span>
    </button>
  );
}

export interface ThemeSwitchProps {
  readonly dark: boolean;
  readonly title: string;
  readonly onToggle: () => void;
}

export function ThemeSwitch({ dark, title, onToggle }: ThemeSwitchProps) {
  return (
    <button type="button" className="ib" onClick={onToggle} title={title} aria-label="切换主题">
      <Icon name={dark ? 'theme' : 'star'} />
    </button>
  );
}

export interface TopbarProps {
  readonly breadcrumb: readonly string[];
  readonly searchPlaceholder?: string;
  readonly dataState?: string;
  readonly themeDark: boolean;
  readonly themeTitle: string;
  readonly onThemeToggle: () => void;
  readonly onToggleSidebar?: () => void;
  readonly onOpenMenu?: () => void;
  readonly onSearch?: () => void;
}

export function Topbar({
  breadcrumb,
  searchPlaceholder = '搜索页面、单号、命令…',
  dataState = '数据态',
  themeDark,
  themeTitle,
  onThemeToggle,
  onToggleSidebar,
  onOpenMenu,
  onSearch,
}: TopbarProps) {
  return (
    <header className="top">
      <button type="button" className="ib only-d" onClick={onToggleSidebar} aria-label="折叠 / 展开侧栏" title="折叠 / 展开侧栏（[）">
        <Icon name="side" />
      </button>
      <button type="button" className="ib only-m" onClick={onOpenMenu} aria-label="展开导航">
        <Icon name="list" />
      </button>
      <Breadcrumb parts={breadcrumb} />
      <div className="grow" />
      <SearchTrigger placeholder={searchPlaceholder} onClick={onSearch} />
      <DataStateChip label={dataState} />
      <ThemeSwitch dark={themeDark} title={themeTitle} onToggle={onThemeToggle} />
    </header>
  );
}

export interface SidebarItemProps {
  readonly icon: IconName;
  readonly label: string;
  readonly count?: string;
  readonly active?: boolean;
  readonly onClick?: () => void;
}

export function SidebarItem({ icon, label, count, active, onClick }: SidebarItemProps) {
  return (
    <button type="button" className={active ? 'nav-item on' : 'nav-item'} onClick={onClick} title={label}>
      <Icon name={icon} />
      <span>{label}</span>
      {count && <em>{count}</em>}
    </button>
  );
}

export interface SidebarGroupProps {
  readonly icon: IconName;
  readonly label: string;
  readonly count?: number;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}

export function SidebarGroup({ icon, label, count, open, onToggle, children }: SidebarGroupProps) {
  return (
    <div className={open ? 'grp open' : 'grp'}>
      <button type="button" className="gh" aria-expanded={open} onClick={onToggle}>
        <Icon name={icon} />
        <span>{label}</span>
        {count !== undefined && <em>{count}</em>}
        <Icon name="right" className="cv" />
      </button>
      <div className="sub">
        <div className="sub-in">{children}</div>
      </div>
    </div>
  );
}

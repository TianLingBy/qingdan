import { useQuery } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ApiError } from '../api/client';
import { CompanySwitch } from '../ui';
import { platformAdminApi } from '../api/platform-admin';
import {
  buildCompanyNameMap,
  companyDirectoryQueryKey,
  labelOfCompany,
} from '../lib/company-directory';

/**
 * 公司切换（页面级筛选，**不是**会话级切换，见 #213 / #240）。
 *
 * 为什么只有「授权公司」而不用 `GET /companies` 的整册目录：
 * `me.companyIds`（`/auth/me`）才是当前主体被授权的公司集合；`GET /companies`
 * 需要 `company.read`（组织域，只有老板/经理有）且返回**租户内全部公司**。
 * 直接渲染目录会把未授权公司也放进下拉，等于让前端选择扩大授权范围——#213 明令禁止。
 * 所以这里：
 *   1. 下拉选项 = `me.companyIds`（授权集合），`GET /companies` 只用来换**名字**；
 *   2. 选中只写进一个轻量状态供页面做筛选，**不改变任何权限**（判定仍以后端为准）；
 *   3. `GET /companies` 失败分两种：403（无 company.read）按既有 `company-directory`
 *      口径静默退回短 id，下拉照常可用；网络/5xx 才算「请求失败」，禁用并提示。
 */

/** 会话内记忆所选公司的键；登出时清除（`clearActiveCompany`）。 */
const ACTIVE_COMPANY_STORAGE_KEY = 'qingdan.activeCompanyId';

interface ActiveCompanyValue {
  /** 当前选中的公司 id；`''` 表示「全部公司」（不筛选）。 */
  readonly companyId: string;
  readonly setCompanyId: (id: string) => void;
}

const ActiveCompanyContext = createContext<ActiveCompanyValue | null>(null);

function readStoredActiveCompany(): string {
  try {
    if (typeof sessionStorage === 'undefined') return '';
    return sessionStorage.getItem(ACTIVE_COMPANY_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * 提供「当前选中公司」上下文。状态用 sessionStorage 兜底，刷新后保留，
 * 登出时由 `clearActiveCompany()` 清掉，避免下一会话读到上一人的残留。
 */
export function ActiveCompanyProvider({ children }: { children: ReactNode }) {
  const [companyId, setCompanyIdState] = useState<string>(readStoredActiveCompany);

  const setCompanyId = useCallback((id: string) => {
    setCompanyIdState(id);
    try {
      if (typeof sessionStorage === 'undefined') return;
      if (id === '') {
        sessionStorage.removeItem(ACTIVE_COMPANY_STORAGE_KEY);
      } else {
        sessionStorage.setItem(ACTIVE_COMPANY_STORAGE_KEY, id);
      }
    } catch {
      // 隐私模式等写不进 sessionStorage：内存态仍然生效，只是刷新后不保留。
    }
  }, []);

  const value = useMemo(() => ({ companyId, setCompanyId }), [companyId, setCompanyId]);

  return <ActiveCompanyContext.Provider value={value}>{children}</ActiveCompanyContext.Provider>;
}

/** 页面用它读取/设置当前公司筛选；必须在 `ActiveCompanyProvider` 内使用。 */
export function useActiveCompany(): ActiveCompanyValue {
  const ctx = useContext(ActiveCompanyContext);
  if (!ctx) {
    throw new Error('useActiveCompany 必须在 ActiveCompanyProvider 内使用');
  }
  return ctx;
}

/**
 * 宽松版：没有 Provider 时返回 `null` 而不是抛错。
 *
 * 用在两类场景：① 「有就标当前公司、没有就不标」的展示型页面（如设置中心），
 * 避免为了一个高亮徽标把整页绑死在 Provider 上；② 单测里单独渲染某个页面
 * （不套 Provider）时不该直接炸。
 */
export function useOptionalActiveCompany(): ActiveCompanyValue | null {
  return useContext(ActiveCompanyContext);
}

/** 登出时清掉会话内残留的公司选择。 */
export function clearActiveCompany(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(ACTIVE_COMPANY_STORAGE_KEY);
    }
  } catch {
    // 忽略：清不掉也不影响安全（下次会话只会读到一个可能失效的筛选 id，页面侧按授权集兜底）。
  }
}

/* ------------------------------ 公司目录（仅取名） ------------------------------ */

/** 403 = 无 `company.read`（组织域权限），不是请求失败，按短 id 降级。 */
function isPermissionDenied(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

export interface CompanyDirectoryView {
  /** `id → 展示文案`（名称（码）；无权限/未命中退回短 id）。 */
  readonly label: (id: string) => string;
  /** true = 真正的请求失败（网络/5xx），下拉禁用并显示「公司列表读取失败」。 */
  readonly failed: boolean;
}

/** 拉公司目录做名称查表。复用 `platformAdminApi.listCompanies()`，不新建 api client。 */
export function useCompanyDirectory(): CompanyDirectoryView {
  const query = useQuery({
    queryKey: companyDirectoryQueryKey,
    queryFn: () => platformAdminApi.listCompanies(),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const label = useMemo(() => {
    const map = buildCompanyNameMap(query.data?.items ?? []);
    return (id: string) => labelOfCompany(map, id);
  }, [query.data]);

  return {
    label,
    failed: query.isError && !isPermissionDenied(query.error),
  };
}

/* ------------------------------ 公司切换器 ------------------------------ */

/**
 * 侧栏公司切换器（照稿子 `.sb-head > .co` 实现）。
 *
 * 为什么不用原生 <select>：
 * - 稿子左上角是一个整宽的 `.co` 盒子（建筑图标 + 公司名（码）+ 箭头）；
 *   原来的 select + 盒外 `.sb-company` 文本会把「（0001）」挤到框外并换行；
 * - 现在名称 / 公司码 / 「N 家」全部在盒内，超长省略号；菜单复用稿子 `.pop`，
 *   与库存三页外壳（V30InventoryShell）同一套交互与观感。
 */

/** 当前应显示的公司文案：选中某公司 → 公司名（码）；单公司 → 该公司；多公司未选 → 全部公司（N 家）。 */
export function resolveCompanySwitchLabel(
  companyIds: readonly string[],
  activeCompanyId: string,
  labelOf: (id: string) => string,
  allCompaniesLabel = '全部公司',
): string {
  const resolvedId = companyIds.includes(activeCompanyId) ? activeCompanyId : '';
  if (resolvedId !== '') return labelOf(resolvedId);
  if (companyIds.length === 1) return labelOf(companyIds[0]!);
  return allCompaniesLabel;
}

export interface CompanySwitchMenuProps {
  readonly companyIds: readonly string[];
  readonly directory: CompanyDirectoryView;
  readonly selectedId: string;
  readonly onSelect: (id: string) => void;
}

/** 菜单内容（独立导出，SSR 单测可直接断言选项与选中态）。 */
export function CompanySwitchMenu({ companyIds, directory, selectedId, onSelect }: CompanySwitchMenuProps) {
  // 单公司时「全部公司」与那一家等价：选中态落在公司行，避免按钮显示公司名、
  // 菜单却把「全部公司」打勾的口径错位。
  const effectiveSelected =
    selectedId === '' && companyIds.length === 1 ? companyIds[0]! : selectedId;

  return (
    <>
      <button
        type="button"
        role="option"
        aria-selected={effectiveSelected === ''}
        className={effectiveSelected === '' ? 'on' : undefined}
        onClick={() => onSelect('')}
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
          role="option"
          aria-selected={effectiveSelected === id}
          className={effectiveSelected === id ? 'on' : undefined}
          onClick={() => onSelect(id)}
        >
          <div>
            <b>{directory.label(id)}</b>
            <small>{effectiveSelected === id ? '当前选择' : '按该公司筛选'}</small>
          </div>
        </button>
      ))}
    </>
  );
}

export interface CompanySwitcherProps {
  /** 授权公司集合（来自 `/auth/me` 的 `companyIds`），不是整册公司目录。 */
  readonly companyIds: readonly string[];
  /** 名称查表与失败状态（`useCompanyDirectory()`）。 */
  readonly directory: CompanyDirectoryView;
  /** 「全部公司」选项文案（如 `全部公司（3 家）`）。 */
  readonly allCompaniesLabel: string;
}

/**
 * 侧栏公司切换：选项 = 「全部公司」+ 每个授权公司，默认「全部公司」。
 * 选中只写 `useActiveCompany()`，不改任何权限；请求失败/无授权时禁用降级。
 */
export function CompanySwitcher({ companyIds, directory, allCompaniesLabel }: CompanySwitcherProps) {
  const { companyId, setCompanyId } = useActiveCompany();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 104, left: 16, width: 216 });
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  // 会话里可能残留上一个账号的选择：不在当前授权集合里就退回「全部公司」。
  const selectedId = companyIds.includes(companyId) ? companyId : '';

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && anchorRef.current?.contains(target)) return;
      if (target && popRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  if (directory.failed) {
    return (
      <div ref={anchorRef}>
        <CompanySwitch name="公司列表读取失败" disabled title="公司列表读取失败" />
      </div>
    );
  }

  if (companyIds.length === 0) {
    return (
      <div ref={anchorRef}>
        <CompanySwitch name={allCompaniesLabel} disabled title="当前账号未授权任何公司" />
      </div>
    );
  }

  const label = resolveCompanySwitchLabel(
    companyIds,
    selectedId,
    directory.label,
    allCompaniesLabel,
  );

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = anchorRef.current?.querySelector('button')?.getBoundingClientRect();
    if (rect) {
      setPos({ top: rect.bottom + 6, left: rect.left, width: Math.max(216, rect.width) });
    }
    setOpen(true);
  };

  const choose = (id: string) => {
    setCompanyId(id);
    setOpen(false);
  };

  // 弹层位置用 CSS 变量注入（只透传 --*，不写死颜色/尺寸）；对象在 JSX 外构造以通过 component-only 关。
  const popStyle = {
    '--top': `${pos.top}px`,
    '--left': `${pos.left}px`,
    '--w': `${pos.width}px`,
  } as CSSProperties;

  return (
    <>
      <div ref={anchorRef}>
        <CompanySwitch
          name={label}
          expanded={open}
          title={`切换公司（当前：${label}）`}
          onClick={toggle}
        />
      </div>
      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popRef}
              className="pop co-pop"
              role="listbox"
              aria-label="切换公司"
              style={popStyle}
            >
              <h6>切换公司</h6>
              <CompanySwitchMenu
                companyIds={companyIds}
                directory={directory}
                selectedId={selectedId}
                onSelect={choose}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  DeveloperBusinessBatchDetail,
  DeveloperBusinessBatchListItem,
  DeveloperBusinessListQuery,
  DeveloperBusinessOption,
  DeveloperBusinessOrderDetail,
  DeveloperBusinessOrderListItem,
} from '@qingdan/contracts';
import { adminAccountKeys } from '../../api/admin-accounts';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import {
  createDeveloperBusinessReadApi,
  type DeveloperBusinessReadApi,
} from '../../api/developer-business-read';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  EmptyState,
  ErrorState,
  Field,
  LoadingState,
  Mono,
  PageHeader,
  Seg,
  Select,
  Status,
  Table,
  TableFooter,
  type Column,
} from '../../ui';
import { DeveloperLogoutScreen, DeveloperNav } from './DeveloperNav';
import { useDeveloperLogout } from './developer-session';

/**
 * #605 / #612 开发者主账号业务只读（/developer/business，独立路由）。
 *
 * 交付边界：
 * - 先选客户，再选该客户内**已授权公司**；只读销售单 / 采购单 / 库存批次的列表与详情；
 * - 只显式渲染契约允许的单号、状态、行号、数量（及库存批次的可用 / 剩余数量），
 *   不画价格、金额、成本、经手人、联系人，也没有打印 / 导出 / 任何写操作；
 * - 会话是独立开发者 HttpOnly Cookie：401 → 给开发者登录入口，403 → 清空旧数据并明示无权，
 *   其他错误按失败展示，不伪造成功、不写本地缓存、不建 mock。
 *
 * 异步安全：
 * - 每次选择先**同步**置 `switchingRef`，并立刻清空 selection 与业务数据；切换期间列表、
 *   详情、刷新、翻页、改标签都不会再拿旧公司发请求；
 * - selection / tab / 可见性变化都会递增 `epochRef`，所有请求带 epoch 回来，迟到响应直接丢弃；
 *   列表与详情另有独立计数，互不误伤；
 * - 选择成功才落 selection；401 / 403 / 拒绝 / 网络错误都保持清屏，不回退旧范围；
 *   选择尝试用 token 收尾，被更新的尝试取代时不会把按钮永久卡在选择中；
 * - 切后台或 BFCache 恢复：先作废在途请求并清掉列表 + 详情，回到前台先向服务端复检再显示；
 *   若选择请求当时仍在途，则不复活旧上下文，按会话未确认给开发者登录入口；
 * - 跨标签页只广播 `{type:'selection-changed'}`（无目标、无 token）；logout 后回焦同样先清屏。
 */

const PAGE_SIZE = 20;
const LOGIN_PATH = '/developer/login';
const CHANNEL_NAME = 'developer-business-read';

export type DeveloperBusinessTab = 'sales' | 'purchase' | 'batches';

type BusinessScope = {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly selectionId: string;
  /** 未选公司时为 null；选公司成功后为服务端返回的公司 id。 */
  readonly companyId: string | null;
  readonly companyName: string | null;
};

/** 表格行只保留契约允许的字段，避免员工详情原样进页面。 */
type BusinessRow = {
  readonly id: string;
  readonly number: string;
  readonly status?: string;
  readonly availableQty?: string;
};

type BusinessDetail =
  | {
      readonly kind: 'order';
      readonly id: string;
      readonly number: string;
      readonly status: string;
      readonly lines: readonly { readonly lineNo: number; readonly quantity: string }[];
    }
  | {
      readonly kind: 'batch';
      readonly id: string;
      readonly number: string;
      readonly availableQty: string;
      readonly remainingQty: string;
    };

const TABS = [
  { value: 'sales', label: '销售单' },
  { value: 'purchase', label: '采购单' },
  { value: 'batches', label: '库存批次' },
] as const;

const TAB_TITLE: Record<DeveloperBusinessTab, string> = {
  sales: '销售单',
  purchase: '采购单',
  batches: '库存批次',
};

const LINE_COLUMNS: readonly Column<{ readonly lineNo: number; readonly quantity: string }>[] = [
  { key: 'lineNo', title: '行号', mono: true, render: (line) => String(line.lineNo) },
  { key: 'quantity', title: '数量', mono: true, align: 'right', render: (line) => line.quantity },
];

export type BusinessErrorView = {
  readonly kind: 'login' | 'forbidden' | 'generic';
  readonly title: string;
  readonly desc: string;
};

/** 切后台时选择请求未完成：不复用旧上下文，按会话未确认处理并给登录入口。 */
export class UnverifiedDeveloperSessionError extends Error {
  constructor() {
    super('页面切到后台时选择请求尚未完成，本页已作废该次切换。');
  }
}

/** 详情返回的 id 与请求不一致：拒绝显示，避免展示别的记录。 */
export class BusinessDetailMismatchError extends Error {
  constructor() {
    super('服务端返回的记录与请求不一致，已拒绝显示；请刷新列表后重试。');
  }
}

/** 401 给重新登录入口；403 明示无权；其余只按失败展示，不推断成功。 */
export function describeBusinessError(error: unknown): BusinessErrorView {
  if (error instanceof UnverifiedDeveloperSessionError) {
    return {
      kind: 'login',
      title: '需要重新登录开发者后台',
      desc: '页面切到后台时选择请求尚未完成，旧范围已作废；请重新登录后重新选择客户和公司。',
    };
  }
  if (error instanceof BusinessDetailMismatchError) {
    return { kind: 'generic', title: '详情与请求不一致', desc: error.message };
  }
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return {
        kind: 'login',
        title: '需要登录开发者后台',
        desc: '当前没有有效的开发者会话，请重新登录开发者后台。',
      };
    }
    if (error.status === 403) {
      return {
        kind: 'forbidden',
        title: '无权查看业务数据',
        desc: '当前开发者账号未获 developer_business.read 授权。',
      };
    }
    if (error.status === 404) {
      return {
        kind: 'generic',
        title: '记录不存在或已超出当前范围',
        desc: '这条记录不在已选客户与获准公司内，或已被移除；请刷新列表后重试。',
      };
    }
    if (error.status === 0) {
      return { kind: 'generic', title: '无法连接服务', desc: error.message };
    }
  }
  return { kind: 'generic', title: '数据加载失败', desc: '请稍后重试。' };
}

function isAuthError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

function isTab(value: string): value is DeveloperBusinessTab {
  return value === 'sales' || value === 'purchase' || value === 'batches';
}

/**
 * 切换中一律视为没有可用范围：旧 selection 不能用来发列表 / 详情请求。
 * 返回 null 时调用方必须直接返回（不发请求）。
 */
export function usableCompanyScope<T extends { readonly companyId: string | null }>(
  switching: boolean,
  scope: T | null,
): (T & { readonly companyId: string }) | null {
  return switching || scope === null || scope.companyId === null
    ? null
    : (scope as T & { readonly companyId: string });
}

/** 详情必须回请求的那条记录；销售 / 采购 / 批次两类详情共用。 */
export function detailMatchesRequest(
  requestedId: string,
  detail: { readonly id: string },
): boolean {
  return detail.id === requestedId;
}

function rowOf(item: DeveloperBusinessOrderListItem | DeveloperBusinessBatchListItem): BusinessRow {
  return 'availableQty' in item
    ? { id: item.id, number: item.number, availableQty: item.availableQty }
    : { id: item.id, number: item.number, status: item.status };
}

function goDeveloperLogin() {
  if (typeof window !== 'undefined') window.location.assign(LOGIN_PATH);
}

export interface DeveloperBusinessReadPageProps {
  /** 测试注入用；默认走共享 ApiClient（独立开发者 Cookie）。 */
  readonly api?: DeveloperBusinessReadApi;
}

export function DeveloperBusinessReadPage({ api }: DeveloperBusinessReadPageProps) {
  const fallbackApi = useMemo(() => createDeveloperBusinessReadApi(), []);
  const clientRef = useRef<DeveloperBusinessReadApi>(api ?? fallbackApi);
  clientRef.current = api ?? fallbackApi;
  const identityQuery = useQuery({
    queryKey: adminAccountKeys.me,
    queryFn: () => createDeveloperAuthApi().me(),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout,
    retryLogout,
  } = useDeveloperLogout();

  const [tenants, setTenants] = useState<readonly DeveloperBusinessOption[]>([]);
  const [tenantsLoading, setTenantsLoading] = useState(true);
  const [tenantsError, setTenantsError] = useState<unknown>(null);
  const [tenantDraft, setTenantDraft] = useState('');

  const [selection, setSelection] = useState<BusinessScope | null>(null);
  const selectionRef = useRef<BusinessScope | null>(selection);
  selectionRef.current = selection;

  const [companies, setCompanies] = useState<readonly DeveloperBusinessOption[]>([]);
  const [companiesLoading, setCompaniesLoading] = useState(false);
  const [companiesError, setCompaniesError] = useState<unknown>(null);
  const [companyDraft, setCompanyDraft] = useState('');

  const [selecting, setSelecting] = useState<'tenant' | 'company' | 'clear' | null>(null);
  const [selectError, setSelectError] = useState<unknown>(null);
  const [authProblem, setAuthProblem] = useState<unknown>(null);

  const [tab, setTab] = useState<DeveloperBusinessTab>('sales');
  const tabRef = useRef<DeveloperBusinessTab>(tab);
  tabRef.current = tab;

  const [rows, setRows] = useState<readonly BusinessRow[]>([]);
  const [listState, setListState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [listError, setListError] = useState<unknown>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [detail, setDetail] = useState<BusinessDetail | null>(null);
  const [detailState, setDetailState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [detailError, setDetailError] = useState<unknown>(null);
  const [activeId, setActiveId] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);

  // scope 变化作废全部在途请求；列表与详情各自再带本地序号，互不误伤。
  const epochRef = useRef(0);
  const listRef = useRef(0);
  const detailRef = useRef(0);

  // 选择切换闸门：发请求前同步置位，等待中的旧 selection 不能再发任何公司范围请求。
  const switchingRef = useRef(false);
  const selectTokenRef = useRef(0);
  // 最近一次服务端签发的 selectionId；清屏后仍保留，只用于下一次显式切换，不展示旧范围。
  const lastSelectionIdRef = useRef<string | null>(null);

  const invalidate = useCallback(() => {
    epochRef.current += 1;
    listRef.current += 1;
    detailRef.current += 1;
  }, []);

  const clearBusinessData = useCallback(() => {
    setRows([]);
    setListState('idle');
    setListError(null);
    setHasMore(false);
    setLoadingMore(false);
    setDetail(null);
    setDetailState('idle');
    setDetailError(null);
    setActiveId(null);
  }, []);

  /** 清空当前页面上的选择与公司选项；不碰最近一次 selectionId（切换仍需要它）。 */
  const clearScope = useCallback(() => {
    selectionRef.current = null;
    setSelection(null);
    setCompanies([]);
    setCompaniesLoading(false);
    setCompaniesError(null);
    setCompanyDraft('');
    setSelectError(null);
    setNotice(null);
  }, []);

  /** 作废在途的选择尝试；之后它再返回也不会解锁或覆盖新的尝试。 */
  const cancelSelect = useCallback(() => {
    selectTokenRef.current += 1;
    switchingRef.current = false;
    setSelecting(null);
  }, []);

  /** 发起选择前的同步清屏；返回本次尝试的 token。 */
  const beginSelect = useCallback(
    (kind: 'tenant' | 'company' | 'clear') => {
      const token = ++selectTokenRef.current;
      switchingRef.current = true;
      invalidate();
      clearBusinessData();
      clearScope();
      setSelecting(kind);
      return token;
    },
    [clearBusinessData, clearScope, invalidate],
  );

  /** 只有仍是当前尝试时才解锁；被新尝试 / 清屏取代时保持新状态。 */
  const finishSelect = useCallback((token: number) => {
    if (token !== selectTokenRef.current) return;
    switchingRef.current = false;
    setSelecting(null);
  }, []);

  /** 会话未确认：作废选择、清屏，只留开发者登录入口；不复用任何旧上下文。 */
  const markSessionUnverified = useCallback(() => {
    lastSelectionIdRef.current = null;
    cancelSelect();
    invalidate();
    clearBusinessData();
    clearScope();
    setAuthProblem(new UnverifiedDeveloperSessionError());
  }, [cancelSelect, clearBusinessData, clearScope, invalidate]);

  /** 401 / 403：清掉全部旧数据并占位成登录 / 无权，绝不保留上一家公司内容。 */
  const failAuth = useCallback(
    (error: unknown) => {
      cancelSelect();
      invalidate();
      clearBusinessData();
      clearScope();
      lastSelectionIdRef.current = null;
      setAuthProblem(error);
      setTenants([]);
      setTenantsLoading(false);
      setTenantsError(null);
    },
    [cancelSelect, clearBusinessData, clearScope, invalidate],
  );

  const loadTenants = useCallback(async (manual = false) => {
    if (switchingRef.current) return;
    const epoch = ++epochRef.current;
    setTenantsLoading(true);
    setTenantsError(null);
    try {
      const data = await clientRef.current.listTenants(
        manual ? { interaction: 'manual' } : undefined,
      );
      if (epoch !== epochRef.current) return;
      setTenants(data.items);
      setTenantsLoading(false);
    } catch (error) {
      if (epoch !== epochRef.current) return;
      setTenantsLoading(false);
      if (isAuthError(error)) {
        failAuth(error);
        return;
      }
      setTenants([]);
      setTenantsError(error);
    }
  }, [failAuth]);

  const loadCompanies = useCallback(
    async (
      scope: { readonly tenantId: string; readonly selectionId: string },
      manual = false,
    ) => {
      if (switchingRef.current) return;
      const epoch = ++epochRef.current;
      setCompaniesLoading(true);
      setCompaniesError(null);
      try {
        const data = await clientRef.current.listCompanies(
          {
            tenantId: scope.tenantId,
            selectionId: scope.selectionId,
          },
          manual ? { interaction: 'manual' } : undefined,
        );
        if (epoch !== epochRef.current) return;
        setCompanies(data.items);
        setCompaniesLoading(false);
      } catch (error) {
        if (epoch !== epochRef.current) return;
        setCompaniesLoading(false);
        if (isAuthError(error)) {
          failAuth(error);
          return;
        }
        setCompanies([]);
        setCompaniesError(error);
      }
    },
    [failAuth],
  );

  const loadList = useCallback(
    async (
      scope: BusinessScope,
      targetTab: DeveloperBusinessTab,
      reset: boolean,
      after?: string,
      manual = false,
    ) => {
      const usable = usableCompanyScope(switchingRef.current, scope);
      if (usable === null) return;
      const epoch = epochRef.current;
      const local = ++listRef.current;
      if (reset) {
        setRows([]);
        setListState('loading');
        setListError(null);
        setHasMore(false);
      } else {
        setLoadingMore(true);
        setListError(null);
      }
      const query: DeveloperBusinessListQuery = {
        tenantId: usable.tenantId,
        companyId: usable.companyId,
        selectionId: usable.selectionId,
        limit: PAGE_SIZE,
        ...(after === undefined ? {} : { after }),
      };
      try {
        const options = manual ? { interaction: 'manual' as const } : undefined;
        const data =
          targetTab === 'sales'
            ? await clientRef.current.listSales(query, options)
            : targetTab === 'purchase'
              ? await clientRef.current.listPurchase(query, options)
              : await clientRef.current.listBatches(query, options);
        if (epoch !== epochRef.current || local !== listRef.current) return;
        const next = data.items.map(rowOf);
        setRows((previous) => {
          if (reset) return next;
          const seen = new Set(previous.map((row) => row.id));
          return [...previous, ...next.filter((row) => !seen.has(row.id))];
        });
        setListState('ready');
        // 契约只回 items、没有 nextCursor：用“本页满 limit”判断还能不能再翻一页。
        setHasMore(next.length === PAGE_SIZE);
        setLoadingMore(false);
      } catch (error) {
        if (epoch !== epochRef.current || local !== listRef.current) return;
        setLoadingMore(false);
        if (isAuthError(error)) {
          failAuth(error);
          return;
        }
        setListError(error);
        if (reset) {
          setRows([]);
          setListState('error');
        }
      }
    },
    [failAuth],
  );

  const loadDetail = useCallback(
    async (
      scope: BusinessScope,
      targetTab: DeveloperBusinessTab,
      id: string,
      manual = false,
    ) => {
      const usable = usableCompanyScope(switchingRef.current, scope);
      if (usable === null) return;
      const epoch = epochRef.current;
      const local = ++detailRef.current;
      setActiveId(id);
      setDetail(null);
      setDetailState('loading');
      setDetailError(null);
      const query = {
        tenantId: usable.tenantId,
        companyId: usable.companyId,
        selectionId: usable.selectionId,
      };
      const options = manual ? { interaction: 'manual' as const } : undefined;
      try {
        // 迟到响应已按 epoch / local 丢弃；返回 id 与请求不一致时也拒绝显示。
        if (targetTab === 'batches') {
          const data: DeveloperBusinessBatchDetail = await clientRef.current.getBatch(
            id,
            query,
            options,
          );
          if (epoch !== epochRef.current || local !== detailRef.current) return;
          if (!detailMatchesRequest(id, data)) throw new BusinessDetailMismatchError();
          setDetail({
            kind: 'batch',
            id: data.id,
            number: data.number,
            availableQty: data.availableQty,
            remainingQty: data.remainingQty,
          });
        } else {
          const data: DeveloperBusinessOrderDetail =
            targetTab === 'sales'
              ? await clientRef.current.getSale(id, query, options)
              : await clientRef.current.getPurchase(id, query, options);
          if (epoch !== epochRef.current || local !== detailRef.current) return;
          if (!detailMatchesRequest(id, data)) throw new BusinessDetailMismatchError();
          setDetail({
            kind: 'order',
            id: data.id,
            number: data.number,
            status: data.status,
            lines: data.lines.map((line) => ({ lineNo: line.lineNo, quantity: line.quantity })),
          });
        }
        setDetailState('ready');
      } catch (error) {
        if (epoch !== epochRef.current || local !== detailRef.current) return;
        setDetail(null);
        if (isAuthError(error)) {
          failAuth(error);
          return;
        }
        setDetailState('error');
        setDetailError(error);
      }
    },
    [failAuth],
  );

  const closeDetail = useCallback(() => {
    detailRef.current += 1;
    setDetail(null);
    setDetailState('idle');
    setDetailError(null);
    setActiveId(null);
  }, []);

  const channelRef = useRef<BroadcastChannel | null>(null);
  const broadcast = useCallback(() => {
    // 只发“选择变了”这一个信号：不带客户 / 公司 / selectionId / 任何 token。
    channelRef.current?.postMessage({ type: 'selection-changed' });
  }, []);

  const chooseTenant = useCallback(async () => {
    if (switchingRef.current) return;
    const tenant = tenants.find((item) => item.id === tenantDraft);
    if (tenant === undefined) return;
    // 服务端切换客户时要求带当前 selectionId；首次选择则省略。清屏后仍以它为准。
    const previousSelectionId = lastSelectionIdRef.current;
    const token = beginSelect('tenant');
    try {
      const result = await clientRef.current.selectTenant(
        {
          tenantId: tenant.id,
          ...(previousSelectionId === null ? {} : { selectionId: previousSelectionId }),
        },
        { interaction: 'manual' },
      );
      // 被更新的尝试 / 清屏取代：直接丢弃，不做任何收尾（新尝试自会收尾）。
      if (token !== selectTokenRef.current) return;
      if (result.tenantId !== tenant.id || result.companyId !== null) {
        // 服务端返回的范围与所选不一致：结束本次 pending 并保持清屏。
        cancelSelect();
        setSelectError(new Error('服务端返回的客户与所选客户不一致，请重试。'));
        return;
      }
      const next: BusinessScope = {
        tenantId: result.tenantId,
        tenantName: tenant.name,
        selectionId: result.selectionId,
        companyId: null,
        companyName: null,
      };
      lastSelectionIdRef.current = result.selectionId;
      selectionRef.current = next;
      setSelection(next);
      finishSelect(token);
      setNotice(`已选择客户「${tenant.name}」，请继续选择该客户内已授权的公司。`);
      broadcast();
      void loadCompanies(next, true);
    } catch (error) {
      if (token !== selectTokenRef.current) return;
      finishSelect(token);
      if (isAuthError(error)) {
        failAuth(error);
        return;
      }
      setSelectError(error);
    }
  }, [beginSelect, broadcast, cancelSelect, failAuth, finishSelect, loadCompanies, tenantDraft, tenants]);

  const chooseCompany = useCallback(async () => {
    if (switchingRef.current) return;
    const scope = selectionRef.current;
    const company = companies.find((item) => item.id === companyDraft);
    if (scope === null || company === undefined) return;
    const token = beginSelect('company');
    try {
      const result = await clientRef.current.selectCompany(
        {
          tenantId: scope.tenantId,
          companyId: company.id,
          selectionId: scope.selectionId,
        },
        { interaction: 'manual' },
      );
      if (token !== selectTokenRef.current) return;
      if (result.tenantId !== scope.tenantId || result.companyId !== company.id) {
        // 服务端范围与所选不一致同样结束本次尝试并保持清屏，不能回显上一家公司。
        cancelSelect();
        setSelectError(new Error('服务端返回的公司范围与所选不一致，请重试。'));
        return;
      }
      const next: BusinessScope = {
        ...scope,
        selectionId: result.selectionId,
        companyId: result.companyId,
        companyName: company.name,
      };
      lastSelectionIdRef.current = result.selectionId;
      selectionRef.current = next;
      setSelection(next);
      finishSelect(token);
      setNotice(`当前范围：客户「${scope.tenantName}」· 公司「${company.name}」。`);
      broadcast();
      void loadList(next, tabRef.current, true, undefined, true);
    } catch (error) {
      if (token !== selectTokenRef.current) return;
      finishSelect(token);
      if (isAuthError(error)) {
        failAuth(error);
        return;
      }
      // 提交失败保持清屏：不把上一家公司的业务区显示回来。
      setSelectError(error);
    }
  }, [beginSelect, broadcast, cancelSelect, companies, companyDraft, failAuth, finishSelect, loadList]);

  const clearSelection = useCallback(async () => {
    if (switchingRef.current) return;
    // beginSelect 会立刻清空 selectionRef，先取出本次要清除的服务端选择标识。
    const selectionId = selectionRef.current?.selectionId ?? lastSelectionIdRef.current;
    if (selectionId === null) return;
    const token = beginSelect('clear');
    try {
      await clientRef.current.clearSelection(
        { selectionId },
        { interaction: 'manual' },
      );
      if (token !== selectTokenRef.current) return;
      lastSelectionIdRef.current = null;
      finishSelect(token);
      setNotice('已清除当前客户与公司选择，服务端上的旧选择不再有效。');
      broadcast();
    } catch (error) {
      if (token !== selectTokenRef.current) return;
      finishSelect(token);
      if (isAuthError(error)) {
        failAuth(error);
        return;
      }
      // 清除失败也保持清屏：旧范围不能继续显示为“当前范围”。
      setSelectError(error);
    }
  }, [beginSelect, broadcast, failAuth, finishSelect]);

  const changeTab = useCallback(
    (value: string) => {
      // 选择提交在途时不允许改标签，也不允许拿旧 scope 发列表。
      if (switchingRef.current) return;
      if (!isTab(value) || value === tabRef.current) return;
      const scope = selectionRef.current;
      invalidate();
      clearBusinessData();
      setTab(value);
      tabRef.current = value;
      if (scope !== null && scope.companyId !== null) {
        void loadList(scope, value, true, undefined, true);
      }
    },
    [clearBusinessData, invalidate, loadList],
  );

  const refreshCurrent = useCallback(() => {
    if (switchingRef.current) return;
    const scope = selectionRef.current;
    if (scope === null || scope.companyId === null) return;
    invalidate();
    clearBusinessData();
    void loadList(scope, tabRef.current, true, undefined, true);
  }, [clearBusinessData, invalidate, loadList]);

  const loadMore = useCallback(() => {
    if (switchingRef.current) return;
    const scope = selectionRef.current;
    const last = rows[rows.length - 1];
    if (scope === null || scope.companyId === null || last === undefined || loadingMore) return;
    void loadList(scope, tabRef.current, false, last.id, true);
  }, [loadList, loadingMore, rows]);

  const openDetail = useCallback(
    (row: BusinessRow) => {
      if (switchingRef.current) return;
      const scope = selectionRef.current;
      if (scope === null || scope.companyId === null) return;
      void loadDetail(scope, tabRef.current, row.id, true);
    },
    [loadDetail],
  );

  const retryDetail = useCallback(() => {
    if (switchingRef.current) return;
    const scope = selectionRef.current;
    if (scope === null || scope.companyId === null || activeId === null) return;
    void loadDetail(scope, tabRef.current, activeId, true);
  }, [activeId, loadDetail]);

  const retryAll = useCallback(() => {
    // 先作废在途选择，旧尝试返回时既不能解锁也不能覆盖重试后的状态。
    cancelSelect();
    setAuthProblem(null);
    invalidate();
    clearBusinessData();
    clearScope();
    void loadTenants(true);
  }, [cancelSelect, clearBusinessData, clearScope, invalidate, loadTenants]);

  useEffect(() => {
    void loadTenants();
    return () => invalidate();
  }, [invalidate, loadTenants]);

  // 跨标签页：选择变化只广播信号；其他标签立刻清屏并重新读客户选项，不沿用旧公司内容。
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent) => {
      const payload: unknown = event.data;
      if (
        typeof payload !== 'object' ||
        payload === null ||
        (payload as { type?: unknown }).type !== 'selection-changed'
      ) {
        return;
      }
      // 其他标签已改选择：先作废本页在途选择与响应，再清屏重读客户选项。
      cancelSelect();
      invalidate();
      clearBusinessData();
      clearScope();
      setNotice('选择已在其他标签页变更，本页已清空旧范围；请重新选择客户和公司。');
      void loadTenants();
    };
    return () => {
      channel.close();
      channelRef.current = null;
    };
  }, [cancelSelect, clearBusinessData, clearScope, invalidate, loadTenants]);

  // 切后台 / BFCache：先作废在途响应并清掉旧详情；若选择当时仍在途，本次会话无法确认，
  // 不复用旧上下文，直接给开发者登录入口；恢复可见才按当前选择重新读取。
  useEffect(() => {
    let lastVisibility = document.visibilityState;
    const refreshVisibleScope = () => {
      const scope = selectionRef.current;
      if (scope !== null && scope.companyId !== null) {
        void loadList(scope, tabRef.current, true, undefined, false);
      } else if (scope !== null) {
        void loadCompanies(scope, false);
      } else {
        void loadTenants(false);
      }
    };
    /** 返回 true 表示在途选择已按“会话未确认”收尾，不再刷新。 */
    const suspend = (): boolean => {
      if (switchingRef.current) {
        markSessionUnverified();
        return true;
      }
      invalidate();
      clearBusinessData();
      return false;
    };
    const onVisibilityChange = () => {
      const next = document.visibilityState;
      if (next === lastVisibility) return;
      lastVisibility = next;
      const unverified = suspend();
      if (next === 'visible' && !unverified) refreshVisibleScope();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const unverified = suspend();
      if (!unverified) refreshVisibleScope();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [clearBusinessData, invalidate, loadCompanies, loadList, loadTenants, markSessionUnverified]);

  const tenantsView = tenantsError === null ? null : describeBusinessError(tenantsError);
  const companiesView = companiesError === null ? null : describeBusinessError(companiesError);
  const selectView = selectError === null ? null : describeBusinessError(selectError);
  const listView = listError === null ? null : describeBusinessError(listError);
  const detailView = detailError === null ? null : describeBusinessError(detailError);
  const authView = authProblem === null ? null : describeBusinessError(authProblem);

  const columns: readonly Column<BusinessRow>[] =
    tab === 'batches'
      ? [
          { key: 'number', title: '批次号', mono: true, render: (row) => row.number },
          {
            key: 'availableQty',
            title: '可用数量',
            mono: true,
            align: 'right',
            render: (row) => row.availableQty ?? '—',
          },
        ]
      : [
          { key: 'number', title: '单号', mono: true, render: (row) => row.number },
          {
            key: 'status',
            title: '状态',
            render: (row) => <Status kind="idle">{row.status ?? '—'}</Status>,
          },
        ];

  const listDataState: 'filled' | 'empty' | 'loading' | 'error' =
    rows.length > 0
      ? 'filled'
      : listState === 'loading'
        ? 'loading'
        : listState === 'error'
          ? 'error'
          : 'empty';

  // 选择提交期间一律不渲染业务区：旧公司内容不能在选择未确认时留在页面上。
  const hasCompany =
    selecting === null &&
    selection !== null &&
    selection.companyId !== null &&
    selection.companyName !== null;

  if (logoutStatus !== 'idle') {
    return (
      <DeveloperLogoutScreen
        status={logoutStatus}
        message={logoutError}
        onRetry={retryLogout}
      />
    );
  }

  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          <DeveloperNav
            identity={identityQuery.isSuccess ? identityQuery.data : null}
            current="business"
            onLogout={logout}
            loggingOut={false}
          />
          <PageHeader
            title="开发者业务只读"
              />

          {authView !== null ? (
            <Card>
              <ErrorState title={authView.title} desc={authView.desc} />
              <div className="toolbar">
                <Button variant="pri" onClick={goDeveloperLogin}>
                  去开发者登录
                </Button>
                <Button variant="sm" onClick={retryAll}>
                  重新检查
                </Button>
              </div>
            </Card>
          ) : (
            <>
              {notice !== null && <Alert kind="ok">{notice}</Alert>}
              {selectView !== null && (
                <Alert kind="bad">
                  <div>{selectView.title}</div>
                  <div className="muted">{selectView.desc}</div>
                </Alert>
              )}

              <Card>
                <CardHeader
                  title="1. 选择客户"
                  hint={tenantsLoading ? '读取中…' : tenants.length > 0 ? `共 ${tenants.length} 户` : undefined}
                />
                {tenantsLoading ? (
                  <LoadingState rows={3} />
                ) : tenantsView !== null ? (
                  <ErrorState
                    title="客户选项加载失败"
                    desc={tenantsView.desc}
                    onRetry={() => void loadTenants(true)}
                  />
                ) : tenants.length === 0 ? (
                  <EmptyState
                    title="没有可查看的客户"
                    desc="当前开发者账号没有已授权的客户，或授权已撤回。"
                  />
                ) : (
                  <div className="toolbar">
                    <Field label="客户">
                      <Select
                        value={tenantDraft}
                        onChange={setTenantDraft}
                        options={[
                          { value: '', label: '请选择客户' },
                          ...tenants.map((tenant) => ({ value: tenant.id, label: tenant.name })),
                        ]}
                        disabled={selecting !== null}
                        ariaLabel="选择客户"
                      />
                    </Field>
                    <Button
                      variant="pri"
                      disabled={tenantDraft === '' || selecting !== null}
                      onClick={() => void chooseTenant()}
                    >
                      {selecting === 'tenant' ? '选择中…' : '选择客户'}
                    </Button>
                  </div>
                )}
              </Card>

              {selection !== null && (
                <Card>
                  <CardHeader title="2. 选择获准公司" hint={`客户：${selection.tenantName}`} />
                  {companiesLoading ? (
                    <LoadingState rows={3} />
                  ) : companiesView !== null ? (
                    <ErrorState
                      title="公司选项加载失败"
                      desc={companiesView.desc}
                      onRetry={() => void loadCompanies(selection, true)}
                    />
                  ) : companies.length === 0 ? (
                    <EmptyState
                      title="这家客户没有已授权公司"
                      desc="请联系平台负责人授予公司。"
                    />
                  ) : (
                    <div className="toolbar">
                      <Field label="公司">
                        <Select
                          value={companyDraft}
                          onChange={setCompanyDraft}
                          options={[
                            { value: '', label: '请选择公司' },
                            ...companies.map((company) => ({ value: company.id, label: company.name })),
                          ]}
                          disabled={selecting !== null}
                          ariaLabel="选择公司"
                        />
                      </Field>
                      <Button
                        variant="pri"
                        disabled={companyDraft === '' || selecting !== null}
                        onClick={() => void chooseCompany()}
                      >
                        {selecting === 'company' ? '选择中…' : '进入公司只读范围'}
                      </Button>
                    </div>
                  )}
                </Card>
              )}

              {hasCompany && selection !== null && (
                <Card>
                  <CardHeader title="当前范围" />
                  <p>
                    客户：<b>{selection.tenantName}</b> 公司：<b>{selection.companyName}</b>
                  </p>
                  <div className="toolbar">
                    <Button variant="sm" disabled={selecting !== null} onClick={refreshCurrent}>
                      刷新列表
                    </Button>
                    <Button
                      variant="sm"
                      disabled={selecting !== null}
                      onClick={() => void clearSelection()}
                    >
                      {selecting === 'clear' ? '清除中…' : '清除选择'}
                    </Button>
                  </div>
                </Card>
              )}

              {hasCompany && selection !== null && (
                <Card className="list-card" dataState={listDataState}>
                  <CardHeader
                    title="业务列表"
                    hint={`客户「${selection.tenantName}」· 公司「${selection.companyName}」· 只读`}
                  />
                  <div className="toolbar">
                    <Seg options={TABS} value={tab} onChange={changeTab} />
                        </div>

                  {listState === 'loading' ? (
                    <LoadingState />
                  ) : listState === 'error' ? (
                    <ErrorState
                      title="列表加载失败"
                      desc={listView?.desc ?? '请稍后重试。'}
                      onRetry={refreshCurrent}
                    />
                  ) : rows.length === 0 ? (
                    <EmptyState
                      title={`没有可查看的${TAB_TITLE[tab]}`}
                      desc="当前客户与公司在本类业务下没有可查看的记录。"
                    />
                  ) : (
                    <>
                      <Table
                        columns={columns}
                        rows={rows}
                        rowKey={(row) => row.id}
                        onRowClick={openDetail}
                      />
                      <TableFooter
                        left={`已显示 ${rows.length} 条`}
                        right={
                          hasMore ? (
                            <Button variant="sm" disabled={loadingMore} onClick={loadMore}>
                              {loadingMore ? '加载中…' : '加载更多'}
                            </Button>
                          ) : (
                            '没有更多'
                          )
                        }
                      />
                      {listError !== null && (
                        <Alert kind="bad">
                          <div>{listView?.desc ?? '加载更多失败，请重试。'}</div>
                          <Button variant="sm" disabled={loadingMore} onClick={loadMore}>
                            重试
                          </Button>
                        </Alert>
                      )}
                    </>
                  )}
                </Card>
              )}

              {activeId !== null && (
                <Card>
                  <CardHeader title={`${TAB_TITLE[tab]}详情`} />
                  {detailState === 'loading' ? (
                    <LoadingState rows={3} />
                  ) : detailState === 'error' ? (
                    <ErrorState
                      title="详情加载失败"
                      desc={detailView?.desc ?? '请稍后重试。'}
                      onRetry={retryDetail}
                    />
                  ) : detail === null ? null : detail.kind === 'batch' ? (
                    <section>
                      <p>
                        批次号：<Mono>{detail.number}</Mono>
                      </p>
                      <p>
                        可用数量：<Mono>{detail.availableQty}</Mono>
                      </p>
                      <p>
                        剩余数量：<Mono>{detail.remainingQty}</Mono>
                      </p>
                    </section>
                  ) : (
                    <>
                      <p>
                        单号：<Mono>{detail.number}</Mono> 状态：
                        <Status kind="idle">{detail.status}</Status>
                      </p>
                      <Table
                        columns={LINE_COLUMNS}
                        rows={detail.lines}
                        rowKey={(line) => String(line.lineNo)}
                      />
                    </>
                  )}
                  <div className="toolbar">
                    <Button variant="sm" onClick={closeDetail}>
                      关闭详情
                    </Button>
                  </div>
                </Card>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

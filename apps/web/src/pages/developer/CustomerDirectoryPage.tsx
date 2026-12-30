import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  CustomerEmployeeStatus,
  DeveloperCustomerCreateInput,
  DeveloperCustomerDirectoryPage,
  DeveloperCustomerDirectoryQuery,
  DeveloperCustomerEmployee,
  DeveloperCustomerEmployeeCreateInput,
  DeveloperCustomerEmployeeListQuery,
  DeveloperCustomerEmployeeOptions,
  DeveloperCustomerEmployeePage,
  DeveloperCustomerOwner,
  DeveloperCustomerTenant,
  DeveloperEmployeeLoginStatus,
  DeveloperTenantSummary,
} from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import { createDeveloperCustomersApi, type DeveloperCustomersApi } from '../../api/developer-customers';
import { developerOpsApi } from '../../api/developer-ops';
import { PageHeader } from '../../components/PageHeader';
import {
  canIssueEmployeeTemporaryPassword,
  canReadEmployeeLogin,
} from '../../lib/developer-access';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  EmptyState,
  ErrorState,
  Field,
  FormGrid,
  Input,
  LoadingState,
  Modal,
  ModalActs,
  Search,
  Status,
  Table,
  TableFooter,
  type Column,
} from '../../ui';
import {
  EmployeeLoginRecordsDialog,
  EmployeePasswordDeliveryDialog,
  EmployeePasswordIssueConfirmDialog,
  type EmployeeLoginRecordsTarget,
  type EmployeePasswordDelivery,
} from './EmployeeOpsDialogs';
import { DeveloperLogoutScreen, DeveloperNav } from './DeveloperNav';
import { useDeveloperLogout } from './developer-session';
import {
  DeveloperStepUp,
  useDeveloperStepUp,
  type DeveloperSessionRecheckResult,
} from './DeveloperStepUp';
import {
  EMPLOYEE_OPS_PAGE_LIMIT,
  bumpEmployeeVersionInInfiniteData,
  buildEmployeeLoginStatusIndex,
  canIssueEmployeePasswordForTarget,
  describeEmployeeLoginReadFailure,
  describeEmployeePasswordIssueError,
  lastSeenText,
  lastSuccessfulLoginText,
  matchEmployeeLoginStatus,
  passwordExpiresText,
  passwordStateLabel,
  passwordStateTone,
  successfulLoginText,
  validateIssuedEmployeePassword,
  type EmployeeOpsProblemView,
  type EmployeePasswordIssueTarget,
} from './developer-employee-ops';
import './CustomerDirectoryPage.css';

/**
 * #600 F2：轻单客户账号只读目录（/developer/customers）。
 *
 * - 独立开发者会话（F1 client 直连真实端点），不挂在检查员工会话的 _app 下；
 * - 401 → 明示需要登录开发者后台，403 → 明示未获查看权限，都不回退假数据；
 * - 只读：不画新建 / 停用 / 代登录等未交付按钮；
 * - 切换客户时员工查询 key 含 tenantId，加载中不显示上一户结果；
 * - 目录与员工都按游标分页（“加载更多”），员工结果不静默截断；
 * - 布局：桌面左名册 340px + 右详情；手机先列表、点开详情可返回（列表搜索与滚动位置由
 *   state 保留）。名册不用宽表，窄屏不横向拖动；主账号与员工分两段，整户状态与个人状态分开。
 *
 * 个人账号启停（本单）：
 * - 只认**独立开发者会话** `GET /developer/auth/me` 的 `developer_customer_accounts.update`，
 *   不读员工 `/auth/me`、不做默认授权；
 * - 确认弹窗写清客户名 + 员工名 + 影响范围；停用提示会话退出，恢复提示需重新登录；
 * - PATCH 带当前员工 version 的强 `If-Match`，不做乐观更新；成功刷新目录与员工；
 * - 409 / 428 提示刷新；401 / 403 清掉旧数据、不再显示客户名与手机号。
 */

export interface CustomerDirectoryPageProps {
  readonly api?: DeveloperCustomersApi;
  /** 预览/测试用：初始选中的客户；不传则默认未选中。 */
  readonly initialTenantId?: string;
}

export const customerDirectoryKeys = {
  identity: ['developer-customer-accounts', 'me'] as const,
  customers: (keyword: string) => ['developer-customer-accounts', 'customers', keyword] as const,
  employees: (tenantId: string, keyword: string) =>
    ['developer-customer-accounts', 'employees', tenantId, keyword] as const,
  employeeOptions: (tenantId: string) => ['developer-customer-accounts', 'employee-options', tenantId] as const,
  employeeLoginStatuses: (identityId: string, tenantId: string, keyword: string) =>
    ['developer-customer-accounts', 'employee-login-statuses', identityId, tenantId, keyword] as const,
  employeeLoginRecords: (identityId: string, tenantId: string, employeeId: string) =>
    ['developer-customer-accounts', 'employee-login-records', identityId, tenantId, employeeId] as const,
};

function queryWillFetch(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  enabled: boolean,
  staleTime: number,
): boolean {
  if (!enabled) return false;
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (query?.state.fetchStatus === 'fetching') return false;
  if (!query || query.state.data === undefined) return true;
  return query.isStaleByTime(staleTime);
}

/**
 * 仅用于前台显式点击触发的单次 query.refetch/fetchNextPage：
 * queryFn 会在同步启动阶段读取并清除对应 ref；如果本次调用未真正启动查询（被取消/暂停），
 * 立即清除标记，绝不把 manual 信号留给下一次自动请求。
 */
function runManualRequest<T>(
  ref: { current: boolean },
  start: () => Promise<T>,
): Promise<T> {
  ref.current = true;
  try {
    const promise = start();
    if (ref.current) ref.current = false;
    return promise;
  } catch (error) {
    ref.current = false;
    throw error;
  }
}

export type CustomerErrorView = {
  readonly title: string;
  readonly desc: string;
  readonly kind: 'login' | 'forbidden' | 'generic';
};

/** 401/403 的文案必须是“开发者后台”语义，绝不引导员工登录。 */
export function describeCustomerDirectoryError(error: unknown): CustomerErrorView {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return { title: '需要登录开发者后台', desc: '当前没有有效的开发者会话，请先登录开发者后台再打开本页。', kind: 'login' };
    }
    if (error.status === 403) {
      return { title: '未获查看权限', desc: '当前开发者账号没有查看轻单客户账号的授权，请联系平台负责人授予。', kind: 'forbidden' };
    }
    if (error.status === 0) {
      return { title: '无法连接服务', desc: error.message, kind: 'generic' };
    }
  }
  return { title: '数据加载失败', desc: '请稍后重试。', kind: 'generic' };
}

/**
 * 只有独立开发者会话被**显式授予** `developer_customer_accounts.update` 才允许显示启停操作。
 * 不读员工 `/auth/me`、不按职位推断、也不因 read 授权顺带给出写权限。
 */
export function allowsEmployeeStatusUpdate(scopes: readonly string[] | undefined): boolean {
  return scopes?.includes('developer_customer_accounts.update') === true;
}

/** 新建员工同样只认独立开发者会话的显式 `developer_customer_accounts.create`。 */
export function allowsEmployeeCreate(scopes: readonly string[] | undefined): boolean {
  return scopes?.includes('developer_customer_accounts.create') === true;
}

/** 整户开户只认 `developer_tenants.create`，与员工管理 create 分离。 */
export function allowsTenantCreate(scopes: readonly string[] | undefined): boolean {
  return scopes?.includes('developer_tenants.create') === true;
}

/** 整户状态只认 `developer_tenants.update`，不与员工管理 update/read 混用。 */
export function allowsTenantUpdate(scopes: readonly string[] | undefined): boolean {
  return scopes?.includes('developer_tenants.update') === true;
}

export type TenantDraft = {
  /** 客户姓名：同时作为首位主账号姓名（用户拍板只填一次）。 */
  readonly name: string;
  readonly companyName: string;
  readonly phone: string;
};

export const EMPTY_TENANT_DRAFT: TenantDraft = { name: '', companyName: '', phone: '' };

/** 前端必填校验；格式/唯一性仍由契约与后端兜底。 */
/** 改名输入：只改姓名，不去动手机号/权限/主账号归属。 */
export function validateRenameName(name: string): string | null {
  if (name.trim() === '') return '请填写姓名';
  if (name.trim().length > 64) return '姓名不能超过 64 个字';
  return null;
}

/** 异步响应回来时客户是否仍是操作目标；切换后不提示成功、不刷新别户。 */
export function renameTargetMatches(currentTenantId: string | null, targetTenantId: string): boolean {
  return currentTenantId === targetTenantId;
}

export function describeRenameError(error: unknown): EmployeeStatusProblem {
  if (error instanceof ApiError) {
    const reason = (error.details as { reason?: unknown } | null)?.reason;
    if (
      error.code === 'STATE_CONFLICT' &&
      (reason === 'PRIMARY_OWNER_MISSING' ||
        reason === 'PRIMARY_OWNER_CHANGED' ||
        reason === 'PRIMARY_OWNER_AMBIGUOUS')
    ) {
      return {
        kind: 'generic',
        title: '无法确认开户时的首位主账号',
        desc: '本次未修改。请由运维核对开户时的首位主账号后再试。',
      };
    }
    if (error.status === 409 || error.status === 428 || error.code === 'VERSION_CONFLICT') {
      return { kind: 'conflict', title: '姓名已被其他人修改', desc: '这条记录刚被改过，请刷新后再改。' };
    }
    if (error.status === 404) {
      return { kind: 'generic', title: '记录不存在', desc: '客户或员工可能已被删除，请刷新目录。' };
    }
    if (error.status === 401 || error.status === 403) {
      const view = describeCustomerDirectoryError(error);
      return { kind: 'blocked', title: view.title, desc: view.desc };
    }
  }
  return { kind: 'generic', title: '改名失败', desc: '请稍后重试。' };
}

export function validateTenantDraft(draft: TenantDraft): string | null {  if (draft.name.trim() === '') return '请填写客户姓名';
  if (draft.name.trim().length > 64) return '客户姓名不能超过 64 个字';
  if (draft.companyName.trim() === '') return '请填写公司名称';
  if (draft.companyName.trim().length > 64) return '公司名称不能超过 64 个字';
  if (!/^1[0-9]{10}$/.test(draft.phone)) return '手机号必须是 11 位数字、以 1 开头';
  return null;
}

/** 只填一次姓名：去空白后同值传给契约的 name 与 ownerName；公司名独立。 */
export function tenantDraftPayload(draft: TenantDraft): DeveloperCustomerCreateInput {
  const name = draft.name.trim();
  return {
    name,
    ownerName: name,
    companyName: draft.companyName.trim(),
    phone: draft.phone,
  };
}

/** 开户表单三个输入框：客户姓名 / 公司名称 / 手机号（不再有第二个姓名）。 */
export function TenantCreateFormFields(input: {
  readonly draft: TenantDraft;
  readonly onChange: (patch: Partial<TenantDraft>) => void;
  readonly disabled?: boolean;
}) {
  return (
    <FormGrid>
      <Field label="客户姓名" required>
        <Input
          value={input.draft.name}
          onChange={(v) => input.onChange({ name: v })}
          placeholder="1-64 字"
          disabled={input.disabled}
        />
      </Field>
      <Field label="公司名称" required>
        <Input
          value={input.draft.companyName}
          onChange={(v) => input.onChange({ companyName: v })}
          placeholder="1-64 字"
          disabled={input.disabled}
        />
      </Field>
      <Field label="手机号" required>
        <Input
          value={input.draft.phone}
          onChange={(v) => input.onChange({ phone: v })}
          placeholder="11 位手机号"
          disabled={input.disabled}
        />
      </Field>
    </FormGrid>
  );
}

export type TenantStatusChange = {
  readonly nextStatus: DeveloperCustomerTenant['status'];
  readonly title: string;
  readonly subtitle: string;
  readonly impact: string;
  readonly confirmLabel: string;
};

/** 整户确认文案：客户名 + 后端真实人数（总/在职/单停），明确不改个人状态。 */
export function describeTenantStatusChange(
  name: string,
  status: DeveloperCustomerTenant['status'],
  summary: { totalEmployees: number; activeEmployees: number; disabledEmployees: number },
): TenantStatusChange {
  const disabling = status === '启用';
  return {
    nextStatus: disabling ? '停用' : '启用',
    title: disabling ? '整户停用客户' : '恢复整户客户',
    subtitle: `客户：${name} · 总 ${summary.totalEmployees} 人（在职 ${summary.activeEmployees}，原已单停 ${summary.disabledEmployees}）`,
    impact: disabling
      ? '停用后该户所有人无法访问轻单，数据不会删除；员工个人状态与岗位均不改变，旧会话、令牌与未消费验证码全部撤销。'
      : '恢复后仅原在职员工可重新登录，原已单停员工仍不能登录；不会复活旧凭证，也不改变任何人的个人状态。',
    confirmLabel: disabling ? '确认整户停用' : '确认整户恢复',
  };
}

/** 整户失败处置：409/428 刷新后由用户重试；401/403 清缓存；501 表示专用写通道未配置。 */
export function describeTenantStatusError(error: unknown): EmployeeStatusProblem {
  if (error instanceof ApiError) {
    if (error.status === 409 || error.status === 428 || error.code === 'VERSION_CONFLICT') {
      return { kind: 'conflict', title: '整户状态已变化', desc: '这家客户的状态刚被改过，请刷新人数与状态后再操作。' };
    }
    if (error.status === 401 || error.status === 403) {
      const view = describeCustomerDirectoryError(error);
      return { kind: 'blocked', title: view.title, desc: view.desc };
    }
    if (error.code === 'NOT_IMPLEMENTED') {
      return { kind: 'generic', title: '整户写通道未配置', desc: '当前环境未配置专用写通道，暂不能开户或变更整户状态。' };
    }
  }
  return { kind: 'generic', title: '整户操作失败', desc: '请稍后重试。' };
}

/** 整户统计的缓存根/单户 key：写操作后必须刷新它，确认框打开时也要主动重取。 */
export const TENANT_SUMMARY_ROOT = ['developer-customer-accounts', 'tenant-summary'] as const;
export function tenantSummaryKey(tenantId: string): readonly unknown[] {
  return [...TENANT_SUMMARY_ROOT, tenantId];
}

export type TenantConfirmGate = {
  readonly disabled: boolean;
  readonly label: string;
  readonly reason: string | null;
};

/**
 * 「整户停用/恢复」按钮与确认框的可用性：
 * 人数正在重取、读取失败、或已有提交在途时都不可提交；成功提交后重新打开必须等新人数。
 */
export function describeTenantConfirmGate(input: {
  readonly summaryStatus: 'loading' | 'error' | 'success';
  readonly opening: boolean;
  readonly mutationPending: boolean;
}): TenantConfirmGate {
  if (input.mutationPending) return { disabled: true, label: '提交中…', reason: null };
  if (input.opening) return { disabled: true, label: '读取人数…', reason: null };
  if (input.summaryStatus === 'loading') return { disabled: true, label: '读取人数…', reason: null };
  if (input.summaryStatus === 'error') {
    return { disabled: true, label: '人数读取失败', reason: '人数读取失败，暂不能变更整户状态。' };
  }
  return { disabled: false, label: '整户状态', reason: null };
}

export type TenantConfirmResolution = {
  readonly ok: boolean;
  readonly problem: EmployeeStatusProblem | null;
  readonly summary: DeveloperTenantSummary | null;
};

/**
 * 延迟响应下的错户门禁：等待人数期间用户可能切到乙户或返回列表。
 * 只有「点的是当前户 + 请求成功 + 无 error + 返回数据 tenantId 与点击目标一致」才允许打开确认框；
 * 切换导致失效时静默放弃（不弹错户确认），读取失败则明确报错。
 */
export function resolveTenantConfirm(input: {
  readonly clickedTenantId: string;
  readonly currentTenantId: string | null;
  readonly result: { readonly isSuccess: boolean; readonly error: unknown; readonly data?: DeveloperTenantSummary };
}): TenantConfirmResolution {
  if (input.currentTenantId !== input.clickedTenantId) {
    return { ok: false, problem: null, summary: null };
  }
  if (!input.result.isSuccess || input.result.error != null || input.result.data === undefined) {
    return { ok: false, problem: describeTenantStatusError(input.result.error), summary: null };
  }
  if (input.result.data.tenantId !== input.clickedTenantId) {
    return {
      ok: false,
      problem: { kind: 'conflict', title: '客户已切换', desc: '人数返回的不是当前客户，请重新打开后再操作。' },
      summary: null,
    };
  }
  return { ok: true, problem: null, summary: input.result.data };
}

/** 提交前再核对：未提交框与 mutation 都必须仍指向当前客户且同一户统计。 */
export function tenantSubmitTargetMatches(
  pendingTenantId: string,
  currentTenantId: string | null,
  summaryTenantId: string,
): boolean {
  return pendingTenantId === currentTenantId && summaryTenantId === pendingTenantId;
}

export function describeCustomerCreateError(error: unknown): EmployeeStatusProblem {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return { kind: 'conflict', title: '手机号已被占用', desc: '这个手机号已有账号，请换一个号码；不会自动换绑。' };
    }
    if (error.status === 401 || error.status === 403) {
      const view = describeCustomerDirectoryError(error);
      return { kind: 'blocked', title: view.title, desc: view.desc };
    }
    if (error.code === 'NOT_IMPLEMENTED') {
      return { kind: 'generic', title: '开户通道未配置', desc: '当前环境未配置专用写通道，暂不能新开客户。' };
    }
    if (error.status === 422) {
      return { kind: 'generic', title: '提交内容不合法', desc: '请检查客户名、公司名、姓名与手机号。' };
    }
  }
  return { kind: 'generic', title: '新开客户失败', desc: '请稍后重试。' };
}

export type EmployeeStatusChange = {
  readonly nextStatus: CustomerEmployeeStatus;
  readonly title: string;
  readonly subtitle: string;
  readonly impact: string;
  readonly confirmLabel: string;
};

/** 确认弹窗文案：客户名 + 员工名 + 只影响这一名员工的说明。 */
export function describeEmployeeStatusChange(input: {
  readonly tenantName: string;
  readonly employeeName: string;
  readonly currentStatus: CustomerEmployeeStatus;
}): EmployeeStatusChange {
  const disabling = input.currentStatus === '在职';
  return {
    nextStatus: disabling ? '停用' : '在职',
    title: disabling ? '停用员工账号' : '恢复员工账号',
    subtitle: `客户：${input.tenantName} · 员工：${input.employeeName}`,
    impact: disabling
      ? '停用后该员工将无法登录轻单，已经登录的会话会退出。只影响这一名员工，其他员工与整户状态不变。'
      : '恢复后该员工之前登录的会话不会自动恢复，需要重新登录才能继续使用。只影响这一名员工，其他员工与整户状态不变。',
    confirmLabel: disabling ? '确认停用' : '确认恢复',
  };
}

export type EmployeeStatusProblem = {
  readonly kind: 'conflict' | 'blocked' | 'generic';
  readonly title: string;
  readonly desc: string;
};

/** 写失败的处置口径：版本冲突要刷新；401/403 按会话问题处理且不再展示旧数据。 */
export function describeEmployeeStatusError(error: unknown): EmployeeStatusProblem {
  if (error instanceof ApiError) {
    if (error.status === 409 || error.status === 428 || error.code === 'VERSION_CONFLICT') {
      return {
        kind: 'conflict',
        title: '状态已被其他人修改',
        desc: '这名员工的状态在别处改过了，请刷新后再操作。',
      };
    }
    if (error.status === 401 || error.status === 403) {
      const view = describeCustomerDirectoryError(error);
      return { kind: 'blocked', title: view.title, desc: view.desc };
    }
    if (error.status === 0) {
      return { kind: 'generic', title: '提交失败', desc: error.message };
    }
  }
  return { kind: 'generic', title: '提交失败', desc: '请稍后重试。' };
}

/**
 * 新建员工表单草稿：只含契约允许的四个字段，不带工号 / isOwner / 权限 / tenantId。
 * 公司、岗位候选一律来自 `GET …/employee-options`，页面不写死任何 UUID。
 */
export type EmployeeDraft = {
  readonly name: string;
  readonly phone: string;
  readonly companyIds: readonly string[];
  readonly positionIds: readonly string[];
};

export const EMPTY_EMPLOYEE_DRAFT: EmployeeDraft = {
  name: '',
  phone: '',
  companyIds: [],
  positionIds: [],
};

export function toggleId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((current) => current !== id) : [...ids, id];
}

/** 前端只做“点提交前”的必填校验；真正的规则仍由后端 `.strict()` 契约兜底。 */
export function validateEmployeeDraft(draft: EmployeeDraft): string | null {
  if (draft.name.trim() === '') return '请填写员工姓名';
  if (draft.name.trim().length > 64) return '姓名不能超过 64 个字';
  if (!/^1[0-9]{10}$/.test(draft.phone.trim())) return '手机号应为 11 位数字（以 1 开头）';
  if (draft.companyIds.length === 0) return '至少选择一家公司';
  if (draft.positionIds.length === 0) return '至少选择一个岗位';
  return null;
}

export function employeeDraftPayload(draft: EmployeeDraft): DeveloperCustomerEmployeeCreateInput {
  return {
    name: draft.name.trim(),
    phone: draft.phone.trim(),
    companyIds: [...draft.companyIds],
    positionIds: [...draft.positionIds],
  };
}

/** 新建失败的处置：候选失效要刷新，会话/权限问题按 blocked 处理，绝不在本地假装成功。 */
export function describeEmployeeCreateError(error: unknown): EmployeeStatusProblem {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      const view = describeCustomerDirectoryError(error);
      return { kind: 'blocked', title: view.title, desc: view.desc };
    }
    if (error.status === 404) {
      return {
        kind: 'conflict',
        title: '候选已失效',
        desc: '这家客户或其中的公司、岗位已被改动，请刷新候选后再提交。',
      };
    }
    if (error.status === 409 || error.status === 428) {
      return {
        kind: 'conflict',
        title: '数据已变化',
        desc: '这家客户的状态刚被改过，请刷新后再提交。',
      };
    }
    if (error.status === 422) {
      return { kind: 'generic', title: '提交内容不合法', desc: '请检查姓名、手机号与所选公司、岗位。' };
    }
  }
  return { kind: 'generic', title: '新建失败', desc: '请稍后重试。' };
}

/** 分页合并按 id 去重，防止“加载更多”重复追加（员工结果不得静默截断/重复）。 */
export function mergePage<T extends { readonly id?: string; readonly tenantId?: string }>(
  previous: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  const seen = new Set(previous.map(keyOf));
  return [...previous, ...next.filter((item) => !seen.has(keyOf(item)))];
}

export function ownersLabel(owners: readonly DeveloperCustomerOwner[]): string {
  return owners.length === 0 ? '未设置主账号' : owners.map((owner) => owner.name).join('、');
}

/** 名册行的主账号摘要：0 户写“未设置主账号”，多户给人数，不在窄栏里堆名字。 */
export function ownersSummary(owners: readonly DeveloperCustomerOwner[]): string {
  return owners.length === 0 ? '未设置主账号' : `主账号 ${owners.length} 人`;
}

function TenantStatus({ status }: { readonly status: DeveloperCustomerTenant['status'] }) {
  return (
    <span aria-label={`整户状态 ${status}`}>
      <Status kind={status === '启用' ? 'ok' : 'cancel'}>{status}</Status>
    </span>
  );
}

type EmployeeLoginViewPhase = 'loading' | 'error' | 'ready';

function employeeColumns(input: {
  readonly canUpdate: boolean;
  readonly canReadLogin: boolean;
  readonly canIssuePassword: boolean;
  readonly canIssueForEmployee: (employee: DeveloperCustomerEmployee) => boolean;
  readonly loginStatusPhase: EmployeeLoginViewPhase;
  readonly getLoginStatus: (employee: DeveloperCustomerEmployee) => DeveloperEmployeeLoginStatus | null;
  readonly onAction: (employee: DeveloperCustomerEmployee) => void;
  readonly onRename: (employee: DeveloperCustomerEmployee) => void;
  readonly onOpenRecords: (employee: DeveloperCustomerEmployee) => void;
  readonly onIssuePassword: (employee: DeveloperCustomerEmployee) => void;
}): readonly Column<DeveloperCustomerEmployee>[] {
  const columns: Column<DeveloperCustomerEmployee>[] = [
    { key: 'name', title: '员工', render: (e) => e.name },
    { key: 'phone', title: '手机号', mono: true, render: (e) => e.phoneMasked },
    {
      key: 'status',
      title: '个人状态',
      render: (e) => <Status kind={e.status === '在职' ? 'ok' : 'cancel'}>{e.status}</Status>,
    },
    { key: 'owner', title: '归属', render: (e) => (e.isOwner ? '主账号' : '员工') },
  ];
  if (input.canReadLogin) {
    const placeholder =
      input.loginStatusPhase === 'loading'
        ? '读取中…'
        : input.loginStatusPhase === 'error'
          ? '状态不可用'
          : '未知';
    const placeholderNode = <span className="dev-emp__muted">{placeholder}</span>;
    columns.push(
      {
        key: 'passwordState',
        title: '密码状态',
        render: (e) => {
          const status = input.getLoginStatus(e);
          if (!status) return placeholderNode;
          return (
            <Status kind={passwordStateTone(status.passwordState)}>
              {passwordStateLabel(status.passwordState)}
            </Status>
          );
        },
      },
      {
        key: 'passwordExpires',
        title: '到期时间',
        mono: true,
        render: (e) => {
          const status = input.getLoginStatus(e);
          return status ? passwordExpiresText(status) : placeholderNode;
        },
      },
      {
        key: 'hasSuccessfulLogin',
        title: '成功登录',
        render: (e) => {
          const status = input.getLoginStatus(e);
          return status ? successfulLoginText(status) : placeholderNode;
        },
      },
      {
        key: 'lastSuccessfulLogin',
        title: '最近成功登录',
        mono: true,
        render: (e) => {
          const status = input.getLoginStatus(e);
          return status ? lastSuccessfulLoginText(status) : placeholderNode;
        },
      },
      {
        key: 'lastSeen',
        title: '最近实际访问',
        mono: true,
        render: (e) => {
          const status = input.getLoginStatus(e);
          return status ? lastSeenText(status) : placeholderNode;
        },
      },
    );
  }
  if (input.canUpdate || input.canReadLogin || input.canIssuePassword) {
    columns.push({
      key: 'action',
      title: '操作',
      align: 'right',
      render: (e) => {
        const actions: ReactNode[] = [];
        if (input.canUpdate) {
          if (!e.isOwner) {
            actions.push(
              <Button key="rename" variant="sm" onClick={() => input.onRename(e)}>
                改名
              </Button>,
            );
          }
          actions.push(
            <Button key="status" variant="sm" onClick={() => input.onAction(e)}>
              {e.status === '在职' ? '停用' : '恢复'}
            </Button>,
          );
        }
        if (input.canReadLogin) {
          actions.push(
            <Button key="login-records" variant="sm" onClick={() => input.onOpenRecords(e)}>
              登录记录
            </Button>,
          );
        }
        if (input.canIssuePassword && input.canIssueForEmployee(e)) {
          actions.push(
            <Button key="issue-password" variant="sm" onClick={() => input.onIssuePassword(e)}>
              签发临时密码
            </Button>,
          );
        }
        return actions.length > 0 ? (
          <span className="dev-emp__row-actions">{actions}</span>
        ) : (
          <span className="dev-emp__muted">—</span>
        );
      },
    });
  }
  return columns;
}

function queryOf(keyword: string): DeveloperCustomerDirectoryQuery {
  return { keyword: keyword.trim() === '' ? undefined : keyword.trim(), limit: 20 };
}

function employeeQueryOf(keyword: string): DeveloperCustomerEmployeeListQuery {
  return { keyword: keyword.trim() === '' ? undefined : keyword.trim(), limit: 20 };
}

type PendingStatusChange = {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly employee: DeveloperCustomerEmployee;
};

interface EmployeeStatusMutationVars {
  readonly target: PendingStatusChange;
  readonly stepUpEpoch: number;
}

interface RenameCustomerTarget {
  readonly tenantId: string;
  readonly version: number;
  readonly name: string;
}

interface RenameEmployeeTarget {
  readonly tenantId: string;
  readonly employeeId: string;
  readonly version: number;
  readonly name: string;
}

interface RenameCustomerMutationVars {
  readonly target: RenameCustomerTarget;
  readonly stepUpEpoch: number;
}

interface RenameEmployeeMutationVars {
  readonly target: RenameEmployeeTarget;
  readonly stepUpEpoch: number;
}

interface TenantStatusTarget {
  readonly name: string;
  readonly status: DeveloperCustomerTenant['status'];
  readonly summary: DeveloperTenantSummary;
}

interface TenantStatusMutationVars {
  readonly target: TenantStatusTarget;
  readonly stepUpEpoch: number;
}

interface EmployeeCreateMutationVars {
  readonly tenantId: string;
  readonly body: DeveloperCustomerEmployeeCreateInput;
  readonly stepUpEpoch: number;
}

interface TenantCreateMutationVars {
  readonly body: DeveloperCustomerCreateInput;
  readonly stepUpEpoch: number;
}

export function CustomerDirectoryPage({ api = createDeveloperCustomersApi(), initialTenantId }: CustomerDirectoryPageProps) {
  const queryClient = useQueryClient();
  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout,
    retryLogout,
  } = useDeveloperLogout({ logoutFn: () => api.logout() });
  const [keyword, setKeyword] = useState('');
  const [employeeKeyword, setEmployeeKeyword] = useState('');
  const [tenantId, setTenantId] = useState<string | null>(initialTenantId ?? null);
  const [pending, setPending] = useState<PendingStatusChange | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<EmployeeStatusProblem | null>(null);
  const [creating, setCreating] = useState<{
    readonly tenantId: string;
    readonly tenantName: string;
    readonly draft: EmployeeDraft;
  } | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [createProblem, setCreateProblem] = useState<EmployeeStatusProblem | null>(null);
  const [tenantDraft, setTenantDraft] = useState<TenantDraft | null>(null);
  const [tenantDraftError, setTenantDraftError] = useState<string | null>(null);
  const [tenantCreateProblem, setTenantCreateProblem] = useState<EmployeeStatusProblem | null>(null);
  const [tenantPending, setTenantPending] = useState<{
    readonly name: string;
    readonly status: DeveloperCustomerTenant['status'];
    readonly summary: DeveloperTenantSummary;
  } | null>(null);
  const [tenantProblem, setTenantProblem] = useState<EmployeeStatusProblem | null>(null);
  const [tenantNotice, setTenantNotice] = useState<string | null>(null);
  const [tenantOpening, setTenantOpening] = useState(false);
  const [renameCustomer, setRenameCustomer] = useState<{
    readonly tenantId: string;
    readonly version: number;
    readonly name: string;
    readonly originalName: string;
    readonly ownerPhoneMasked: string | null;
  } | null>(null);
  const [renameEmployee, setRenameEmployee] = useState<{
    readonly tenantId: string;
    readonly employeeId: string;
    readonly version: number;
    readonly name: string;
    readonly originalName: string;
    readonly phoneMasked: string;
  } | null>(null);
  const [renameInputError, setRenameInputError] = useState<string | null>(null);
  const [renameProblem, setRenameProblem] = useState<EmployeeStatusProblem | null>(null);
  const [renameNotice, setRenameNotice] = useState<string | null>(null);
  const [recordsTarget, setRecordsTarget] = useState<EmployeeLoginRecordsTarget | null>(null);
  const [issueConfirm, setIssueConfirm] = useState<EmployeePasswordIssueTarget | null>(null);
  const [delivery, setDelivery] = useState<EmployeePasswordDelivery | null>(null);
  const [issuePending, setIssuePending] = useState(false);
  const [issueProblem, setIssueProblem] = useState<EmployeeOpsProblemView | null>(null);
  const issueInFlightRef = useRef(false);
  const issueEpochRef = useRef(0);
  const aliveRef = useRef(true);
  const customersManualRef = useRef(false);
  const employeesManualRef = useRef(false);
  const loginStatusesManualRef = useRef(false);
  const recordsManualRef = useRef(false);
  const optionsManualRef = useRef(false);
  const tenantSummaryManualRef = useRef(false);
  const employeeRowsRef = useRef<readonly DeveloperCustomerEmployee[]>([]);
  // 延迟响应期间用户可能切户；用 ref 读「此刻仍选中的客户」，不依赖闭包里的旧 selected。
  const currentTenantId = useRef<string | null>(tenantId);
  currentTenantId.current = tenantId;

  const identity = useQuery({
    queryKey: customerDirectoryKeys.identity,
    queryFn: () => api.getMe(),
    staleTime: 30_000,
    retry: false,
  });
  const identityId = identity.isSuccess ? identity.data.id : null;
  const scopes = identity.isSuccess ? identity.data.scopes : undefined;
  const identityIdRef = useRef<string | null>(null);
  identityIdRef.current = identityId;
  // 不默认授权：identity 还没回来或失败时不显示操作；只认显式 scope。
  const canUpdate = identity.isSuccess && allowsEmployeeStatusUpdate(scopes);
  const canCreate = identity.isSuccess && allowsEmployeeCreate(scopes);
  const canCreateTenant = identity.isSuccess && allowsTenantCreate(scopes);
  const canUpdateTenant = identity.isSuccess && allowsTenantUpdate(scopes);
  const canReadTenant = identity.isSuccess && scopes !== undefined && scopes.includes('developer_customer_accounts.read');
  const canReadLogin = identity.isSuccess && canReadEmployeeLogin(scopes);
  const canIssuePassword = identity.isSuccess && canIssueEmployeeTemporaryPassword(scopes);

  const clearWriteTransients = () => {
    recordsManualRef.current = false;
    optionsManualRef.current = false;
    setPending(null);
    setCreating(null);
    setTenantDraft(null);
    setTenantPending(null);
    setRenameCustomer(null);
    setRenameEmployee(null);
    setDraftError(null);
    setRenameInputError(null);
    setIssueConfirm(null);
    setDelivery(null);
    setIssuePending(false);
    setRecordsTarget(null);
    issueEpochRef.current += 1;
    issueInFlightRef.current = false;
  };

  const handleDirectorySessionInvalid = () => {
    clearWriteTransients();
    setRecordsTarget(null);
    setIssueProblem(null);
    setRenameProblem(null);
    setTenantProblem(null);
    setTenantNotice(null);
    setRenameNotice(null);
    setNotice(null);
    setProblem(null);
    setCreateProblem(null);
    setTenantCreateProblem(null);
    setDraftError(null);
    setRenameInputError(null);
    queryClient.clear();
    if (typeof window !== 'undefined') window.location.assign('/developer/login');
  };

  const recheckDirectorySession = async (): Promise<DeveloperSessionRecheckResult> => {
    try {
      const latest = await api.getMe();
      return latest.id === identityIdRef.current ? 'valid' : 'invalid';
    } catch (e) {
      return e instanceof ApiError && e.status === 401 ? 'invalid' : 'unknown';
    }
  };

  const stepUp = useDeveloperStepUp({
    onSessionInvalid: handleDirectorySessionInvalid,
    checkSession: recheckDirectorySession,
    treat422AsExternal: true,
  });

  const customers = useInfiniteQuery({
    queryKey: customerDirectoryKeys.customers(keyword),
    queryFn: ({ pageParam }) => {
      const manual = customersManualRef.current;
      customersManualRef.current = false;
      return api.listCustomers(
        { ...queryOf(keyword), cursor: pageParam },
        manual ? { interaction: 'manual' } : undefined,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: DeveloperCustomerDirectoryPage) => last.nextCursor ?? undefined,
    staleTime: 30_000,
  });
  const tenants = customers.data?.pages.flatMap((page) => page.items) ?? [];

  const employees = useInfiniteQuery({
    queryKey: customerDirectoryKeys.employees(tenantId ?? '', employeeKeyword),
    queryFn: ({ pageParam }) => {
      const manual = employeesManualRef.current;
      employeesManualRef.current = false;
      return api.listEmployees(
        tenantId!,
        { ...employeeQueryOf(employeeKeyword), cursor: pageParam },
        manual ? { interaction: 'manual' } : undefined,
      );
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: DeveloperCustomerEmployeePage) => last.nextCursor ?? undefined,
    staleTime: 30_000,
    enabled: tenantId !== null,
  });
  const employeeRows = tenantId === null ? [] : (employees.data?.pages.flatMap((page) => page.items) ?? []);
  employeeRowsRef.current = employeeRows;
  const selected = tenants.find((t) => t.tenantId === tenantId);

  const loginStatusKeyword = employeeKeyword.trim();
  const loginStatuses = useInfiniteQuery({
    queryKey: customerDirectoryKeys.employeeLoginStatuses(
      identityId ?? '',
      tenantId ?? '',
      loginStatusKeyword,
    ),
    queryFn: ({ pageParam }) =>
      {
        const manual = loginStatusesManualRef.current;
        loginStatusesManualRef.current = false;
        return developerOpsApi.listEmployeeLoginStatuses(
          tenantId!,
          {
            limit: EMPLOYEE_OPS_PAGE_LIMIT,
            keyword: loginStatusKeyword === '' ? undefined : loginStatusKeyword,
            cursor: pageParam,
          },
          manual ? { interaction: 'manual' } : undefined,
        );
      },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    enabled:
      identityId !== null &&
      tenantId !== null &&
      canReadLogin &&
      logoutStatus === 'idle' &&
      problem?.kind !== 'blocked',
  });
  const loginStatusError = loginStatuses.isError
    ? describeEmployeeLoginReadFailure(loginStatuses.error, 'statuses')
    : null;
  const loginStatusRows =
    loginStatusError === null && loginStatuses.data
      ? loginStatuses.data.pages.flatMap((page) => page.items)
      : [];
  const loginStatusIndex = buildEmployeeLoginStatusIndex(tenantId ?? '', loginStatusRows);
  const loginStatusPhase: EmployeeLoginViewPhase =
    loginStatusError !== null ? 'error' : loginStatuses.isSuccess ? 'ready' : 'loading';
  const getLoginStatus = (employee: DeveloperCustomerEmployee): DeveloperEmployeeLoginStatus | null =>
    tenantId === null ? null : matchEmployeeLoginStatus(loginStatusIndex, tenantId, employee);

  const recordsQuery = useQuery({
    queryKey: customerDirectoryKeys.employeeLoginRecords(
      recordsTarget?.identityId ?? '',
      recordsTarget?.tenantId ?? '',
      recordsTarget?.employeeId ?? '',
    ),
    queryFn: () =>
      {
        const manual = recordsManualRef.current;
        recordsManualRef.current = false;
        return developerOpsApi.listEmployeeLoginRecords(
          recordsTarget!.tenantId,
          recordsTarget!.employeeId,
          {
            limit: EMPLOYEE_OPS_PAGE_LIMIT,
          },
          manual ? { interaction: 'manual' } : undefined,
        );
      },
    enabled:
      recordsTarget !== null &&
      recordsTarget.identityId === identityId &&
      recordsTarget.tenantId === tenantId &&
      canReadLogin &&
      logoutStatus === 'idle' &&
      problem?.kind !== 'blocked',
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const recordsError = recordsQuery.isError
    ? describeEmployeeLoginReadFailure(recordsQuery.error, 'records')
    : null;

  const currentOpsContext = useRef<{
    identityId: string | null;
    tenantId: string | null;
    canIssuePassword: boolean;
  }>({ identityId: null, tenantId: null, canIssuePassword: false });
  currentOpsContext.current = { identityId, tenantId, canIssuePassword };
  const previousOpsContext = useRef<{
    identityId: string | null;
    tenantId: string | null;
    canReadLogin: boolean;
    canIssuePassword: boolean;
    logoutStatus: string;
  } | null>(null);

  const clearOpsTransient = () => {
    stepUp.reset();
    issueEpochRef.current += 1;
    issueInFlightRef.current = false;
    setIssuePending(false);
    setRecordsTarget(null);
    setIssueConfirm(null);
    setDelivery(null);
  };

  const handleOpsBlocked = (view: EmployeeOpsProblemView) => {
    clearOpsTransient();
    clearWriteTransients();
    setIssueProblem(null);
    setNotice(null);
    queryClient.removeQueries({ queryKey: ['developer-customer-accounts', 'employee-login-statuses'] });
    queryClient.removeQueries({ queryKey: ['developer-customer-accounts', 'employee-login-records'] });
    setProblem({ kind: 'blocked', title: view.title, desc: view.desc });
  };

  const refreshEmployeeOpsAll = async (manual = false) => {
    if (manual) {
      const tasks: Promise<unknown>[] = [
        runManualRequest(customersManualRef, () => customers.refetch()),
        runManualRequest(employeesManualRef, () => employees.refetch()),
      ];
      if (canReadLogin && tenantId !== null) {
        tasks.push(runManualRequest(loginStatusesManualRef, () => loginStatuses.refetch()));
      }
      if (recordsTarget !== null) {
        tasks.push(runManualRequest(recordsManualRef, () => recordsQuery.refetch()));
      }
      await Promise.allSettled(tasks);
      return;
    }
    const invalidations: Promise<unknown>[] = [
      queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
      queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
    ];
    if (canReadLogin) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: ['developer-customer-accounts', 'employee-login-statuses'],
        }),
      );
    }
    if (recordsTarget !== null) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: ['developer-customer-accounts', 'employee-login-records'],
        }),
      );
    }
    await Promise.allSettled(invalidations);
  };

  // StrictMode 开发模式会 setup → cleanup → setup；卸载时作废在途签发，迟到响应不得展示。
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      issueEpochRef.current += 1;
      issueInFlightRef.current = false;
    };
  }, []);

  // 页面离开（pagehide / 浏览器历史返回）销毁敏感临时状态并作废在途签发。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const destroyOnLeave = () => {
      stepUp.reset();
      clearWriteTransients();
      issueEpochRef.current += 1;
      issueInFlightRef.current = false;
      setIssuePending(false);
      setRecordsTarget(null);
      setIssueConfirm(null);
      setDelivery(null);
      setIssueProblem(null);
      setCreateProblem(null);
      setTenantCreateProblem(null);
      setRenameProblem(null);
      setTenantProblem(null);
    };
    window.addEventListener('pagehide', destroyOnLeave);
    window.addEventListener('popstate', destroyOnLeave);
    return () => {
      window.removeEventListener('pagehide', destroyOnLeave);
      window.removeEventListener('popstate', destroyOnLeave);
    };
  }, []);

  // 身份/客户/权限/退登变化时立即销毁旧的确认、交付与历史记录状态；旧请求全部作废。
  useEffect(() => {
    const previous = previousOpsContext.current;
    previousOpsContext.current = {
      identityId,
      tenantId,
      canReadLogin,
      canIssuePassword,
      logoutStatus,
    };
    if (previous !== null) {
      clearOpsTransient();
      setIssueProblem(null);
      if (
        previous.identityId !== identityId ||
        previous.tenantId !== tenantId ||
        (previous.logoutStatus === 'idle' && logoutStatus !== 'idle')
      ) {
        stepUp.reset();
        clearWriteTransients();
        setCreateProblem(null);
        setTenantCreateProblem(null);
        setRenameProblem(null);
        setRenameNotice(null);
        setTenantProblem(null);
        setDraftError(null);
        setRenameInputError(null);
      }
      const shouldClearReadCaches =
        (previous.tenantId !== null && previous.tenantId !== tenantId) ||
        (previous.identityId !== null && previous.identityId !== identityId) ||
        (previous.canReadLogin && !canReadLogin) ||
        (previous.logoutStatus === 'idle' && logoutStatus !== 'idle');
      if (shouldClearReadCaches) {
        queryClient.removeQueries({
          queryKey: ['developer-customer-accounts', 'employee-login-statuses'],
        });
        queryClient.removeQueries({
          queryKey: ['developer-customer-accounts', 'employee-login-records'],
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityId, tenantId, canReadLogin, canIssuePassword, logoutStatus]);

  // 关闭历史记录弹窗后移除对应缓存；弹窗打开期间由 key + 目标校验隔离串数据。
  useEffect(() => {
    if (recordsTarget === null) {
      queryClient.removeQueries({
        queryKey: ['developer-customer-accounts', 'employee-login-records'],
      });
    }
  }, [recordsTarget, queryClient]);

  // 登录状态/记录读取 401/403：清屏旧内容并停止继续查询；不自动重试。
  const blockedOpsError =
    (loginStatusError?.kind === 'blocked' ? loginStatusError : null) ??
    (recordsError?.kind === 'blocked' ? recordsError : null);
  useEffect(() => {
    if (blockedOpsError === null) return;
    handleOpsBlocked(blockedOpsError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockedOpsError?.title, blockedOpsError?.desc]);

  const statusMutation = useMutation({
    mutationFn: (vars: EmployeeStatusMutationVars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch) || currentTenantId.current !== vars.target.tenantId) {
        return Promise.reject(new Error('当前目标或会话已变化，请重新确认。'));
      }
      const input = stepUp.consume(vars.stepUpEpoch);
      if (!input) return Promise.reject(new Error('动态码确认已失效，请重新输入动态码。'));
      return api.setEmployeeStatus(
        vars.target.tenantId,
        vars.target.employee.id,
        { status: vars.target.employee.status === '在职' ? '停用' : '在职' },
        vars.target.employee.version,
        { totp: input.totp, signal: input.signal },
      );
    },
    retry: false,
    // 不做乐观更新：写成功后才关弹窗、刷新，失败一律按问题处理。
    onSuccess: async (updated, vars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) return;
      stepUp.reset();
      setPending(null);
      setProblem(null);
      setNotice(`已${updated.status === '停用' ? '停用' : '恢复'}「${updated.name}」，目录与员工状态已刷新。`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
        queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
        // 个人停用/恢复会改变整户统计（在职/单停人数），必须同步刷新，不能等用户刷新页面。
        queryClient.resetQueries({ queryKey: TENANT_SUMMARY_ROOT }),
      ]);
    },
    onError: async (error, vars) => {
      const outcome = await stepUp.handleFailure(vars.stepUpEpoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const next = describeEmployeeStatusError(error);
      setPending(null);
      setNotice(null);
      if (next.kind === 'blocked') {
        // 会话失效/无权限：清掉缓存，页面不再展示旧的客户名与手机号。
        clearWriteTransients();
        queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
      }
      if (next.kind === 'conflict') {
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
          queryClient.resetQueries({ queryKey: TENANT_SUMMARY_ROOT }),
        ]);
      }
      setProblem(next);
    },
    onSettled: (_data, _error, vars) => {
      if (vars) stepUp.end(vars.stepUpEpoch);
    },
  });

  const renameCustomerMutation = useMutation({
    mutationFn: (vars: RenameCustomerMutationVars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch) || !renameTargetMatches(currentTenantId.current, vars.target.tenantId)) {
        return Promise.reject(new Error('当前目标或会话已变化，请重新确认。'));
      }
      const input = stepUp.consume(vars.stepUpEpoch);
      if (!input) return Promise.reject(new Error('动态码确认已失效，请重新输入动态码。'));
      return api.renameCustomer(vars.target.tenantId, vars.target.name, vars.target.version, {
        totp: input.totp,
        signal: input.signal,
      });
    },
    retry: false,
    onSuccess: async (updated, vars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) return;
      stepUp.reset();
      const target = vars.target;
      setRenameCustomer(null);
      setRenameInputError(null);
      if (!target || updated.tenantId !== target.tenantId || !renameTargetMatches(currentTenantId.current, target.tenantId)) {
        return;
      }
      setRenameProblem(null);
      setRenameNotice(`客户姓名已改为「${updated.name}」，首位主账号姓名同步更新，公司名称不变。`);
      await Promise.all([
        queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
        queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
        queryClient.resetQueries({ queryKey: TENANT_SUMMARY_ROOT }),
      ]);
    },
    onError: async (error, vars) => {
      const outcome = await stepUp.handleFailure(vars.stepUpEpoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const next = describeRenameError(error);
      setRenameCustomer(null);
      setRenameNotice(null);
      if (next.kind === 'blocked') {
        clearWriteTransients();
        queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
      }
      if (next.kind === 'conflict') {
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
          queryClient.invalidateQueries({ queryKey: TENANT_SUMMARY_ROOT }),
        ]);
      }
      setRenameProblem(next);
    },
    onSettled: (_data, _error, vars) => {
      if (vars) stepUp.end(vars.stepUpEpoch);
    },
  });

  const renameEmployeeMutation = useMutation({
    mutationFn: (vars: RenameEmployeeMutationVars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch) || !renameTargetMatches(currentTenantId.current, vars.target.tenantId)) {
        return Promise.reject(new Error('当前目标或会话已变化，请重新确认。'));
      }
      const input = stepUp.consume(vars.stepUpEpoch);
      if (!input) return Promise.reject(new Error('动态码确认已失效，请重新输入动态码。'));
      return api.renameEmployee(
        vars.target.tenantId,
        vars.target.employeeId,
        vars.target.name,
        vars.target.version,
        { totp: input.totp, signal: input.signal },
      );
    },
    retry: false,
    onSuccess: async (updated, vars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) return;
      stepUp.reset();
      const target = vars.target;
      setRenameEmployee(null);
      setRenameInputError(null);
      if (
        !target ||
        updated.id !== target.employeeId ||
        updated.tenantId !== target.tenantId ||
        !renameTargetMatches(currentTenantId.current, target.tenantId)
      ) {
        return;
      }
      setRenameProblem(null);
      setRenameNotice(`员工姓名已改为「${updated.name}」。`);
      await Promise.all([
        queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
        queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
      ]);
    },
    onError: async (error, vars) => {
      const outcome = await stepUp.handleFailure(vars.stepUpEpoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const next = describeRenameError(error);
      setRenameEmployee(null);
      setRenameNotice(null);
      if (next.kind === 'blocked') {
        clearWriteTransients();
        queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
      }
      if (next.kind === 'conflict') {
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
          queryClient.invalidateQueries({ queryKey: TENANT_SUMMARY_ROOT }),
        ]);
      }
      setRenameProblem(next);
    },
    onSettled: (_data, _error, vars) => {
      if (vars) stepUp.end(vars.stepUpEpoch);
    },
  });

  // 候选只在弹窗打开时取：没有 create 授予就不该多打一次 create 授权端点。
  const options = useQuery({
    queryKey: customerDirectoryKeys.employeeOptions(creating?.tenantId ?? ''),
    queryFn: () => {
      const manual = optionsManualRef.current;
      optionsManualRef.current = false;
      return api.getEmployeeOptions(
        creating!.tenantId,
        manual ? { interaction: 'manual' } : undefined,
      );
    },
    enabled: creating !== null && canCreate,
    staleTime: 0,
    retry: false,
  });
  const companies = options.data?.companies ?? [];
  const positions = options.data?.positions ?? [];
  const optionsUnavailable =
    options.isSuccess && (companies.length === 0 || positions.length === 0);
  const optionsBlocked = optionsUnavailable
    ? companies.length === 0
      ? '该客户还没有启用中的公司，暂时不能新建员工。'
      : '该客户还没有启用中的岗位，暂时不能新建员工。'
    : null;

  const createMutation = useMutation({
    mutationFn: (vars: EmployeeCreateMutationVars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch) || currentTenantId.current !== vars.tenantId) {
        return Promise.reject(new Error('当前目标或会话已变化，请重新确认。'));
      }
      const input = stepUp.consume(vars.stepUpEpoch);
      if (!input) return Promise.reject(new Error('动态码确认已失效，请重新输入动态码。'));
      return api.createEmployee(vars.tenantId, vars.body, {
        totp: input.totp,
        signal: input.signal,
      });
    },
    retry: false,
    onSuccess: async (created, vars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) return;
      stepUp.reset();
      setCreating(null);
      setDraftError(null);
      setCreateProblem(null);
      setProblem(null);
      // 清掉员工搜索，确保新员工能被看到；重置到首屏重新取。
      setEmployeeKeyword('');
      setNotice(`已新建员工「${created.name}」，可在下方直接停用或恢复。`);
      await queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'employees'] });
      // 新建员工后本户总数/在职数变化，立即失效本户统计；确认框再次打开会重取。
      await queryClient.resetQueries({ queryKey: TENANT_SUMMARY_ROOT });
    },
    onError: async (error, vars) => {
      const outcome = await stepUp.handleFailure(vars.stepUpEpoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const next = describeEmployeeCreateError(error);
      if (next.kind === 'blocked') {
        clearWriteTransients();
        setCreating(null);
        setNotice(null);
        queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
        setProblem(next);
        return;
      }
      if (next.kind === 'conflict') {
        void Promise.all([options.refetch(), employees.refetch()]);
      }
      setCreateProblem(next);
    },
    onSettled: (_data, _error, vars) => {
      if (vars) stepUp.end(vars.stepUpEpoch);
    },
  });

  // 整户统计：确认框只绑后端真实计数与同一版本；切换客户时 key 变化，不显示上一户。
  const tenantSummary = useQuery({
    queryKey: tenantSummaryKey(tenantId ?? ''),
    queryFn: () => {
      const manual = tenantSummaryManualRef.current;
      tenantSummaryManualRef.current = false;
      return api.getTenantSummary(tenantId!, manual ? { interaction: 'manual' } : undefined);
    },
    enabled: tenantId !== null && canReadTenant,
    staleTime: 0,
    retry: false,
  });

  const createTenantMutation = useMutation({
    mutationFn: (vars: TenantCreateMutationVars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) {
        return Promise.reject(new Error('当前操作已变化，请重新确认。'));
      }
      const input = stepUp.consume(vars.stepUpEpoch);
      if (!input) return Promise.reject(new Error('动态码确认已失效，请重新输入动态码。'));
      return api.createCustomer(vars.body, { totp: input.totp, signal: input.signal });
    },
    retry: false,
    onSuccess: async (created, vars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) return;
      stepUp.reset();
      setTenantDraft(null);
      setTenantDraftError(null);
      setTenantCreateProblem(null);
      setKeyword('');
      employeesManualRef.current = false;
      loginStatusesManualRef.current = false;
      tenantSummaryManualRef.current = false;
      setTenantNotice(`已新开客户「${created.name}」，首家公司 ${created.company.name}（${created.company.code}）。`);
      await queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'customers'] });
      setTenantId(created.tenantId);
    },
    onError: async (error, vars) => {
      const outcome = await stepUp.handleFailure(vars.stepUpEpoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const next = describeCustomerCreateError(error);
      if (next.kind === 'blocked') {
        clearWriteTransients();
        setTenantDraft(null);
        queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
        setTenantProblem(next);
        return;
      }
      if (next.kind === 'conflict') {
        void queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] });
      }
      setTenantCreateProblem(next);
    },
    onSettled: (_data, _error, vars) => {
      if (vars) stepUp.end(vars.stepUpEpoch);
    },
  });

  const tenantStatusMutation = useMutation({
    mutationFn: (vars: TenantStatusMutationVars) => {
      if (
        !stepUp.isCurrent(vars.stepUpEpoch) ||
        !tenantSubmitTargetMatches(
          vars.target.summary.tenantId,
          currentTenantId.current,
          vars.target.summary.tenantId,
        )
      ) {
        return Promise.reject(new Error('客户已切换，整户操作已取消'));
      }
      const input = stepUp.consume(vars.stepUpEpoch);
      if (!input) return Promise.reject(new Error('动态码确认已失效，请重新输入动态码。'));
      return api.setTenantStatus(
        vars.target.summary.tenantId,
        vars.target.status === '启用' ? '停用' : '启用',
        vars.target.summary.version,
        { totp: input.totp, signal: input.signal },
      );
    },
    retry: false,
    onSuccess: async (updated, vars) => {
      if (!stepUp.isCurrent(vars.stepUpEpoch)) return;
      stepUp.reset();
      setTenantPending(null);
      setTenantProblem(null);
      setTenantNotice(`客户「${updated.name}」已${updated.status === '停用' ? '整户停用' : '整户恢复'}。`);
      await Promise.all([
        queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
        queryClient.resetQueries({ queryKey: TENANT_SUMMARY_ROOT }),
        queryClient.resetQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
      ]);
    },
    onError: async (error, vars) => {
      const outcome = await stepUp.handleFailure(vars.stepUpEpoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const next = describeTenantStatusError(error);
      setTenantPending(null);
      setTenantNotice(null);
      if (next.kind === 'blocked') {
        clearWriteTransients();
        queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
      }
      setTenantProblem(next);
      if (next.kind === 'conflict') {
        void Promise.all([
          tenantSummary.refetch(),
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'customers'] }),
          queryClient.invalidateQueries({ queryKey: ['developer-customer-accounts', 'employees'] }),
        ]);
      }
    },
    onSettled: (_data, _error, vars) => {
      if (vars) stepUp.end(vars.stepUpEpoch);
    },
  });

  const customerState = customers.isError
    ? 'error'
    : customers.isLoading
      ? 'loading'
      : tenants.length === 0
        ? 'empty'
        : 'filled';
  const employeeState = employees.isError
    ? 'error'
    : employees.isLoading
      ? 'loading'
      : employeeRows.length === 0
        ? 'empty'
        : 'filled';

  const customerError = customers.isError ? describeCustomerDirectoryError(customers.error) : null;
  const employeeError = employees.isError ? describeCustomerDirectoryError(employees.error) : null;

  const confirmation =
    pending === null
      ? null
      : describeEmployeeStatusChange({
          tenantName: pending.tenantName,
          employeeName: pending.employee.name,
          currentStatus: pending.employee.status,
        });

  const tenantStatusChange =
    tenantPending === null
      ? null
      : describeTenantStatusChange(tenantPending.name, tenantPending.status, tenantPending.summary);

  const tenantGate = describeTenantConfirmGate({
    summaryStatus: tenantSummary.isError ? 'error' : tenantSummary.isSuccess ? 'success' : 'loading',
    opening: tenantOpening,
    mutationPending: tenantStatusMutation.isPending || stepUp.pending,
  });

  /** 打开确认框前主动重取本户真实人数与版本；切户/返回/失败都不打开、不提交。 */
  const openTenantConfirm = async () => {
    if (selected === undefined || tenantOpening || tenantStatusMutation.isPending || stepUp.pending) return;
    stepUp.reset();
    const clicked = { tenantId: selected.tenantId, name: selected.name, status: selected.status };
    setTenantOpening(true);
    setTenantProblem(null);
    setTenantNotice(null);
    try {
      const fresh = await runManualRequest(tenantSummaryManualRef, () => tenantSummary.refetch());
      const resolved = resolveTenantConfirm({
        clickedTenantId: clicked.tenantId,
        currentTenantId: currentTenantId.current,
        result: fresh,
      });
      if (!resolved.ok) {
        if (resolved.problem?.kind === 'blocked') {
          queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
        }
        if (resolved.problem) setTenantProblem(resolved.problem);
        return;
      }
      setTenantPending({ name: clicked.name, status: clicked.status, summary: resolved.summary! });
    } catch (error) {
      const next = describeTenantStatusError(error);
      if (next.kind === 'blocked') queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
      setTenantProblem(next);
    } finally {
      setTenantOpening(false);
    }
  };

  /** 写失败后刷新：重新取目录与当前客户员工，让用户按最新状态再操作。 */
  const refreshAfterProblem = async () => {
    setProblem(null);
    await Promise.all([
      runManualRequest(customersManualRef, () => customers.refetch()),
      runManualRequest(employeesManualRef, () => employees.refetch()),
    ]);
  };

  const updateDraft = (patch: Partial<EmployeeDraft>) => {
    stepUp.reset();
    setCreating((current) => (current === null ? null : { ...current, draft: { ...current.draft, ...patch } }));
  };

  const changeCustomerKeyword = (next: string) => {
    if (next === keyword) return;
    customersManualRef.current = queryWillFetch(
      queryClient,
      customerDirectoryKeys.customers(next),
      true,
      30_000,
    );
    setKeyword(next);
  };

  const changeEmployeeKeyword = (next: string) => {
    if (next === employeeKeyword) return;
    if (tenantId !== null) {
      employeesManualRef.current = queryWillFetch(
        queryClient,
        customerDirectoryKeys.employees(tenantId, next),
        true,
        30_000,
      );
      const currentLoginKey = customerDirectoryKeys.employeeLoginStatuses(
        identityId ?? '',
        tenantId,
        employeeKeyword.trim(),
      );
      const nextLoginKey = customerDirectoryKeys.employeeLoginStatuses(
        identityId ?? '',
        tenantId,
        next.trim(),
      );
      if (nextLoginKey.join('|') !== currentLoginKey.join('|')) {
        const loginEnabled =
          identityId !== null &&
          canReadLogin &&
          logoutStatus === 'idle' &&
          problem?.kind !== 'blocked';
        loginStatusesManualRef.current = queryWillFetch(
          queryClient,
          nextLoginKey,
          loginEnabled,
          0,
        );
      }
    }
    setEmployeeKeyword(next);
  };

  /** 提交前先做客户端必填校验；真正规则仍由后端契约兜底。 */
  const submitCreate = () => {
    if (creating === null || createMutation.isPending || stepUp.pending) return;
    const message = validateEmployeeDraft(creating.draft);
    if (message !== null) {
      setDraftError(message);
      return;
    }
    setDraftError(null);
    setCreateProblem(null);
    const ticket = stepUp.begin();
    if (!ticket) return;
    createMutation.mutate({
      tenantId: creating.tenantId,
      body: employeeDraftPayload(creating.draft),
      stepUpEpoch: ticket.epoch,
    });
  };

  const createSubmitDisabled =
    createMutation.isPending ||
    stepUp.pending ||
    !stepUp.valid ||
    !canCreate ||
    options.isLoading ||
    options.isError ||
    optionsUnavailable ||
    !options.isSuccess;

  const openEmployeeRecords = (employee: DeveloperCustomerEmployee) => {
    if (!canReadLogin || identityId === null || tenantId === null || selected === undefined) return;
    if (employee.tenantId !== tenantId) return;
    const recordsEnabled =
      identityId !== null &&
      canReadLogin &&
      logoutStatus === 'idle' &&
      problem?.kind !== 'blocked' &&
      blockedOpsError === null;
    recordsManualRef.current = queryWillFetch(
      queryClient,
      customerDirectoryKeys.employeeLoginRecords(identityId, tenantId, employee.id),
      recordsEnabled,
      0,
    );
    setRecordsTarget({
      identityId,
      tenantId,
      tenantName: selected.name,
      employeeId: employee.id,
      employeeName: employee.name,
      phoneMasked: employee.phoneMasked,
    });
  };

  const closeEmployeeRecords = () => {
    recordsManualRef.current = false;
    setRecordsTarget(null);
  };

  const openIssuePassword = (employee: DeveloperCustomerEmployee) => {
    if (issueInFlightRef.current || issuePending || stepUp.pending) return;
    if (identityId === null || tenantId === null || selected === undefined) return;
    if (
      !canIssueEmployeePasswordForTarget({
        scopes,
        tenantId: selected.tenantId,
        tenantStatus: selected.status,
        employee,
      })
    ) {
      return;
    }
    stepUp.reset();
    setIssueProblem(null);
    setNotice(null);
    setIssueConfirm({
      identityId,
      tenantId: selected.tenantId,
      tenantName: selected.name,
      employeeId: employee.id,
      employeeName: employee.name,
      phoneMasked: employee.phoneMasked,
      version: employee.version,
    });
  };

  const cancelIssuePassword = () => {
    if (issuePending || issueInFlightRef.current || stepUp.pending) return;
    stepUp.reset();
    setIssueConfirm(null);
  };

  const confirmIssuePassword = async () => {
    if (issueInFlightRef.current || issuePending || stepUp.pending) return;
    const target = issueConfirm;
    if (target === null) return;
    const contextBefore = currentOpsContext.current;
    if (
      contextBefore.identityId !== target.identityId ||
      contextBefore.tenantId !== target.tenantId ||
      !contextBefore.canIssuePassword
    ) {
      stepUp.reset();
      setIssueConfirm(null);
      setIssueProblem({
        kind: 'conflict',
        title: '当前身份、客户或权限已变化',
        desc: '已取消本次签发并重新加载最新目录与状态，请核对后再操作；不会自动重试或自动再签发。',
      });
      void refreshEmployeeOpsAll();
      return;
    }
    const currentSelected = tenants.find((t) => t.tenantId === target.tenantId);
    const currentEmployee = employeeRowsRef.current.find(
      (e) => e.tenantId === target.tenantId && e.id === target.employeeId,
    );
    const eligible = canIssueEmployeePasswordForTarget({
      scopes,
      tenantId: target.tenantId,
      tenantStatus: currentSelected?.status ?? '',
      employee: currentEmployee,
    });
    if (
      currentSelected === undefined ||
      currentSelected.tenantId !== target.tenantId ||
      currentSelected.status !== '启用' ||
      !eligible ||
      currentEmployee === undefined ||
      currentEmployee.id !== target.employeeId ||
      currentEmployee.tenantId !== target.tenantId ||
      currentEmployee.version !== target.version ||
      currentEmployee.name !== target.employeeName ||
      currentEmployee.phoneMasked !== target.phoneMasked ||
      currentEmployee.status !== '在职' ||
      currentEmployee.isOwner !== false
    ) {
      stepUp.reset();
      setIssueConfirm(null);
      setIssueProblem({
        kind: 'conflict',
        title: '目标员工或客户已变化',
        desc: '已取消本次签发并重新加载最新目录与状态，请核对后再操作；不会自动重试或自动再签发。',
      });
      void refreshEmployeeOpsAll();
      return;
    }

    const ticket = stepUp.begin();
    if (!ticket) return;
    const input = stepUp.consume(ticket.epoch);
    if (!input) {
      stepUp.end(ticket.epoch);
      return;
    }
    setIssueProblem(null);
    issueInFlightRef.current = true;
    setIssuePending(true);
    const epoch = issueEpochRef.current;
    try {
      const raw = await developerOpsApi.issueTemporaryEmployeePassword(
        target.tenantId,
        target.employeeId,
        { confirm: true },
        target.version,
        { totp: input.totp, signal: input.signal },
      );
      const contextAfter = currentOpsContext.current;
      if (
        !aliveRef.current ||
        issueEpochRef.current !== epoch ||
        contextAfter.identityId !== target.identityId ||
        contextAfter.tenantId !== target.tenantId ||
        !contextAfter.canIssuePassword
      ) {
        // 迟到响应：直接丢弃，明文不进入任何状态或缓存。
        return;
      }
      const checked = validateIssuedEmployeePassword(raw, target);
      if (!checked.ok) {
        stepUp.reset();
        setIssueConfirm(null);
        setDelivery(null);
        setIssueProblem({
          kind: 'generic',
          title: '签发响应未通过核对',
          desc: '响应与目标、版本或契约不一致，未展示临时密码；已重新加载目录与状态，请核对后再操作；不会自动重试。',
        });
        void refreshEmployeeOpsAll();
        return;
      }
      const { issued } = checked;
      stepUp.reset();
      const bumpVersion = (data: unknown) =>
        bumpEmployeeVersionInInfiniteData(data, target.tenantId, target.employeeId, issued.version);
      queryClient.setQueriesData({ queryKey: ['developer-customer-accounts', 'employees'] }, bumpVersion);
      queryClient.setQueriesData(
        { queryKey: ['developer-customer-accounts', 'employee-login-statuses'] },
        bumpVersion,
      );
      setIssueConfirm(null);
      setDelivery({
        identityId: target.identityId,
        tenantId: target.tenantId,
        tenantName: target.tenantName,
        employeeId: target.employeeId,
        employeeName: target.employeeName,
        phoneMasked: target.phoneMasked,
        version: issued.version,
        temporaryPassword: issued.temporaryPassword,
        expiresAt: issued.expiresAt,
      });
      setNotice(null);
      void refreshEmployeeOpsAll();
    } catch (error) {
      const contextAfter = currentOpsContext.current;
      if (
        !aliveRef.current ||
        issueEpochRef.current !== epoch ||
        contextAfter.identityId !== target.identityId ||
        contextAfter.tenantId !== target.tenantId ||
        !contextAfter.canIssuePassword
      ) {
        return;
      }
      const outcome = await stepUp.handleFailure(ticket.epoch, error);
      if (outcome !== 'external') return;
      stepUp.reset();
      const view = describeEmployeePasswordIssueError(error);
      if (view.kind === 'blocked') {
        handleOpsBlocked(view);
        return;
      }
      setIssueConfirm(null);
      setDelivery(null);
      setIssueProblem(view);
      void refreshEmployeeOpsAll();
    } finally {
      stepUp.end(ticket.epoch);
      if (aliveRef.current && issueEpochRef.current === epoch) {
        issueInFlightRef.current = false;
        setIssuePending(false);
      }
    }
  };

  const closeDelivery = () => setDelivery(null);

  const loadMoreEmployees = async () => {
    const tasks: Promise<unknown>[] = [];
    if (employees.hasNextPage && !employees.isFetchingNextPage) {
      tasks.push(runManualRequest(employeesManualRef, () => employees.fetchNextPage()));
    }
    if (canReadLogin && loginStatuses.hasNextPage && !loginStatuses.isFetchingNextPage) {
      tasks.push(
        runManualRequest(loginStatusesManualRef, () => loginStatuses.fetchNextPage()),
      );
    }
    await Promise.allSettled(tasks);
  };

  const hasMoreEmployeePages =
    employees.hasNextPage || (canReadLogin && loginStatuses.hasNextPage);
  const employeePageLoading =
    employees.isFetchingNextPage || (canReadLogin && loginStatuses.isFetchingNextPage);
  const opsDialogBaseOpen =
    logoutStatus === 'idle' && problem?.kind !== 'blocked' && blockedOpsError === null;
  const recordsDialogOpen =
    opsDialogBaseOpen &&
    canReadLogin &&
    recordsTarget !== null &&
    recordsTarget.identityId === identityId &&
    recordsTarget.tenantId === tenantId;
  const issueConfirmOpen =
    opsDialogBaseOpen &&
    canIssuePassword &&
    issueConfirm !== null &&
    issueConfirm.identityId === identityId &&
    issueConfirm.tenantId === tenantId;
  const deliveryOpen =
    opsDialogBaseOpen &&
    canIssuePassword &&
    delivery !== null &&
    delivery.identityId === identityId &&
    delivery.tenantId === tenantId;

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
    <div className="dev-cust">
      <DeveloperNav
        identity={identity.isSuccess ? identity.data : null}
        current="customers"
        onLogout={logout}
        loggingOut={false}
      />
      <PageHeader title="轻单客户账号" />

      {problem?.kind === 'blocked' ? (
        <Card>
          <ErrorState title={problem.title} desc={problem.desc} onRetry={() => void refreshAfterProblem()} />
        </Card>
      ) : (
        <div className="dev-cust__panes" data-view={tenantId === null ? 'list' : 'detail'}>
          <Card dataState={customerState} className="list-card dev-cust__list">
            <CardHeader title="客户" hint={customers.isSuccess ? `共 ${tenants.length} 户` : undefined} />
            {canCreateTenant && (
              <div className="dev-cust__section-h">
                <h4>名册</h4>
                <Button
                  variant="sm"
                  onClick={() => {
                    stepUp.reset();
                    setTenantDraftError(null);
                    setTenantCreateProblem(null);
                    setTenantDraft(EMPTY_TENANT_DRAFT);
                  }}
                >
                  新开客户
                </Button>
              </div>
            )}
            <div className="toolbar" role="search">
              <Search value={keyword} onChange={changeCustomerKeyword} placeholder="搜索客户名称" />
            </div>
            {customerError ? (
              <>
                <ErrorState
                  title={customerError.title}
                  desc={customerError.desc}
                  onRetry={() =>
                    void runManualRequest(customersManualRef, () => customers.refetch())
                  }
                />
                {customerError.kind === 'login' && (
                  <p>
                    <Button
                      variant="pri"
                      onClick={() => {
                        if (typeof window !== 'undefined') window.location.assign('/developer/login');
                      }}
                    >
                      去开发者登录
                    </Button>
                  </p>
                )}
              </>
            ) : customerState === 'loading' ? (
              <LoadingState />
            ) : customerState === 'empty' ? (
              <EmptyState title="还没有轻单客户" desc="当前没有可查看的客户账号。" />
            ) : (
              <div className="dev-cust__rows" role="list">
                {tenants.map((tenant) => {
                  const current = tenant.tenantId === tenantId;
                  return (
                    <button
                      key={tenant.tenantId}
                      type="button"
                      role="listitem"
                      className="dev-cust__row"
                      aria-current={current ? 'true' : undefined}
                      onClick={() => {
                        // 切户即作废在途/未提交的整户确认，避免在乙页操作甲。
                        stepUp.reset();
                        clearWriteTransients();
                        setTenantPending(null);
                        setTenantProblem(null);
                        setTenantNotice(null);
                        if (tenant.tenantId !== tenantId) {
                          employeesManualRef.current = queryWillFetch(
                            queryClient,
                            customerDirectoryKeys.employees(tenant.tenantId, employeeKeyword),
                            true,
                            30_000,
                          );
                          const loginEnabled =
                            identityId !== null &&
                            canReadLogin &&
                            logoutStatus === 'idle' &&
                            problem?.kind !== 'blocked';
                          loginStatusesManualRef.current = queryWillFetch(
                            queryClient,
                            customerDirectoryKeys.employeeLoginStatuses(
                              identityId ?? '',
                              tenant.tenantId,
                              employeeKeyword.trim(),
                            ),
                            loginEnabled,
                            0,
                          );
                          tenantSummaryManualRef.current = queryWillFetch(
                            queryClient,
                            tenantSummaryKey(tenant.tenantId),
                            canReadTenant,
                            0,
                          );
                        }
                        setTenantId(tenant.tenantId);
                      }}
                    >
                      <span className="dev-cust__row-main">
                        <span>{tenant.name}</span>
                        <TenantStatus status={tenant.status} />
                      </span>
                      <span className="dev-cust__row-meta">{ownersSummary(tenant.owners)}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="dev-cust__foot">
              <span>{customers.isSuccess ? `共 ${tenants.length} 户` : ''}</span>
              {customers.hasNextPage ? (
                <Button
                  variant="ghost"
                  onClick={() =>
                    void runManualRequest(customersManualRef, () => customers.fetchNextPage())
                  }
                  disabled={customers.isFetchingNextPage}
                >
                  {customers.isFetchingNextPage ? '加载中…' : '下一页'}
                </Button>
              ) : null}
            </div>
          </Card>

          <Card dataState={employeeState} className="dev-cust__detail">
            {selected === undefined ? (
              <div className="dev-cust__section">
                <EmptyState title="选择客户查看员工" desc="左侧点选一位客户，这里显示它的主账号和员工。" />
              </div>
            ) : (
              <>
                <CardHeader
                  title={
                    <span>
                      <button type="button" className="dev-cust__back" onClick={() => {
                        stepUp.reset();
                        clearWriteTransients();
                        employeesManualRef.current = false;
                        loginStatusesManualRef.current = false;
                        tenantSummaryManualRef.current = false;
                        setTenantPending(null);
                        setTenantProblem(null);
                        setTenantNotice(null);
                        setTenantId(null);
                      }}>
                        ← 返回客户列表
                      </button>
                      {selected.name}
                      <TenantStatus status={selected.status} />
                    </span>
                  }
                      />
                {notice !== null && (
                  <div className="dev-cust__section">
                    <Alert kind="ok">{notice}</Alert>
                  </div>
                )}
                {problem !== null && (
                  <div className="dev-cust__section">
                    <Alert kind="warn">
                      <div>{problem.title}</div>
                      <div className="muted">{problem.desc}</div>
                    </Alert>
                    {problem.kind === 'conflict' && (
                      <ModalActs>
                        <Button variant="sm" onClick={() => setProblem(null)}>
                          再想想
                        </Button>
                        <Button variant="sm" onClick={() => void refreshAfterProblem()}>
                          刷新
                        </Button>
                      </ModalActs>
                    )}
                  </div>
                )}
                <div className="dev-cust__section">
                  <div className="dev-cust__section-h">
                    <h4>整户状态</h4>
                    {canUpdateTenant && (
                      <Button
                        variant={selected.status === '启用' ? 'danger' : 'sm'}
                        disabled={tenantGate.disabled}
                        onClick={() => void openTenantConfirm()}
                      >
                        {tenantGate.label === '整户状态'
                          ? selected.status === '启用'
                            ? '整户停用'
                            : '恢复整户'
                          : tenantGate.label}
                      </Button>
                    )}
                  </div>
                  {tenantNotice && <Alert kind="ok">{tenantNotice}</Alert>}
                  {tenantProblem && (
                    <Alert kind="warn">
                      <div>{tenantProblem.title}</div>
                      <div className="muted">{tenantProblem.desc}</div>
                      {tenantProblem.kind === 'conflict' && (
                        <ModalActs>
                          <Button variant="sm" onClick={() => setTenantProblem(null)}>
                            再想想
                          </Button>
                          <Button
                            variant="sm"
                            onClick={() =>
                              void runManualRequest(tenantSummaryManualRef, () =>
                                tenantSummary.refetch(),
                              )
                            }
                          >
                            刷新人数
                          </Button>
                        </ModalActs>
                      )}
                    </Alert>
                  )}
                  {!canReadTenant ? (
                    <p className="dev-cust__note">没有整户查看授权。</p>
                  ) : tenantSummary.isError ? (
                    <p className="dev-cust__note">{tenantGate.reason ?? '人数读取失败，暂不能变更整户状态。'}</p>
                  ) : tenantSummary.isSuccess ? (
                    <p className="dev-cust__note">
                      总 {tenantSummary.data.totalEmployees} 人（在职 {tenantSummary.data.activeEmployees}，原已单停{' '}
                      {tenantSummary.data.disabledEmployees}）。整户操作不会改变任何人的个人状态。
                    </p>
                  ) : (
                    <p className="dev-cust__note">正在读取整户人数…</p>
                  )}
                </div>
                <div className="dev-cust__section">
                  <div className="dev-cust__section-h">
                    <h4>主账号</h4>
                    {canUpdateTenant && (
                      <Button
                        variant="sm"
                        onClick={() => {
                          stepUp.reset();
                          setRenameInputError(null);
                          setRenameProblem(null);
                          setRenameNotice(null);
                          setRenameCustomer({
                            tenantId: selected.tenantId,
                            version: selected.version,
                            name: selected.name,
                            originalName: selected.name,
                            ownerPhoneMasked: selected.owners[0]?.phoneMasked ?? null,
                          });
                        }}
                      >
                        修改客户姓名
                      </Button>
                    )}
                  </div>
                  {renameNotice && <Alert kind="ok">{renameNotice}</Alert>}
                  {renameProblem && (
                    <Alert kind="warn">
                      <div>{renameProblem.title}</div>
                      <div className="muted">{renameProblem.desc}</div>
                      {renameProblem.kind === 'conflict' && (
                        <ModalActs>
                          <Button variant="sm" onClick={() => setRenameProblem(null)}>
                            再想想
                          </Button>
                          <Button
                            variant="sm"
                            onClick={() => {
                              setRenameProblem(null);
                              void Promise.all([
                                runManualRequest(customersManualRef, () => customers.refetch()),
                                runManualRequest(employeesManualRef, () => employees.refetch()),
                              ]);
                            }}
                          >
                            刷新
                          </Button>
                        </ModalActs>
                      )}
                    </Alert>
                  )}
                  {selected.owners.length === 0 ? (
                    <p className="dev-cust__note">未设置主账号</p>
                  ) : (
                    selected.owners.map((owner) => (
                      <div key={owner.id} className="dev-cust__owner">
                        <span>{owner.name}</span>
                        <span className="mono">{owner.phoneMasked}</span>
                        <span aria-label={`个人状态 ${owner.status}`}>
                          <Status kind={owner.status === '在职' ? 'ok' : 'cancel'}>{owner.status}</Status>
                        </span>
                      </div>
                    ))
                  )}
                </div>
                <div className="dev-cust__section">
                  <div className="dev-cust__section-h">
                    <h4>员工</h4>
                    {canCreate && (
                      <Button
                        variant="sm"
                        onClick={() => {
                          stepUp.reset();
                          setCreateProblem(null);
                          setDraftError(null);
                          optionsManualRef.current = queryWillFetch(
                            queryClient,
                            customerDirectoryKeys.employeeOptions(selected.tenantId),
                            canCreate,
                            0,
                          );
                          setCreating({ tenantId: selected.tenantId, tenantName: selected.name, draft: EMPTY_EMPLOYEE_DRAFT });
                        }}
                      >
                        新建员工账号
                      </Button>
                    )}
                  </div>
                  <div className="toolbar" role="search">
                    <Search value={employeeKeyword} onChange={changeEmployeeKeyword} placeholder="搜索该客户员工" />
                  </div>
                  {canReadLogin && (
                    <p className="dev-cust__note dev-emp__hint">
                      登录与访问状态只反映服务端记录：最近实际访问不是实时在线，未知或空值不代表未登录。
                    </p>
                  )}
                </div>
                {canReadLogin && loginStatusError !== null && loginStatusError.kind !== 'blocked' && (
                  <div className="dev-cust__section dev-emp__alert">
                    <Alert kind="warn">
                      <div>{loginStatusError.title}</div>
                      <div className="muted">{loginStatusError.desc}</div>
                    </Alert>
                    <div className="dev-emp__dialog-actions">
                      <Button
                        variant="sm"
                        onClick={() =>
                          void runManualRequest(loginStatusesManualRef, () =>
                            loginStatuses.refetch(),
                          )
                        }
                      >
                        重试登录状态
                      </Button>
                    </div>
                  </div>
                )}
                {issueProblem !== null && issueProblem.kind !== 'blocked' && (
                  <div className="dev-cust__section dev-emp__alert">
                    <Alert kind="warn">
                      <div>{issueProblem.title}</div>
                      <div className="muted">{issueProblem.desc}</div>
                    </Alert>
                    <div className="dev-emp__dialog-actions">
                      <Button
                        variant="sm"
                        onClick={() => {
                          setIssueProblem(null);
                          void refreshEmployeeOpsAll(true);
                        }}
                      >
                        刷新状态核对
                      </Button>
                      <Button variant="sm" onClick={() => setIssueProblem(null)}>
                        关闭提示
                      </Button>
                    </div>
                  </div>
                )}
                {employeeError ? (
                  <ErrorState
                    title={employeeError.title}
                    desc={employeeError.desc}
                    onRetry={() =>
                      void runManualRequest(employeesManualRef, () => employees.refetch())
                    }
                  />
                ) : employeeState === 'loading' ? (
                  <LoadingState rows={3} />
                ) : employeeState === 'empty' ? (
                  <EmptyState title="该客户还没有员工" desc="这里只显示属于该客户的账号。" />
                ) : (
                  <>
                    <div className={canReadLogin ? 'dev-emp__table dev-emp__table--wide' : undefined}>
                      <Table
                        columns={employeeColumns({
                          canUpdate,
                          canReadLogin,
                          canIssuePassword,
                          canIssueForEmployee: (employee) =>
                            canIssueEmployeePasswordForTarget({
                              scopes,
                              tenantId: selected.tenantId,
                              tenantStatus: selected.status,
                              employee,
                            }),
                          loginStatusPhase,
                          getLoginStatus,
                          onAction: (employee) => {
                            stepUp.reset();
                            setPending({ tenantId: selected.tenantId, tenantName: selected.name, employee });
                          },
                          onRename: (employee) => {
                            stepUp.reset();
                            setRenameInputError(null);
                            setRenameProblem(null);
                            setRenameNotice(null);
                            setRenameEmployee({
                              tenantId: selected.tenantId,
                              employeeId: employee.id,
                              version: employee.version,
                              name: employee.name,
                              originalName: employee.name,
                              phoneMasked: employee.phoneMasked,
                            });
                          },
                          onOpenRecords: openEmployeeRecords,
                          onIssuePassword: openIssuePassword,
                        })}
                        rows={employeeRows}
                        rowKey={(e) => e.id}
                      />
                    </div>
                    <TableFooter
                      left={`共 ${employeeRows.length} 人`}
                      right={
                        hasMoreEmployeePages ? (
                          <Button
                            variant="ghost"
                            onClick={() => void loadMoreEmployees()}
                            disabled={employeePageLoading}
                          >
                            {employeePageLoading ? '加载中…' : '加载更多'}
                          </Button>
                        ) : undefined
                      }
                    />
                  </>
                )}
              </>
            )}
          </Card>
        </div>
      )}

      {pending !== null && confirmation !== null && (
        <Modal
          title={confirmation.title}
          subtitle={confirmation.subtitle}
          onViewportCancel={() => {
            if (statusMutation.isPending || stepUp.pending) return;
            stepUp.reset();
            setPending(null);
          }}
          onClose={
            statusMutation.isPending || stepUp.pending
              ? undefined
              : () => {
                  stepUp.reset();
                  setPending(null);
                }
          }
        >
          <p>{confirmation.impact}</p>
          <DeveloperStepUp
            target={{
              action: confirmation.title,
              target: `客户：${pending.tenantName} · 员工：${pending.employee.name}（${pending.employee.phoneMasked}）`,
              detail: `提交版本：v${pending.employee.version}（强 If-Match）；仅影响这一名员工，其他员工与整户状态不变。`,
            }}
            code={stepUp.code}
            onChange={stepUp.setCode}
            error={stepUp.error}
            pending={statusMutation.isPending || stepUp.pending}
          />
          <ModalActs>
            <Button
              variant="sm"
              disabled={statusMutation.isPending || stepUp.pending}
              onClick={() => {
                if (statusMutation.isPending || stepUp.pending) return;
                stepUp.reset();
                setPending(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="pri"
              disabled={statusMutation.isPending || stepUp.pending || !stepUp.valid}
              onClick={() => {
                // 防重复提交：连点只发一次。
                if (statusMutation.isPending || stepUp.pending) return;
                const ticket = stepUp.begin();
                if (!ticket) return;
                statusMutation.mutate({ target: pending, stepUpEpoch: ticket.epoch });
              }}
            >
              {statusMutation.isPending || stepUp.pending ? '提交中…' : confirmation.confirmLabel}
            </Button>
          </ModalActs>
        </Modal>
      )}

      {creating !== null && canCreate && (
        <Modal
          title="新建员工账号"
          subtitle={`客户：${creating.tenantName}`}
          onViewportCancel={() => {
            if (createMutation.isPending || stepUp.pending) return;
            stepUp.reset();
            optionsManualRef.current = false;
            setCreating(null);
          }}
          onClose={
            createMutation.isPending || stepUp.pending
              ? undefined
              : () => {
                  stepUp.reset();
                  optionsManualRef.current = false;
                  setCreating(null);
                }
          }
        >
          <p className="dev-cust__note">只在这家客户下新增一名普通员工；不会创建主账号，也不会新开客户。</p>
          <FormGrid>
            <Field label="姓名" required>
              <Input
                value={creating.draft.name}
                onChange={(value) => updateDraft({ name: value })}
                placeholder="1-64 字"
                error={draftError === '请填写员工姓名' || draftError === '姓名不能超过 64 个字'}
                disabled={createMutation.isPending || stepUp.pending}
              />
            </Field>
            <Field label="手机号" required>
              <Input
                value={creating.draft.phone}
                onChange={(value) => updateDraft({ phone: value })}
                placeholder="11 位手机号"
                error={draftError?.startsWith('手机号') === true}
                disabled={createMutation.isPending || stepUp.pending}
              />
            </Field>
          </FormGrid>

          <div className="dev-cust__opts">
            <h4>公司（至少 1 家）</h4>
            {options.isLoading ? (
              <p className="dev-cust__note">正在读取本户可选公司与岗位…</p>
            ) : options.isError ? (
              <Alert kind="warn">
                <div>候选读取失败，暂时不能提交。</div>
                <ModalActs>
                  <Button
                    variant="sm"
                    onClick={() =>
                      void runManualRequest(optionsManualRef, () => options.refetch())
                    }
                  >
                    重试
                  </Button>
                </ModalActs>
              </Alert>
            ) : companies.length === 0 ? (
              <p className="dev-cust__note">{optionsBlocked ?? '该客户还没有可选公司。'}</p>
            ) : (
              companies.map((item) => (
                <label key={item.id} className="dev-cust__opt">
                  <input
                    type="checkbox"
                    checked={creating.draft.companyIds.includes(item.id)}
                    disabled={createMutation.isPending || stepUp.pending}
                    onChange={() => updateDraft({ companyIds: toggleId(creating.draft.companyIds, item.id) })}
                  />
                  <span>{item.name}</span>
                </label>
              ))
            )}
          </div>

          <div className="dev-cust__opts">
            <h4>岗位（至少 1 个）</h4>
            {options.isSuccess && positions.length === 0 ? (
              <p className="dev-cust__note">{optionsBlocked ?? '该客户还没有可选岗位。'}</p>
            ) : (
              positions.map((item) => (
                <label key={item.id} className="dev-cust__opt">
                  <input
                    type="checkbox"
                    checked={creating.draft.positionIds.includes(item.id)}
                    disabled={createMutation.isPending || stepUp.pending}
                    onChange={() => updateDraft({ positionIds: toggleId(creating.draft.positionIds, item.id) })}
                  />
                  <span>{item.name}</span>
                </label>
              ))
            )}
          </div>

          {draftError !== null && <Alert kind="bad">{draftError}</Alert>}
          {createProblem !== null && (
            <Alert kind="warn">
              <div>{createProblem.title}</div>
              <div className="muted">{createProblem.desc}</div>
              {createProblem.kind === 'conflict' && (
                <ModalActs>
                  <Button
                    variant="sm"
                    onClick={() => {
                      setCreateProblem(null);
                      void runManualRequest(optionsManualRef, () => options.refetch());
                      void runManualRequest(employeesManualRef, () => employees.refetch());
                    }}
                  >
                    刷新候选
                  </Button>
                </ModalActs>
              )}
            </Alert>
          )}

          <DeveloperStepUp
            target={{
              action: '新建普通员工账号',
              target: `客户：${creating.tenantName} · 员工：${creating.draft.name.trim() || '（未填写姓名）'}（${creating.draft.phone.trim() || '（未填写手机号）'}）`,
              detail: `公司 ${creating.draft.companyIds.length} 家｜岗位 ${creating.draft.positionIds.length} 个；原请求体仅提交姓名、手机号、公司与岗位。`,
            }}
            code={stepUp.code}
            onChange={stepUp.setCode}
            error={stepUp.error}
            pending={createMutation.isPending || stepUp.pending}
          />

          <ModalActs>
            <Button
              variant="sm"
              disabled={createMutation.isPending || stepUp.pending}
              onClick={() => {
                if (createMutation.isPending || stepUp.pending) return;
                stepUp.reset();
                optionsManualRef.current = false;
                setCreating(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="pri"
              disabled={createSubmitDisabled}
              onClick={() => {
                // 防重复提交：连点只发一次。
                if (createMutation.isPending || stepUp.pending) return;
                submitCreate();
              }}
            >
              {createMutation.isPending || stepUp.pending ? '提交中…' : '新建'}
            </Button>
          </ModalActs>
        </Modal>
      )}

      {tenantPending !== null && (
        <Modal
          title={tenantStatusChange!.title}
          subtitle={tenantStatusChange!.subtitle}
          onViewportCancel={() => {
            if (tenantStatusMutation.isPending || stepUp.pending) return;
            stepUp.reset();
            setTenantPending(null);
          }}
          onClose={
            tenantStatusMutation.isPending || stepUp.pending
              ? undefined
              : () => {
                  stepUp.reset();
                  setTenantPending(null);
                }
          }
        >
          <p>{tenantStatusChange!.impact}</p>
          <DeveloperStepUp
            target={{
              action: tenantStatusChange!.title,
              target: `客户：${tenantPending.name}`,
              detail: `提交版本：v${tenantPending.summary.version}（强 If-Match）｜总 ${tenantPending.summary.totalEmployees} 人（在职 ${tenantPending.summary.activeEmployees}，原已单停 ${tenantPending.summary.disabledEmployees}）`,
            }}
            code={stepUp.code}
            onChange={stepUp.setCode}
            error={stepUp.error}
            pending={tenantStatusMutation.isPending || stepUp.pending}
          />
          <ModalActs>
            <Button
              variant="sm"
              disabled={tenantStatusMutation.isPending || stepUp.pending}
              onClick={() => {
                if (tenantStatusMutation.isPending || stepUp.pending) return;
                stepUp.reset();
                setTenantPending(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="pri"
              disabled={tenantStatusMutation.isPending || stepUp.pending || !stepUp.valid}
              onClick={() => {
                if (tenantStatusMutation.isPending || stepUp.pending) return;
                if (!tenantSubmitTargetMatches(tenantPending.summary.tenantId, currentTenantId.current, tenantPending.summary.tenantId)) {
                  stepUp.reset();
                  setTenantPending(null);
                  setTenantProblem({ kind: 'conflict', title: '客户已切换', desc: '整户操作已取消，请在当前客户上重新打开确认。' });
                  return;
                }
                const ticket = stepUp.begin();
                if (!ticket) return;
                tenantStatusMutation.mutate({ target: tenantPending, stepUpEpoch: ticket.epoch });
              }}
            >
              {tenantStatusMutation.isPending || stepUp.pending ? '提交中…' : tenantStatusChange!.confirmLabel}
            </Button>
          </ModalActs>
        </Modal>
      )}

      {renameCustomer !== null && canUpdateTenant && (
        <Modal
          title="修改客户姓名"
          subtitle={`原客户：${renameCustomer.originalName}${
            renameCustomer.ownerPhoneMasked ? `（主账号手机号 ${renameCustomer.ownerPhoneMasked}）` : ''
          }`}
          onViewportCancel={() => {
            if (renameCustomerMutation.isPending || stepUp.pending) return;
            stepUp.reset();
            setRenameCustomer(null);
          }}
          onClose={
            renameCustomerMutation.isPending || stepUp.pending
              ? undefined
              : () => {
                  stepUp.reset();
                  setRenameCustomer(null);
                }
          }
        >
          <Field label="客户姓名" required>
            <Input
              value={renameCustomer.name}
              onChange={(v) => {
                stepUp.reset();
                setRenameCustomer({ ...renameCustomer, name: v });
              }}
              placeholder="1-64 字"
              disabled={renameCustomerMutation.isPending || stepUp.pending}
            />
          </Field>
          <p className="dev-cust__note">同时更新首位主账号的姓名，公司名称不变。</p>
          {renameInputError && <Alert kind="warn">{renameInputError}</Alert>}
          <DeveloperStepUp
            target={{
              action: '修改客户姓名',
              target: `原客户：${renameCustomer.originalName}${
                renameCustomer.ownerPhoneMasked ? `（${renameCustomer.ownerPhoneMasked}）` : ''
              } → 新名：${renameCustomer.name.trim() || '（未填写姓名）'}`,
              detail: `提交版本：v${renameCustomer.version}（强 If-Match）；同时更新首位主账号姓名，公司名称不变。`,
            }}
            code={stepUp.code}
            onChange={stepUp.setCode}
            error={stepUp.error}
            pending={renameCustomerMutation.isPending || stepUp.pending}
          />
          <ModalActs>
            <Button
              variant="sm"
              disabled={renameCustomerMutation.isPending || stepUp.pending}
              onClick={() => {
                if (renameCustomerMutation.isPending || stepUp.pending) return;
                stepUp.reset();
                setRenameCustomer(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="pri"
              disabled={renameCustomerMutation.isPending || stepUp.pending || !stepUp.valid}
              onClick={() => {
                if (renameCustomerMutation.isPending || stepUp.pending) return;
                const message = validateRenameName(renameCustomer.name);
                if (message !== null) {
                  setRenameInputError(message);
                  return;
                }
                if (!renameTargetMatches(currentTenantId.current, renameCustomer.tenantId)) {
                  stepUp.reset();
                  setRenameCustomer(null);
                  setRenameProblem({ kind: 'conflict', title: '客户已切换', desc: '改名已取消，请重新选择客户。' });
                  return;
                }
                setRenameInputError(null);
                const ticket = stepUp.begin();
                if (!ticket) return;
                renameCustomerMutation.mutate({
                  target: {
                    tenantId: renameCustomer.tenantId,
                    version: renameCustomer.version,
                    name: renameCustomer.name.trim(),
                  },
                  stepUpEpoch: ticket.epoch,
                });
              }}
            >
              {renameCustomerMutation.isPending || stepUp.pending ? '提交中…' : '确认改名'}
            </Button>
          </ModalActs>
        </Modal>
      )}

      {renameEmployee !== null && canUpdate && (
        <Modal
          title="修改员工姓名"
          subtitle={`原员工：${renameEmployee.originalName}（${renameEmployee.phoneMasked}）`}
          onViewportCancel={() => {
            if (renameEmployeeMutation.isPending || stepUp.pending) return;
            stepUp.reset();
            setRenameEmployee(null);
          }}
          onClose={
            renameEmployeeMutation.isPending || stepUp.pending
              ? undefined
              : () => {
                  stepUp.reset();
                  setRenameEmployee(null);
                }
          }
        >
          <Field label="员工姓名" required>
            <Input
              value={renameEmployee.name}
              onChange={(v) => {
                stepUp.reset();
                setRenameEmployee({ ...renameEmployee, name: v });
              }}
              placeholder="1-64 字"
              disabled={renameEmployeeMutation.isPending || stepUp.pending}
            />
          </Field>
          <p className="dev-cust__note">只改这名员工本人的姓名，不影响主账号、整户状态或手机号。</p>
          {renameInputError && <Alert kind="warn">{renameInputError}</Alert>}
          <DeveloperStepUp
            target={{
              action: '修改员工姓名',
              target: `客户：${
                selected?.tenantId === renameEmployee.tenantId ? selected.name : '（当前客户）'
              } · 原员工：${renameEmployee.originalName}（${renameEmployee.phoneMasked}） → 新名：${
                renameEmployee.name.trim() || '（未填写姓名）'
              }`,
              detail: `提交版本：v${renameEmployee.version}（强 If-Match）；只改这名员工本人的姓名，不影响主账号、整户状态或手机号。`,
            }}
            code={stepUp.code}
            onChange={stepUp.setCode}
            error={stepUp.error}
            pending={renameEmployeeMutation.isPending || stepUp.pending}
          />
          <ModalActs>
            <Button
              variant="sm"
              disabled={renameEmployeeMutation.isPending || stepUp.pending}
              onClick={() => {
                if (renameEmployeeMutation.isPending || stepUp.pending) return;
                stepUp.reset();
                setRenameEmployee(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="pri"
              disabled={renameEmployeeMutation.isPending || stepUp.pending || !stepUp.valid}
              onClick={() => {
                if (renameEmployeeMutation.isPending || stepUp.pending) return;
                const message = validateRenameName(renameEmployee.name);
                if (message !== null) {
                  setRenameInputError(message);
                  return;
                }
                if (!renameTargetMatches(currentTenantId.current, renameEmployee.tenantId)) {
                  stepUp.reset();
                  setRenameEmployee(null);
                  setRenameProblem({ kind: 'conflict', title: '客户已切换', desc: '改名已取消，请重新选择客户。' });
                  return;
                }
                setRenameInputError(null);
                const ticket = stepUp.begin();
                if (!ticket) return;
                renameEmployeeMutation.mutate({
                  target: {
                    tenantId: renameEmployee.tenantId,
                    employeeId: renameEmployee.employeeId,
                    version: renameEmployee.version,
                    name: renameEmployee.name.trim(),
                  },
                  stepUpEpoch: ticket.epoch,
                });
              }}
            >
              {renameEmployeeMutation.isPending || stepUp.pending ? '提交中…' : '确认改名'}
            </Button>
          </ModalActs>
        </Modal>
      )}

      {tenantDraft !== null && canCreateTenant && (
        <Modal
          title="新开客户"
          onViewportCancel={() => {
            if (createTenantMutation.isPending || stepUp.pending) return;
            stepUp.reset();
            setTenantDraft(null);
          }}
          onClose={
            createTenantMutation.isPending || stepUp.pending
              ? undefined
              : () => {
                  stepUp.reset();
                  setTenantDraft(null);
                }
          }
        >
          <TenantCreateFormFields
            draft={tenantDraft}
            disabled={createTenantMutation.isPending || stepUp.pending}
            onChange={(patch) => {
              stepUp.reset();
              setTenantDraft({ ...tenantDraft, ...patch });
            }}
          />
          {tenantDraftError && <Alert kind="warn">{tenantDraftError}</Alert>}
          {tenantCreateProblem && (
            <Alert kind="warn">
              <div>{tenantCreateProblem.title}</div>
              <div className="muted">{tenantCreateProblem.desc}</div>
            </Alert>
          )}
          <DeveloperStepUp
            target={{
              action: '新开轻单客户',
              target: `客户/首位主账号：${tenantDraft.name.trim() || '（未填写）'}｜公司：${tenantDraft.companyName.trim() || '（未填写）'}｜手机号：${tenantDraft.phone || '（未填写）'}`,
              detail: '原请求体仅提交客户姓名、公司名称与手机号；会同时创建首家公司、零权限岗位与首位主账号。',
            }}
            code={stepUp.code}
            onChange={stepUp.setCode}
            error={stepUp.error}
            pending={createTenantMutation.isPending || stepUp.pending}
          />
          <ModalActs>
            <Button
              variant="sm"
              disabled={createTenantMutation.isPending || stepUp.pending}
              onClick={() => {
                if (createTenantMutation.isPending || stepUp.pending) return;
                stepUp.reset();
                setTenantDraft(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="pri"
              disabled={createTenantMutation.isPending || stepUp.pending || !stepUp.valid}
              onClick={() => {
                if (createTenantMutation.isPending || stepUp.pending) return;
                const message = validateTenantDraft(tenantDraft);
                if (message !== null) {
                  setTenantDraftError(message);
                  return;
                }
                setTenantDraftError(null);
                setTenantCreateProblem(null);
                const ticket = stepUp.begin();
                if (!ticket) return;
                createTenantMutation.mutate({
                  body: tenantDraftPayload(tenantDraft),
                  stepUpEpoch: ticket.epoch,
                });
              }}
            >
              {createTenantMutation.isPending || stepUp.pending ? '提交中…' : '确认开户'}
            </Button>
          </ModalActs>
        </Modal>
      )}

      {recordsDialogOpen && recordsTarget !== null && (
        <EmployeeLoginRecordsDialog
          target={recordsTarget}
          records={recordsError === null ? recordsQuery.data?.items : undefined}
          loading={recordsQuery.isFetching && recordsQuery.data === undefined}
          error={recordsError}
          onRetry={() =>
            void runManualRequest(recordsManualRef, () => recordsQuery.refetch())
          }
          onClose={closeEmployeeRecords}
        />
      )}

      {issueConfirmOpen && issueConfirm !== null && (
        <EmployeePasswordIssueConfirmDialog
          target={issueConfirm}
          pending={issuePending || stepUp.pending}
          stepUpCode={stepUp.code}
          onStepUpCodeChange={stepUp.setCode}
          stepUpError={stepUp.error}
          onCancel={cancelIssuePassword}
          onConfirm={() => void confirmIssuePassword()}
        />
      )}

      {deliveryOpen && delivery !== null && (
        <EmployeePasswordDeliveryDialog delivery={delivery} onClose={closeDelivery} />
      )}
    </div>
  );
}

export const DEVELOPER_CUSTOMERS_PAGE_PATH = '/developer/customers';

/** 业务只读页路径（#605 / #612）：页头只给站内链接，授权与该路由数据由服务端独立校验。 */
export const DEVELOPER_BUSINESS_PAGE_PATH = '/developer/business';

/**
 * 独立路由外壳：不套 `.app`（那是「侧栏 248px + 正文」的两列 grid，无侧栏页面会把正文挤进
 * 第一列并被 overflow hidden 截断）。复用 AppShell 的无侧栏部分：`.main > .scroll > .page`，
 * 竖向可滚动、横向由 `.tw` 负责，不引入任何业务页布局。
 */
export function CustomerDirectoryStandalonePage(props: CustomerDirectoryPageProps) {
  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          <CustomerDirectoryPage {...props} />
        </main>
      </div>
    </div>
  );
}

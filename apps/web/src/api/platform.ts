import { apiClient } from './client';

/**
 * platform 域 API（员工页 / 权限覆盖面板用）。
 *
 * 端点对齐 `packages/contracts/src/employees.ts` / `domains.ts`（D44/D50/D52）：
 * - `GET /employees`：员工列表（手机号脱敏，D15/D50）；
 * - `GET /auth/me`：当前身份 + 生效权限矩阵（D52.1②，每请求现算）；
 * - `GET /positions`：岗位列表（权限模板，已上线；读取失败时面板降级为无基线）；
 * - `GET /employees/{employeeId}/permissions`：个人级权限覆盖读端点（D50），
 *   返回已落库的覆盖差异 `{ items }`（无覆盖为 `[]`）；需 `permission.read`；
 * - `PATCH /employees/{employeeId}/permissions`：个人级权限覆盖（D50），
 *   成功 204 + 响应头 `ETag: "<新版本>"`；If-Match 选填。
 */

/** 员工「公司 × 岗位」绑定（列表接口返回）。 */
export interface EmployeeCompanyRef {
  readonly companyId: string;
  readonly companyName: string;
  readonly positionId: string;
  readonly positionName: string;
}

/** 员工摘要（列表口径；手机号只回脱敏，完整号不出服务端）。 */
export interface EmployeeSummary {
  readonly id: string;
  readonly employeeNo: string;
  readonly name: string;
  readonly status: string;
  readonly isOwner: boolean;
  readonly phoneMasked: string;
  readonly companies: readonly EmployeeCompanyRef[];
}

/** 当前身份（D52.1②）：scope = 生效权限矩阵（每请求现算，前端只用于裁剪选项）。 */
export interface MeResult {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly displayName: string;
  readonly companyIds: readonly string[];
  /** 生效权限矩阵：`{ domain, actions[] }` 数组（契约 ScopeMatrix）。 */
  readonly scope: readonly { domain: string; actions: readonly string[] }[];
}

/** 岗位（权限模板，契约 positions.ts；端点已上线（platform.position.list），面板需降级）。 */
export interface PositionSummary {
  readonly id: string;
  readonly name: string;
  readonly presetKey: string | null;
  readonly status: string;
  readonly actions: readonly { domain: string; actions: readonly string[] }[];
}

/** 一次覆盖动作：domain × action × granted（granted=false 为减权）。 */
export interface PermissionOverrideEntry {
  readonly domain: string;
  readonly action: string;
  readonly granted: boolean;
}

export async function fetchMe(): Promise<MeResult> {
  return apiClient.get<MeResult>('/auth/me');
}

/** 员工列表筛选（对应 `EmployeeListQuerySchema`，全部服务端过滤）。 */
export interface EmployeeListFilters {
  readonly keyword?: string;
  readonly status?: '在职' | '停用';
  readonly companyId?: string;
  readonly positionId?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export async function fetchEmployees(
  filters: EmployeeListFilters = {},
): Promise<{ items: EmployeeSummary[]; nextCursor: string | null }> {
  return apiClient.get<{ items: EmployeeSummary[]; nextCursor: string | null }>('/employees', {
    query: {
      limit: filters.limit ?? 100,
      ...(filters.keyword ? { keyword: filters.keyword } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.companyId ? { companyId: filters.companyId } : {}),
      ...(filters.positionId ? { positionId: filters.positionId } : {}),
      ...(filters.cursor ? { cursor: filters.cursor } : {}),
    },
  });
}

export async function fetchPositions(): Promise<{ items: PositionSummary[]; nextCursor: string | null }> {
  return apiClient.get<{ items: PositionSummary[]; nextCursor: string | null }>('/positions', {
    query: { limit: 100 },
  });
}

/** 新增员工请求体：严格只含契约 `EmployeeCreateInputSchema` 的四个业务字段。 */
export interface EmployeeCreatePayload {
  readonly name: string;
  readonly phone: string;
  readonly companyIds: readonly string[];
  readonly positionIds: readonly string[];
}

/**
 * 新增员工（#649，`POST /employees`，需 `employee.create`）。
 * 只发送 name / phone / companyIds / positionIds；不传 isOwner、employeeNo、If-Match。
 */
export async function createEmployee(payload: EmployeeCreatePayload): Promise<EmployeeSummary> {
  return apiClient.post<EmployeeSummary>('/employees', {
    name: payload.name.trim(),
    phone: payload.phone.trim(),
    companyIds: [...payload.companyIds],
    positionIds: [...payload.positionIds],
  });
}

/** 公司候选（`GET /companies`，需 company.read）；字段只取页面渲染必需项。 */
export interface CompanyCandidate {
  readonly id: string;
  readonly name: string;
  readonly code: string | null;
  /** 契约 Company 无 status；若服务端后续返回，停用项按无效候选排除。 */
  readonly status?: string;
}

/** 岗位候选（`GET /positions`，需 permission.read）；status = 启用 / 停用。 */
export interface PositionCandidate {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

const CANDIDATE_PAGE_LIMIT = 100;

/**
 * 遍历游标分页，取回全部候选；任何一页失败都向上抛错，绝不把残缺结果伪装成完整候选。
 * 游标重复时报错，避免死循环或静默截断。
 */
async function fetchAllCandidatePages<T>(path: '/companies' | '/positions'): Promise<T[]> {
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await apiClient.get<{ items?: T[]; nextCursor?: string | null }>(path, {
      query: {
        limit: CANDIDATE_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      },
    });
    if (!Array.isArray(page?.items)) {
      throw new Error('候选数据格式不正确：缺少 items 数组');
    }
    items.push(...page.items);
    const next = typeof page.nextCursor === 'string' && page.nextCursor.length > 0 ? page.nextCursor : null;
    if (next === null) return items;
    if (seenCursors.has(next)) {
      throw new Error('候选分页游标重复，无法读取完整候选');
    }
    seenCursors.add(next);
    cursor = next;
  }
}

/** 读取全部公司候选页（`GET /companies`，需 `company.read`）。 */
export async function fetchCompanyCandidates(): Promise<CompanyCandidate[]> {
  return fetchAllCandidatePages<CompanyCandidate>('/companies');
}

/** 读取全部岗位候选页（`GET /positions`，需 `permission.read`）。 */
export async function fetchPositionCandidates(): Promise<PositionCandidate[]> {
  return fetchAllCandidatePages<PositionCandidate>('/positions');
}

/**
 * 有效强版本 ETag：必须形如 `"<数字>"`（与后端 permission-overrides.ts 的强 ETag 一致）。
 * 缺失、空字符串、空白、弱 ETag（`W/"..."`）、无引号或其它格式错误一律返回 null（不可用）。
 */
export function normalizeStrongEtag(value: string | null | undefined): string | null {
  return typeof value === 'string' && /^"\d+"$/.test(value) ? value : null;
}

/** 读取个人权限覆盖的结果；`etag` 仅在服务端返回有效强版本 ETag 时有值，否则为 null。 */
export interface PermissionOverridesSnapshot {
  readonly items: readonly PermissionOverrideEntry[];
  readonly etag: string | null;
}

/**
 * 读取员工已落库的个人权限覆盖（#566）。
 * - 200 `{ items: PermissionOverrideEntry[] }`（无覆盖 `items: []`，只返回差异项）；
 * - 401 未认证 / 403 缺 `permission.read` / 404 员工不存在或跨租户；
 * - `signal` 供面板切换员工时取消旧请求。
 */
export async function readPermissionOverrides(
  employeeId: string,
  options: { signal?: AbortSignal } = {},
): Promise<PermissionOverridesSnapshot> {
  let etag: string | null = null;
  const result = await apiClient.get<{ items: PermissionOverrideEntry[] }>(
    `/employees/${employeeId}/permissions`,
    {
      signal: options.signal,
      responseMeta: (meta) => {
        etag = normalizeStrongEtag(meta.headers.get('ETag'));
      },
    },
  );
  return { items: result?.items ?? [], etag };
}

/**
 * 提交个人权限覆盖（D50）。
 * - `etagVersion` 选填：员工列表接口暂不回 version，默认不传（跳过版本校验）；
 * - 成功 204 无响应体，通过 `onSuccess` 拿响应头里的 `ETag`（新版本）；
 * - 失败 403：`details.reason` ∈ TARGET_IS_OWNER / TARGET_IS_MANAGER / TARGET_IS_FINANCE /
 *   SELF_ESCALATION_DENIED，或 `details.denied` 列出超出调用者权限的项。
 *
 * **dryRun 的坑（2026-12-05 修）**：`dryRun=true` 时服务端不会抛错，而是把
 * 越权 / 版本冲突 / 目标不可改等原因**收进 200 响应体的 `valid:false` + `errors`**。
 * 旧实现声明 `Promise<void>` 把 body 整个丢了，导致「预览」在服务端拒绝时仍显示通过。
 * 现在 dryRun 返回 `DryRunResult`，保存路径返回 `null`，调用方必须看 `valid`。
 */
export interface DryRunIssue {
  readonly code: string;
  readonly message: string;
}

export interface DryRunResult {
  readonly dryRun: true;
  readonly valid: boolean;
  readonly changes: readonly unknown[];
  readonly errors: readonly DryRunIssue[];
}

/** 保存成功后的返回值：`etag` = 响应头有效强版本 ETag（新版本），缺失/无效时为 null。 */
export interface SavePermissionOverridesResult {
  readonly etag: string | null;
}

export async function updatePermissionOverrides(
  employeeId: string,
  overrides: readonly PermissionOverrideEntry[],
  options: {
    dryRun: true;
    etag?: string;
    signal?: AbortSignal;
    onSuccess?: (etag: string | null) => void;
  },
): Promise<DryRunResult>;
export async function updatePermissionOverrides(
  employeeId: string,
  overrides: readonly PermissionOverrideEntry[],
  options?: {
    dryRun?: false;
    etag?: string;
    signal?: AbortSignal;
    onSuccess?: (etag: string | null) => void;
  },
): Promise<SavePermissionOverridesResult>;
export async function updatePermissionOverrides(
  employeeId: string,
  overrides: readonly PermissionOverrideEntry[],
  options: {
    dryRun?: boolean;
    etag?: string;
    signal?: AbortSignal;
    onSuccess?: (etag: string | null) => void;
  } = {},
): Promise<DryRunResult | SavePermissionOverridesResult> {
  let etag: string | null = null;
  const ifMatch = normalizeStrongEtag(options.etag);
  const result = await apiClient.request<DryRunResult | undefined>(`/employees/${employeeId}/permissions`, {
    method: 'PATCH',
    body: { overrides },
    headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
    query: options.dryRun ? { dryRun: true } : undefined,
    signal: options.signal,
    responseMeta: (meta) => {
      etag = normalizeStrongEtag(meta.headers.get('ETag'));
      options.onSuccess?.(etag);
    },
  });
  return options.dryRun
    ? (result ?? {
        dryRun: true,
        valid: false,
        changes: [],
        errors: [{ code: 'EMPTY_RESPONSE', message: '预览接口没有返回结果，无法确认是否可提交' }],
      })
    : { etag };
}

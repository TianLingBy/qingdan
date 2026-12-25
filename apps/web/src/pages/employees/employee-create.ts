import { ApiError } from '../../api/client';
import {
  REQUEST_ORIGIN_REJECTION_MESSAGE,
  isRequestOriginRejection,
} from '../../lib/write-error';
import type {
  CompanyCandidate,
  EmployeeCreatePayload,
  PositionCandidate,
} from '../../api/platform';

/**
 * 新增员工（#649）的纯规则层：草稿校验、请求体、候选过滤、错误提示。
 *
 * 契约来源：`packages/contracts/src/employees.ts` 的 `EmployeeCreateInputSchema`：
 * - name: trim 后 1..64；
 * - phone: `/^1[0-9]{10}$/`；
 * - companyIds / positionIds: 至少一项；
 * - 请求体只允许 `name` / `phone` / `companyIds` / `positionIds`（不传 isOwner）。
 */
export interface EmployeeCreateDraft {
  readonly name: string;
  readonly phone: string;
  readonly companyIds: readonly string[];
  readonly positionIds: readonly string[];
}

export const EMPTY_EMPLOYEE_CREATE_DRAFT: EmployeeCreateDraft = {
  name: '',
  phone: '',
  companyIds: [],
  positionIds: [],
};

export interface EmployeeCreateIdentity {
  readonly tenantId: string;
  readonly employeeId: string;
}

export type EmployeeCreateCandidateKind = 'companies' | 'positions';

/** 候选缓存键：按当前租户 + 员工隔离，避免换身份后复用上一个人的候选或草稿。 */
export function employeeCreateCandidateQueryKey(
  identity: EmployeeCreateIdentity,
  kind: EmployeeCreateCandidateKind,
): readonly ['employee-create', string, string, EmployeeCreateCandidateKind] {
  return ['employee-create', identity.tenantId, identity.employeeId, kind];
}

export const STALE_COMPANY_SELECTION_MESSAGE = '所选公司已不可用，请重新选择';
export const STALE_POSITION_SELECTION_MESSAGE = '所选岗位已停用或不可用，请重新选择';

export interface EmployeeCreateReconciliation {
  readonly draft: EmployeeCreateDraft;
  readonly fieldErrors: EmployeeCreateFieldErrors;
  readonly changed: boolean;
}

/**
 * 用最新有效候选核对草稿：失效的公司/岗位选择会被移除并提示重选，
 * 姓名、手机号与仍有效的选择原样保留。从未选过时不主动报错（交给必填校验）。
 */
export function reconcileEmployeeCreateDraft(
  draft: EmployeeCreateDraft,
  companies: readonly CompanyCandidate[],
  positions: readonly PositionCandidate[],
): EmployeeCreateReconciliation {
  const validCompanyIds = new Set(companies.map((company) => company.id));
  const validPositionIds = new Set(positions.map((position) => position.id));
  const nextCompanyIds = draft.companyIds.filter((id) => validCompanyIds.has(id));
  const nextPositionIds = draft.positionIds.filter((id) => validPositionIds.has(id));
  const companyInvalid = nextCompanyIds.length !== draft.companyIds.length;
  const positionInvalid = nextPositionIds.length !== draft.positionIds.length;
  const changed = companyInvalid || positionInvalid;
  const fieldErrors: {
    companyIds?: string;
    positionIds?: string;
  } = {};
  if (companyInvalid) fieldErrors.companyIds = STALE_COMPANY_SELECTION_MESSAGE;
  if (positionInvalid) fieldErrors.positionIds = STALE_POSITION_SELECTION_MESSAGE;
  return {
    draft: changed ? { ...draft, companyIds: nextCompanyIds, positionIds: nextPositionIds } : draft,
    fieldErrors,
    changed,
  };
}

export interface EmployeeCreateFieldErrors {
  readonly name?: string;
  readonly phone?: string;
  readonly companyIds?: string;
  readonly positionIds?: string;
}

const PHONE_PATTERN = /^1[0-9]{10}$/;

export function validateEmployeeCreateDraft(draft: EmployeeCreateDraft): EmployeeCreateFieldErrors {
  const errors: {
    name?: string;
    phone?: string;
    companyIds?: string;
    positionIds?: string;
  } = {};
  const name = draft.name.trim();
  if (name.length === 0) {
    errors.name = '请填写员工姓名';
  } else if (name.length > 64) {
    errors.name = '姓名不能超过 64 个字';
  }
  if (!PHONE_PATTERN.test(draft.phone.trim())) {
    errors.phone = '手机号必须是 11 位数字、以 1 开头';
  }
  if (draft.companyIds.length === 0) {
    errors.companyIds = '请选择公司';
  }
  if (draft.positionIds.length === 0) {
    errors.positionIds = '请选择岗位';
  }
  return errors;
}

/** 组装请求体：只挑契约四字段，并复制数组，避免表单状态被异步请求引用污染。 */
export function employeeCreatePayload(draft: EmployeeCreateDraft): EmployeeCreatePayload {
  return {
    name: draft.name.trim(),
    phone: draft.phone.trim(),
    companyIds: [...draft.companyIds],
    positionIds: [...draft.positionIds],
  };
}

/** 公司候选：必须来自后端 `/companies` 且属于 `me.companyIds` 授权范围；排除停用/重复/坏数据。 */
export function selectableCompanyCandidates(
  candidates: readonly CompanyCandidate[],
  authorizedCompanyIds: readonly string[],
): CompanyCandidate[] {
  const allowed = new Set(authorizedCompanyIds);
  const seen = new Set<string>();
  const selected: CompanyCandidate[] = [];
  for (const candidate of candidates) {
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) continue;
    if (typeof candidate.name !== 'string' || candidate.name.length === 0) continue;
    if (!allowed.has(candidate.id)) continue;
    if (candidate.status === '停用') continue;
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    selected.push(candidate);
  }
  return selected;
}

/** 岗位候选：只保留后端状态为 `启用` 的项；停用、重复、坏数据一律不入选。 */
export function selectablePositionCandidates(
  candidates: readonly PositionCandidate[],
): PositionCandidate[] {
  const seen = new Set<string>();
  const selected: PositionCandidate[] = [];
  for (const candidate of candidates) {
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) continue;
    if (typeof candidate.name !== 'string' || candidate.name.length === 0) continue;
    if (candidate.status !== '启用') continue;
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    selected.push(candidate);
  }
  return selected;
}

export function companyCandidateLabel(candidate: Pick<CompanyCandidate, 'name' | 'code'>): string {
  return candidate.code ? `${candidate.name}（${candidate.code}）` : candidate.name;
}

export interface EmployeeCreateErrorView {
  readonly message: string;
  readonly phoneError: string | null;
}

function errorDetails(error: ApiError): Record<string, unknown> | null {
  return typeof error.details === 'object' && error.details !== null
    ? (error.details as Record<string, unknown>)
    : null;
}

/**
 * 创建失败提示：保留草稿、在表单内显示；手机号冲突给字段级纠正提示。
 * 文案不拼接用户输入的手机号，避免完整手机号经由错误提示再次露出。
 */
export function describeEmployeeCreateError(error: unknown): EmployeeCreateErrorView {
  if (error instanceof ApiError) {
    const details = errorDetails(error);
    const reason = typeof details?.reason === 'string' ? details.reason : '';
    if (reason === 'PHONE_TAKEN' || (error.status === 422 && details?.field === 'phone')) {
      const message = '该手机号在本企业已被占用，请更换手机号后重试。';
      return { message, phoneError: message };
    }
    if (reason === 'PHONE_OCCUPIED_OTHER_TENANT') {
      const message =
        '该手机号已被其他企业使用，请联系原企业管理员移除后再加入本企业，或更换手机号后重试。';
      return { message, phoneError: message };
    }
    if (isRequestOriginRejection(error)) {
      return {
        message: `${REQUEST_ORIGIN_REJECTION_MESSAGE} 当前填写内容已保留。`,
        phoneError: null,
      };
    }
    if (error.status === 401) {
      return {
        message: '登录已失效（401），请重新登录后再试；当前填写内容已保留。',
        phoneError: null,
      };
    }
    if (error.status === 403) {
      return {
        message: '没有新增员工的权限（employee.create），或当前账号无权执行创建；当前填写内容已保留。',
        phoneError: null,
      };
    }
    if (error.status === 404) {
      return {
        message: '所选公司或岗位已失效（404），请刷新候选后重试；当前填写内容已保留。',
        phoneError: null,
      };
    }
    if (error.status === 422) {
      return {
        message: `提交内容未通过校验（422）：${error.message}；请检查后重试，当前填写内容已保留。`,
        phoneError: null,
      };
    }
    if (error.status === 0 || error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') {
      return {
        message: `新增失败：${error.message}；当前填写内容已保留，请稍后重试。`,
        phoneError: null,
      };
    }
    return {
      message: `新增失败（${error.status} ${error.code}）：${error.message}；当前填写内容已保留，请稍后重试。`,
      phoneError: null,
    };
  }
  return { message: '新增失败，请稍后重试；当前填写内容已保留。', phoneError: null };
}

export type CandidateKind = 'company' | 'position';

/** 候选读取失败提示：说明缺哪个读取权限或读取失败，并明确暂时不能提交。 */
export function describeCandidateLoadError(kind: CandidateKind, error: unknown): string {
  const label = kind === 'company' ? '公司' : '岗位';
  const permission = kind === 'company' ? 'company.read' : 'permission.read';
  if (error instanceof ApiError) {
    if (isRequestOriginRejection(error)) {
      return `${REQUEST_ORIGIN_REJECTION_MESSAGE} 暂时不能提交。`;
    }
    if (error.status === 403) {
      return `缺少读取${label}候选的权限（${permission}），暂时不能提交。`;
    }
    return `${label}候选读取失败（${error.code}：${error.message}），暂时不能提交。`;
  }
  return `${label}候选读取失败，暂时不能提交，请重试。`;
}

export function describeCandidateEmpty(kind: CandidateKind): string {
  return `没有可选的启用${kind === 'company' ? '公司' : '岗位'}，暂时不能提交。`;
}

/** 成功提示只报工号与姓名；不展示手机号，也不宣称已设置登录密码。 */
export function employeeCreateSuccessNotice(employee: {
  readonly name: string;
  readonly employeeNo: string;
}): string {
  return `已新增员工「${employee.name}」，工号 ${employee.employeeNo}（服务端自动生成）。`;
}

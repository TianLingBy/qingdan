import type { ScopeMatrix, WorkbenchEntry } from '@qingdan/contracts';
import type { ApiClient } from '../../api/client';
import { ApiError, apiClient } from '../../api/client';

/**
 * 认证域接口（/api/v1/auth/*），唯一真源见 `apps/api/src/modules/platform/routes.ts`。
 *
 * 会话形态（D59⑦）：登录成功由服务端下发 `qingdan_session` HttpOnly Cookie，
 * 前端**读不到也不需要读**；请求带 `credentials: 'include'` 即可（见 `api/client.ts`）。
 */

export interface MeResponse {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly displayName: string;
  readonly companyIds: string[];
  /** 老板 / 员工身份位（Issue #227）：账号属性，不是前端可切换的视角。 */
  readonly isOwner: boolean;
  /** 功能域 × 动作；前端只做显隐，判定一律以后端为准（D4/D15/D27）。 */
  readonly scope: ScopeMatrix;
  /** 工作台入口清单：后端按 scope 现算下发，前端不自己推导（Issue #227）。 */
  readonly entries: readonly WorkbenchEntry[];
}

export interface LoginInput {
  readonly phone: string;
  readonly code: string;
}

export interface LoginResult {
  readonly employeeId: string;
  readonly tenantId: string;
  readonly displayName: string;
}

export function createAuthApi(client: ApiClient = apiClient) {
  return {
    /** 发登录验证码：非生产固定码直通，不发短信；生产走腾讯云。 */
    sendCode: (phone: string) => client.post<{ sent: true }>('/auth/code', { phone }),
    login: (input: LoginInput) => client.post<LoginResult>('/auth/login', input),
    me: () => client.get<MeResponse>('/auth/me'),
    /** 幂等：重复登出也成功（服务端 204）。 */
    logout: () => client.post<void>('/auth/logout'),
  };
}

export type AuthApi = ReturnType<typeof createAuthApi>;
export const authApi = createAuthApi();

export const authKeys = {
  me: ['auth', 'me'] as const,
};

/* ------------------------------ 表单校验 ------------------------------ */

/** 一期手机号口径：11 位数字（服务端只校验长度 6–32，前端按业务口径更严）。 */
export const PHONE_PATTERN = /^\d{11}$/;
/** 验证码：非生产固定 6 位（`LOGIN_DEV_CODE` 默认 000000），兼容 4–6 位输入。 */
export const CODE_PATTERN = /^\d{4,6}$/;

/** 全角数字 `０-９`（U+FF10–FF19）与半角 `0-9` 相差固定码位。 */
const FULL_WIDTH_DIGIT = /[０-９]/g;

/**
 * 把用户敲/粘进来的手机号归一成 11 位纯数字。
 *
 * 为什么要它：`<input maxLength={11}>` 是按**字符**截断的，而用户交给我们的一串里
 * 常常夹着非数字——自动填充带进来的 `+86`、复制来的 `138 0000 0001`、
 * 中文输入法给出的全角 `１３８…`。这些字符各占一个额度，于是「打到第 11 位打不进去」
 * 就出现了：屏幕上看着只有 10 个数字，实际长度已经到 11。
 *
 * 归一化做三件事，顺序不能反：
 * 1. 全角转半角（否则后面的 `\D` 会把它们一并删掉，看着像少输了一位）；
 * 2. 删掉非数字（空格、`+`、`-`、括号、字母、IME 残留）；
 * 3. 长度超 11 且以 `86` 开头时去掉国家码（国内手机号必以 1 开头，不会误伤）。
 *
 * 最后才截断到 11 位——先截断会把 `+86 138…` 截成 `+86 138` 再删成 `86138`，全错位。
 */
export function normalizePhoneInput(raw: string): string {
  const digits = raw.replace(FULL_WIDTH_DIGIT, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  ).replace(/\D/g, '');
  const stripped = digits.length > 11 && digits.startsWith('86') ? digits.slice(2) : digits;
  return stripped.slice(0, 11);
}

export type LoginField = 'phone' | 'code';

export interface LoginFieldErrors {
  readonly phone?: string;
  readonly code?: string;
}

/** 纯前端校验：只挡明显错误，真正的判定交给服务端（422 / 401）。 */
export function validateLoginForm(input: LoginInput): LoginFieldErrors {
  const errors: { phone?: string; code?: string } = {};
  if (input.phone.length === 0) {
    errors.phone = '请输入手机号';
  } else if (!PHONE_PATTERN.test(input.phone)) {
    errors.phone = '手机号需为 11 位数字';
  }
  if (input.code.length === 0) {
    errors.code = '请输入验证码';
  } else if (!CODE_PATTERN.test(input.code)) {
    errors.code = '验证码需为 4–6 位数字';
  }
  return errors;
}

/* ------------------------------ 错误展示 ------------------------------ */

export interface LoginErrorView {
  /** 给人看的提示，不含任何「手机号是否存在」的信号。 */
  readonly message: string;
  /** 需要标红的输入框；null 表示整表提示（如网络错误、验证码错）。 */
  readonly field: LoginField | null;
  /** 便于按审计日志排查；界面上一并展示。 */
  readonly requestId: string | null;
}

const FALLBACK_ERROR: LoginErrorView = {
  message: '登录失败，请稍后重试',
  field: null,
  requestId: null,
};

function readField(details: unknown): LoginField | null {
  if (typeof details !== 'object' || details === null) return null;
  const record = details as Record<string, unknown>;
  const direct = record.field;
  if (direct === 'phone' || direct === 'code') return direct;
  // 服务端另一种形态：details.issues[].path
  const issues = record.issues;
  if (Array.isArray(issues)) {
    for (const issue of issues) {
      if (typeof issue === 'object' && issue !== null) {
        const path = (issue as Record<string, unknown>).path;
        if (path === 'phone' || path === 'code') return path;
      }
    }
  }
  return null;
}

/**
 * 把任意错误翻译成人能看懂的提示（验收标准逐条对应）：
 *   - 401 UNAUTHENTICATED：手机号不存在 / 非在职 / 租户停用 / 验证码错 —— 服务端不区分，前端也不能区分；
 *   - 422 VALIDATION_FAILED：按 details 指到具体输入框；
 *   - 501 NOT_IMPLEMENTED：production 未接短信服务商的兜底文案，不白屏、不无限转圈。
 */
export function describeLoginError(error: unknown): LoginErrorView {
  if (!(error instanceof ApiError)) {
    if (error instanceof Error && error.message.length > 0) {
      return { message: error.message, field: null, requestId: null };
    }
    return FALLBACK_ERROR;
  }

  const requestId = error.requestId;

  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    return { message: '手机号或验证码不正确，请重新输入', field: null, requestId };
  }

  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    return { message: '验证码发送太频繁，请稍后再试', field: null, requestId };
  }

  if (error.code === 'VALIDATION_FAILED' || error.status === 422) {
    const field = readField(error.details);
    if (field === 'phone') {
      return { message: '手机号格式不正确（11 位数字）', field, requestId };
    }
    if (field === 'code') {
      return { message: '验证码格式不正确（4–6 位数字）', field, requestId };
    }
    return { message: '提交内容不合法，请检查后重试', field: null, requestId };
  }

  if (error.code === 'NOT_IMPLEMENTED' || error.status === 501) {
    return {
      message: '当前环境未开通短信服务，验证码登录暂不可用，请联系管理员或改用测试环境',
      field: null,
      requestId,
    };
  }

  if (error.code === 'TIMEOUT') {
    return { message: '请求超时，请重试', field: null, requestId };
  }

  if (error.code === 'NETWORK_ERROR') {
    return { message: '网络异常，请检查网络后重试', field: null, requestId };
  }

  if (error.code === 'REQUEST_ABORTED') {
    return { message: '请求已取消', field: null, requestId };
  }

  return { message: error.message.length > 0 ? error.message : FALLBACK_ERROR.message, field: null, requestId };
}

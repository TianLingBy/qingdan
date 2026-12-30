import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import { Alert } from '../../ui';

/**
 * #659 6A：运维敏感操作通用 6 位动态码确认组件与状态机。
 *
 * 约定：
 * - 动态码仅保留在这一个输入与一次性 ticket 内存中：提交时立即清空输入，
 *   mutation/调用栈只拿到一次性的 `consume(epoch)` 结果；不写 body/query/localStorage/
 *   sessionStorage/URL/剪贴板/日志，也不放进 React Query 的 mutation variables。
 * - 目标/版本/操作者变化或取消时调用 `reset()`：清码、清错误、中止在途请求并递增 epoch；
 *   迟到的成功/失败、/me 复核结果一律按 stale 忽略。
 * - 写入 401 先调用 `/developer/auth/me` 复核：/me 成功说明动态码错误或时间步已用，
 *   明确提示等待下一码并保持本页；只有 /me 明确 401（或身份已变）才清屏回登录。
 *   403/409/428 继续交给原业务处理，429 明确等待重试且不自动重发。
 */

export const DEVELOPER_STEP_UP_CODE_LENGTH = 6;
export const DEVELOPER_STEP_UP_CODE_INVALID_MESSAGE = '请输入 6 位数字动态码（支持前导零）。';
export const DEVELOPER_STEP_UP_WAIT_NEXT_CODE_MESSAGE =
  '动态码不正确或该时间步已使用，请等待下一码后再试。';
export const DEVELOPER_STEP_UP_SESSION_RECHECK_FAILED_MESSAGE =
  '无法确认当前开发者会话状态，请检查网络后重试；本页不会自动重试。';
export const DEVELOPER_STEP_UP_RATE_LIMITED_MESSAGE =
  '动态码尝试次数过多，请稍后再试；本页不会自动重试。';

export function normalizeStepUpCode(raw: string): string {
  return raw.replace(/\D+/g, '').slice(0, DEVELOPER_STEP_UP_CODE_LENGTH);
}

export function isStepUpCodeValid(code: string): boolean {
  return new RegExp(`^\\d{${DEVELOPER_STEP_UP_CODE_LENGTH}}$`).test(code);
}

export function readStepUpRetryAfterSeconds(details: unknown): number | null {
  if (typeof details !== 'object' || details === null) return null;
  const raw = (details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.ceil(raw);
}

export function describeDeveloperStepUpError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return DEVELOPER_STEP_UP_WAIT_NEXT_CODE_MESSAGE;
    if (error.status === 422) {
      return error.message.trim().length > 0
        ? error.message
        : DEVELOPER_STEP_UP_CODE_INVALID_MESSAGE;
    }
    if (error.status === 429) {
      const seconds = readStepUpRetryAfterSeconds(error.details);
      return seconds === null
        ? DEVELOPER_STEP_UP_RATE_LIMITED_MESSAGE
        : `动态码尝试次数过多，请等待 ${seconds} 秒后再试；本页不会自动重试。`;
    }
  }
  const message = error instanceof Error ? error.message.trim() : '';
  return message.length > 0 ? message : '操作失败，请稍后重试。';
}

export interface DeveloperStepUpTarget {
  /** 本次敏感操作动作（如「停用管理员账号」）。 */
  readonly action: string;
  /** 具体目标（如账号姓名/脱敏手机号、员工所在客户等）。 */
  readonly target: string;
  /** 可选补充（如强 If-Match 提交版本）。 */
  readonly detail?: string;
}

export interface DeveloperStepUpProps {
  readonly target: DeveloperStepUpTarget;
  readonly code: string;
  readonly onChange: (raw: string) => void;
  readonly error?: string | null;
  readonly pending?: boolean;
  readonly disabled?: boolean;
  readonly inputName?: string;
}

/** 复用于现有业务确认框内的敏感操作目标确认 + 6 位动态码输入。 */
export function DeveloperStepUp({
  target,
  code,
  onChange,
  error,
  pending,
  disabled,
  inputName = 'step-up-code',
}: DeveloperStepUpProps) {
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const locked = pending === true || disabled === true;
  return (
    <div className="dev-stepup" data-testid="developer-step-up">
      <div className="dev-stepup__target" role="group" aria-label="本次敏感操作目标">
        <p className="dev-stepup__action">
          本次敏感操作：<b>{target.action}</b>
        </p>
        <p className="dev-stepup__target-line">具体目标：{target.target}</p>
        {target.detail ? <p className="dev-stepup__detail">{target.detail}</p> : null}
      </div>
      <label className="dev-stepup__label" htmlFor={inputId}>
        身份验证器 6 位动态码
      </label>
      <input
        id={inputId}
        className="dev-stepup__input"
        name={inputName}
        type="text"
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={DEVELOPER_STEP_UP_CODE_LENGTH}
        autoComplete="one-time-code"
        placeholder="6 位数字"
        value={code}
        disabled={locked}
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${hintId} ${errorId}` : hintId}
        onChange={(event) => onChange(normalizeStepUpCode(event.target.value))}
      />
      <p id={hintId} className="dev-stepup__hint">
        请先核对上方具体目标，再输入身份验证器中当前 6 位动态码（支持前导零）。动态码只随本次请求头提交，
        不写入请求体、地址或本地存储，也不会自动重试；若提示动态码错误或该时间步已使用，请等待下一码后再试。
      </p>
      {error ? (
        <div id={errorId}>
          <Alert kind="bad">{error}</Alert>
        </div>
      ) : null}
    </div>
  );
}

export type DeveloperSessionRecheckResult = 'valid' | 'invalid' | 'unknown';
export type DeveloperStepUpFailureOutcome =
  | 'stale'
  | 'step-up'
  | 'session-invalid'
  | 'external';

export interface UseDeveloperStepUpOptions {
  /** 仅在 401 经 /me 复核确认会话真实失效（或操作者已切换）时调用；调用方须清屏并回登录。 */
  readonly onSessionInvalid: () => void;
  readonly checkSession?: () => Promise<DeveloperSessionRecheckResult>;
  /**
   * 某些业务页沿用既有的 422 请求校验错误映射（关闭确认并显示安全业务文案）；
   * true 时 422 返回 external，不在此处展示服务端原文。
   */
  readonly treat422AsExternal?: boolean;
}

export interface DeveloperStepUpTicket {
  readonly epoch: number;
}

export interface DeveloperStepUpConsumed {
  readonly totp: string;
  readonly signal: AbortSignal;
}

export interface DeveloperStepUpController {
  readonly code: string;
  readonly error: string | null;
  readonly valid: boolean;
  readonly pending: boolean;
  readonly setCode: (raw: string) => void;
  readonly showError: (message: string | null) => void;
  readonly reset: () => void;
  readonly begin: () => DeveloperStepUpTicket | null;
  readonly consume: (epoch: number) => DeveloperStepUpConsumed | null;
  readonly isCurrent: (epoch: number) => boolean;
  readonly end: (epoch: number) => void;
  readonly handleFailure: (
    epoch: number,
    error: unknown,
  ) => Promise<DeveloperStepUpFailureOutcome>;
}

const defaultDeveloperAuthApi = createDeveloperAuthApi();

async function defaultCheckDeveloperSession(): Promise<DeveloperSessionRecheckResult> {
  try {
    await defaultDeveloperAuthApi.me();
    return 'valid';
  } catch (error) {
    return error instanceof ApiError && error.status === 401 ? 'invalid' : 'unknown';
  }
}

export function useDeveloperStepUp(
  options: UseDeveloperStepUpOptions,
): DeveloperStepUpController {
  const [code, setCodeState] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const epochRef = useRef(0);
  const inFlightRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const ticketRef = useRef<{
    epoch: number;
    totp: string | null;
    controller: AbortController;
  } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlightRef.current = false;
      ticketRef.current = null;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const reset = () => {
    epochRef.current += 1;
    inFlightRef.current = false;
    ticketRef.current = null;
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (!mountedRef.current) return;
    setCodeState('');
    setError(null);
    setPending(false);
  };

  const setCode = (raw: string) => {
    if (!mountedRef.current) return;
    setCodeState(normalizeStepUpCode(raw));
    setError(null);
  };

  const showError = (message: string | null) => {
    if (!mountedRef.current) return;
    setError(message);
  };

  const begin = (): DeveloperStepUpTicket | null => {
    if (!mountedRef.current || inFlightRef.current) return null;
    if (!isStepUpCodeValid(code)) {
      setError(DEVELOPER_STEP_UP_CODE_INVALID_MESSAGE);
      return null;
    }
    const epoch = ++epochRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    ticketRef.current = { epoch, totp: code, controller };
    inFlightRef.current = true;
    setPending(true);
    setCodeState('');
    setError(null);
    return { epoch };
  };

  const consume = (epoch: number): DeveloperStepUpConsumed | null => {
    const ticket = ticketRef.current;
    if (!ticket || ticket.epoch !== epoch || ticket.totp === null) return null;
    const totp = ticket.totp;
    ticket.totp = null;
    return { totp, signal: ticket.controller.signal };
  };

  const isCurrent = (epoch: number) => mountedRef.current && epochRef.current === epoch;

  const end = (epoch: number) => {
    if (!mountedRef.current || epochRef.current !== epoch) return;
    inFlightRef.current = false;
    ticketRef.current = null;
    controllerRef.current = null;
    setPending(false);
  };

  const handleFailure = async (
    epoch: number,
    failure: unknown,
  ): Promise<DeveloperStepUpFailureOutcome> => {
    if (!isCurrent(epoch)) return 'stale';
    if (failure instanceof ApiError && failure.status === 401) {
      let recheck: DeveloperSessionRecheckResult;
      try {
        recheck = await (
          optionsRef.current.checkSession ?? defaultCheckDeveloperSession
        )();
      } catch {
        recheck = 'unknown';
      }
      if (!isCurrent(epoch)) return 'stale';
      if (recheck === 'invalid') {
        reset();
        optionsRef.current.onSessionInvalid();
        return 'session-invalid';
      }
      setError(
        recheck === 'valid'
          ? DEVELOPER_STEP_UP_WAIT_NEXT_CODE_MESSAGE
          : DEVELOPER_STEP_UP_SESSION_RECHECK_FAILED_MESSAGE,
      );
      return 'step-up';
    }
    if (failure instanceof ApiError && failure.status === 422) {
      if (optionsRef.current.treat422AsExternal === true) return 'external';
      setError(describeDeveloperStepUpError(failure));
      return 'step-up';
    }
    if (failure instanceof ApiError && failure.status === 429) {
      setError(describeDeveloperStepUpError(failure));
      return 'step-up';
    }
    return 'external';
  };

  return {
    code,
    error,
    valid: isStepUpCodeValid(code),
    pending,
    setCode,
    showError,
    reset,
    begin,
    consume,
    isCurrent,
    end,
    handleFailure,
  };
}

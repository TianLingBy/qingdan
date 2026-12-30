import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  DEVELOPER_MFA_CHALLENGE_TTL_SECONDS,
  type DeveloperMfaSecurityEvent,
} from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi, type DeveloperAuthApi } from '../../api/developer-auth';
import { Alert, Button, Card, Field, FormGrid, Input } from '../../ui';
import { useDeveloperLogoutAll } from './developer-session';

/**
 * #659 5B：运维账号安全面板（统一导航进入）。
 *
 * - 仅面板打开时调用一次 GET /developer/auth/security-events；不做轮询、不写保活头；
 * - 最多显示 20 条脱敏提醒，固定六类中文 + 上海时间（Asia/Shanghai，UTC+8），含加载/空/错误态；
 * - 重新生成恢复码：显式提示整批旧码作废，核对本人运维密码 + 未使用 6 位动态码（保留前导零），
 *   新的 10 码仅本次显示一次；不自动重试，不写 URL/缓存/存储/日志/剪贴板；
 * - 退出全部设备单独确认，复用原安全退出语义：401 确认失效、网络/5xx/403 未确认清屏并允许手动重试；
 * - 身份变化、401 过期、关闭、卸载、退出与迟到响应均清空或忽略敏感状态。
 */

export const DEVELOPER_SECURITY_EVENT_LIMIT = 20;
/** 新恢复码同样只在本地短时展示（与挑战 300 秒一致），到时/离开/后退即清空。 */
export const DEVELOPER_SECURITY_REGENERATED_DISPLAY_MS =
  DEVELOPER_MFA_CHALLENGE_TTL_SECONDS * 1000;

export const DEVELOPER_SECURITY_EVENT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  login_failure_burst: '连续登录失败',
  new_device_login: '新设备登录',
  recovery_code_used: '使用恢复码',
  factor_rebound: '重新绑定验证器',
  recovery_codes_regenerated: '重新生成恢复码',
  all_sessions_revoked: '退出全部设备',
};

export function securityEventCategoryLabel(category: string): string {
  return DEVELOPER_SECURITY_EVENT_CATEGORY_LABELS[category] ?? '其他安全提醒';
}

const SHANGHAI_TIME_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** 固定格式化为上海时间 YYYY-MM-DD HH:mm:ss；非法时间返回固定中文兜底，不回显原始输入。 */
export function formatDeveloperSecurityTime(occurredAt: string): string {
  const date = new Date(occurredAt);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const parts = SHANGHAI_TIME_FORMATTER.formatToParts(date);
  const valueOf = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${valueOf('year')}-${valueOf('month')}-${valueOf('day')} ${valueOf('hour')}:${valueOf('minute')}:${valueOf('second')}`;
}

export interface DeveloperSecurityRegenerateErrors {
  readonly password?: string;
  readonly code?: string;
}

export function normalizeDeveloperSecurityCode(value: string): string {
  return value.replace(/\s+/g, '');
}

export function validateDeveloperSecurityRegenerateInput(input: {
  readonly password: string;
  readonly code: string;
}): DeveloperSecurityRegenerateErrors {
  const errors: { password?: string; code?: string } = {};
  if (input.password.length === 0) {
    errors.password = '请输入当前运维密码';
  } else if (input.password.length > 128) {
    errors.password = '运维密码长度不能超过 128 位';
  }
  const normalized = normalizeDeveloperSecurityCode(input.code);
  if (!/^\d{6}$/.test(normalized)) {
    errors.code = '请输入 6 位数字动态码（可含前导零）';
  }
  return errors;
}

export type DeveloperSecurityErrorContext = 'events' | 'regenerate';

function retryAfterSecondsFrom(details: unknown): number | null {
  if (typeof details !== 'object' || details === null) return null;
  const raw = (details as Record<string, unknown>).retryAfterSeconds;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.ceil(raw);
}

export function describeDeveloperSecurityProblem(
  title: string,
  desc: string,
): { readonly title: string; readonly desc: string } {
  return { title, desc };
}

export function describeDeveloperSecurityError(
  error: unknown,
  context: DeveloperSecurityErrorContext,
): { readonly title: string; readonly desc: string } {
  if (!(error instanceof ApiError)) {
    return describeDeveloperSecurityProblem('操作未完成', '请稍后手动重试；本页不会自动重发请求。');
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    return describeDeveloperSecurityProblem(
      '登录状态已失效',
      context === 'regenerate'
        ? '请重新登录后再重新生成恢复码；当前页不会保留密码或旧恢复码。'
        : '请重新登录后再查看账号安全提醒。',
    );
  }
  if (error.code === 'FORBIDDEN' || error.status === 403) {
    return describeDeveloperSecurityProblem('当前账号无此操作权限', '请联系平台负责人确认授权。');
  }
  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    const seconds = retryAfterSecondsFrom(error.details);
    const wait =
      seconds === null
        ? '请稍后再试；本页不会自动重试，请等待一段时间后手动重试。'
        : seconds >= 60
          ? `请等待约 ${Math.ceil(seconds / 60)} 分钟后重试；本页不会自动重试。`
          : `请等待约 ${seconds} 秒后重试；本页不会自动重试。`;
    return describeDeveloperSecurityProblem('操作太频繁', wait);
  }
  if (error.code === 'VALIDATION_FAILED' || error.status === 422) {
    return context === 'regenerate'
      ? describeDeveloperSecurityProblem(
          '输入格式不正确',
          '请确认当前运维密码与 6 位数字动态码（可含前导零）后重试。',
        )
      : describeDeveloperSecurityProblem('请求不合法', '请关闭面板后重新打开再试。');
  }
  if (error.code === 'STATE_CONFLICT' || error.status === 409) {
    return describeDeveloperSecurityProblem('当前状态已变化', '请关闭面板后重新登录再试。');
  }
  if (error.status === 0) {
    return describeDeveloperSecurityProblem(
      '无法连接服务',
      '网络连接异常，请检查网络后手动重试；本页不会自动重发请求。',
    );
  }
  return describeDeveloperSecurityProblem('操作未完成', '服务暂时不可用，请稍后手动重试。');
}

export interface DeveloperSecurityPanelProps {
  readonly api?: DeveloperAuthApi;
  readonly identityName?: string;
  readonly onClose: () => void;
}

export function DeveloperSecurityPanel({
  api: providedApi,
  identityName,
  onClose,
}: DeveloperSecurityPanelProps) {
  const apiRef = useRef<DeveloperAuthApi>(providedApi ?? createDeveloperAuthApi());
  const api = apiRef.current;

  const [eventsState, setEventsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [events, setEvents] = useState<readonly DeveloperMfaSecurityEvent[]>([]);
  const [eventsProblem, setEventsProblem] = useState<{ title: string; desc: string } | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);

  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [fieldErrors, setFieldErrors] = useState<DeveloperSecurityRegenerateErrors>({});
  const [regenerateProblem, setRegenerateProblem] = useState<{
    title: string;
    desc: string;
  } | null>(null);
  const [regeneratePending, setRegeneratePending] = useState(false);
  const [regeneratedCodes, setRegeneratedCodes] = useState<readonly string[] | null>(null);

  const [confirmLogoutAll, setConfirmLogoutAll] = useState(false);

  const mountedRef = useRef(true);
  const eventsLoadedRef = useRef(false);
  const eventsSeqRef = useRef(0);
  const regenSeqRef = useRef(0);
  const regenPendingRef = useRef(false);
  const identityRef = useRef(identityName);
  const codesDeadlineRef = useRef<number | null>(null);
  const expireRegeneratedRef = useRef<() => void>(() => {});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const logoutAll = useDeveloperLogoutAll(() => api.logoutAll());

  const isCurrentRegenerate = (seq: number) =>
    mountedRef.current && regenSeqRef.current === seq;
  const isCurrentEvents = (seq: number) =>
    mountedRef.current && eventsSeqRef.current === seq;

  const resetRegenerateSensitive = () => {
    regenSeqRef.current += 1;
    regenPendingRef.current = false;
    codesDeadlineRef.current = null;
    if (!mountedRef.current) return;
    setRegeneratePending(false);
    setRegeneratedCodes(null);
    setPassword('');
    setCode('');
    setFieldErrors({});
  };

  const loadEvents = async () => {
    const seq = ++eventsSeqRef.current;
    setEventsState('loading');
    setEventsProblem(null);
    try {
      const result = await api.securityEvents();
      if (!isCurrentEvents(seq)) return;
      const items = Array.isArray(result.items)
        ? result.items.slice(0, DEVELOPER_SECURITY_EVENT_LIMIT)
        : [];
      setEvents(items);
      setEventsState('ready');
      setSessionExpired(false);
    } catch (error) {
      if (!isCurrentEvents(seq)) return;
      setEvents([]);
      setEventsProblem(describeDeveloperSecurityError(error, 'events'));
      setEventsState('error');
      if (error instanceof ApiError && error.status === 401) {
        setSessionExpired(true);
        resetRegenerateSensitive();
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!eventsLoadedRef.current) {
      eventsLoadedRef.current = true;
      void loadEvents();
    }
    // 仅打开面板时读取一次，不轮询、不保活。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (identityRef.current === identityName) return;
    identityRef.current = identityName;
    eventsSeqRef.current += 1;
    resetRegenerateSensitive();
    setRegenerateProblem(null);
    setRegeneratePending(false);
    setConfirmLogoutAll(false);
    setEvents([]);
    setEventsProblem(null);
    setSessionExpired(false);
    setEventsState('loading');
    void loadEvents();
    // 身份变化即清空敏感状态并重新读取本人提醒。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityName]);

  const expireRegeneratedDisplay = () => {
    codesDeadlineRef.current = null;
    regenSeqRef.current += 1;
    regenPendingRef.current = false;
    if (!mountedRef.current) return;
    setRegeneratePending(false);
    setRegeneratedCodes(null);
    setPassword('');
    setCode('');
    setFieldErrors({});
    setRegenerateProblem({
      title: '恢复码显示已超时',
      desc: '为减少敏感信息停留，新的恢复码已从页面清除；如未保存，请重新生成恢复码（会再次作废最近一批）。',
    });
  };
  expireRegeneratedRef.current = expireRegeneratedDisplay;

  useEffect(() => {
    if (!regeneratedCodes || regeneratedCodes.length === 0) return;
    const deadline = codesDeadlineRef.current;
    if (deadline === null) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      expireRegeneratedRef.current();
      return;
    }
    const timer = setTimeout(() => expireRegeneratedRef.current(), remaining);
    return () => clearTimeout(timer);
  }, [regeneratedCodes]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const checkCodesExpiry = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const deadline = codesDeadlineRef.current;
      if (deadline !== null && Date.now() >= deadline) expireRegeneratedRef.current();
    };
    const clearSensitiveOnLeave = () => {
      regenSeqRef.current += 1;
      regenPendingRef.current = false;
      codesDeadlineRef.current = null;
      if (mountedRef.current) {
        setRegeneratePending(false);
        setRegeneratedCodes(null);
        setPassword('');
        setCode('');
        setFieldErrors({});
        setRegenerateProblem(null);
      }
      onCloseRef.current();
    };
    const onPageHide = () => clearSensitiveOnLeave();
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) clearSensitiveOnLeave();
    };
    document.addEventListener('visibilitychange', checkCodesExpiry);
    window.addEventListener('focus', checkCodesExpiry);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', checkCodesExpiry);
      window.removeEventListener('focus', checkCodesExpiry);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearSensitiveAndClose = () => {
    resetRegenerateSensitive();
    setRegenerateProblem(null);
    setConfirmLogoutAll(false);
    onClose();
  };

  const handleRegenerate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (regenPendingRef.current) return;
    const validation = validateDeveloperSecurityRegenerateInput({ password, code });
    setRegenerateProblem(null);
    if (validation.password || validation.code) {
      setFieldErrors(validation);
      return;
    }
    const normalizedCode = normalizeDeveloperSecurityCode(code);
    const submittedPassword = password;
    setFieldErrors({});
    // 提交后立即清空页面输入，避免密码/动态码留在 DOM 或状态里。
    setPassword('');
    setCode('');
    const seq = ++regenSeqRef.current;
    regenPendingRef.current = true;
    setRegeneratePending(true);
    try {
      const result = await api.mfaRegenerate({
        password: submittedPassword,
        code: normalizedCode,
      });
      if (!isCurrentRegenerate(seq)) return;
      const codes = Array.isArray(result.recoveryCodes)
        ? result.recoveryCodes.slice(0, 10)
        : [];
      codesDeadlineRef.current =
        codes.length > 0 ? Date.now() + DEVELOPER_SECURITY_REGENERATED_DISPLAY_MS : null;
      setRegeneratedCodes(codes);
      setRegenerateProblem(null);
      setSessionExpired(false);
    } catch (error) {
      if (!isCurrentRegenerate(seq)) return;
      codesDeadlineRef.current = null;
      setRegeneratedCodes(null);
      setRegenerateProblem(describeDeveloperSecurityError(error, 'regenerate'));
      if (error instanceof ApiError && error.status === 401) {
        setSessionExpired(true);
        resetRegenerateSensitive();
      }
    } finally {
      if (regenSeqRef.current === seq) {
        regenPendingRef.current = false;
        if (mountedRef.current) setRegeneratePending(false);
      }
    }
  };

  const handleConfirmLogoutAll = () => {
    setConfirmLogoutAll(false);
    resetRegenerateSensitive();
    setRegenerateProblem(null);
    setEvents([]);
    setEventsProblem(null);
    logoutAll.logoutAll();
  };

  if (logoutAll.status !== 'idle') {
    return (
      <div className="dev-sec__overlay" role="dialog" aria-modal="true" aria-label="退出全部设备">
        <Card className="dev-sec__card">
          <div className="dev-sec__head">
            <div>
              <h3>退出全部设备</h3>
              <small>独立运维会话</small>
            </div>
          </div>
          <div className="dev-sec__body">
            {logoutAll.status === 'pending' ? (
              <>
                <p className="dev-sec__lead">正在退出全部运维设备…</p>
                <p className="dev-sec__hint">正在等待服务端确认退出，确认前请勿离开设备。</p>
              </>
            ) : (
              <>
                <Alert kind="bad">
                  {logoutAll.errorMessage ?? '未确认退出，请勿离开设备。请检查网络后重试退出。'}
                </Alert>
                <p className="dev-sec__hint">
                  当前页面已清空旧数据；退出请求不会自动重试，请确认网络或服务状态后手动重试。
                </p>
                <div className="dev-sec__actions">
                  <Button variant="pri" onClick={logoutAll.retryLogoutAll}>
                    重试退出
                  </Button>
                </div>
              </>
            )}
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="dev-sec__overlay">
      <div className="dev-sec__card" role="dialog" aria-modal="true" aria-label="账号安全">
        <div className="dev-sec__head">
          <div>
            <h3>账号安全</h3>
            {identityName && <small>当前账号：{identityName}</small>}
          </div>
          <Button variant="sm" onClick={clearSensitiveAndClose}>
            关闭
          </Button>
        </div>
        <div className="dev-sec__body">
          {sessionExpired && (
            <>
              <Alert kind="bad">登录状态已失效，请重新登录后再继续。</Alert>
              <div className="dev-sec__actions">
                <Button
                  variant="pri"
                  onClick={() => {
                    if (typeof window !== 'undefined') window.location.assign('/developer/login');
                  }}
                >
                  重新登录
                </Button>
              </div>
            </>
          )}

          <section className="dev-sec__section">
            <h4>登录安全提醒</h4>
            <p className="dev-sec__hint">
              仅显示本人最近最多 20 条脱敏提醒；时间均为上海时间（UTC+8），仅打开面板时读取，不做轮询保活。
            </p>
            {eventsState === 'loading' && <p className="dev-sec__hint">正在加载安全提醒…</p>}
            {eventsState === 'error' && eventsProblem && (
              <>
                <Alert kind="warn">
                  <div>{eventsProblem.title}</div>
                  <div className="muted">{eventsProblem.desc}</div>
                </Alert>
                <div className="dev-sec__actions">
                  <Button variant="sm" onClick={() => void loadEvents()}>
                    重试加载
                  </Button>
                </div>
              </>
            )}
            {eventsState === 'ready' && events.length === 0 && (
              <p className="dev-sec__empty">暂无安全提醒</p>
            )}
            {eventsState === 'ready' && events.length > 0 && (
              <ul className="dev-sec__events" data-testid="security-events" aria-label="登录安全提醒">
                {events.map((item, index) => (
                  <li key={`${item.occurredAt}-${index}`} className="dev-sec__event">
                    <span className="dev-sec__event-label">
                      {securityEventCategoryLabel(item.category)}
                    </span>
                    <time className="dev-sec__event-time" dateTime={item.occurredAt}>
                      {formatDeveloperSecurityTime(item.occurredAt)}
                    </time>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="dev-sec__section">
            <h4>重新生成恢复码</h4>
            {regeneratedCodes ? (
              <>
                <Alert kind="warn">
                  <div>新的 10 个恢复码仅本次显示，请立即离线保存；关闭后无法再次查看。</div>
                  <div className="muted">当前全部旧恢复码已整批作废，旧码不可再使用。</div>
                </Alert>
                <ol
                  className="dev-sec__codes"
                  data-testid="regenerated-recovery-codes"
                  aria-label="新的恢复码"
                >
                  {regeneratedCodes.map((item, index) => (
                    <li key={index}>
                      <code>{item}</code>
                    </li>
                  ))}
                </ol>
                <p className="dev-sec__hint">
                  不要截图、复制或发送给他人；本页不提供剪贴板写入，也不会缓存或再次显示这些恢复码。
                </p>
              </>
            ) : (
              <>
                <Alert kind="warn">
                  <div>重新生成会立即整批作废当前全部旧恢复码，旧码将无法再使用。</div>
                  <div className="muted">
                    需要核对本人运维密码与一个未使用的 6 位动态码；请确认后再提交。
                  </div>
                </Alert>
                {regenerateProblem && (
                  <Alert kind="warn">
                    <div>{regenerateProblem.title}</div>
                    <div className="muted">{regenerateProblem.desc}</div>
                  </Alert>
                )}
                <form className="dev-sec__form" onSubmit={handleRegenerate} noValidate>
                  <FormGrid>
                    <Field label="运维密码" required error={fieldErrors.password}>
                      <Input
                        name="password"
                        type="password"
                        value={password}
                        onChange={(value) => {
                          setPassword(value);
                          setFieldErrors((current) => ({ ...current, password: undefined }));
                          setRegenerateProblem(null);
                        }}
                        placeholder="当前运维密码"
                        disabled={regeneratePending}
                        error={Boolean(fieldErrors.password)}
                      />
                    </Field>
                    <Field label="动态码" required error={fieldErrors.code}>
                      <Input
                        name="code"
                        type="text"
                        value={code}
                        onChange={(value) => {
                          setCode(value);
                          setFieldErrors((current) => ({ ...current, code: undefined }));
                          setRegenerateProblem(null);
                        }}
                        placeholder="6 位数字（可含前导零）"
                        disabled={regeneratePending}
                        error={Boolean(fieldErrors.code)}
                      />
                    </Field>
                  </FormGrid>
                  <p className="dev-sec__hint">
                    动态码保留前导零；提交后页面立即清空密码与动态码输入，不自动重试、不写入存储。
                  </p>
                  <div className="dev-sec__actions">
                    <Button type="submit" variant="pri" disabled={regeneratePending}>
                      {regeneratePending ? '重新生成中…' : '重新生成恢复码'}
                    </Button>
                  </div>
                </form>
              </>
            )}
          </section>

          <section className="dev-sec__section">
            <h4>退出全部设备</h4>
            <p className="dev-sec__hint">
              退出本人全部运维设备会立即撤销所有运维会话（包括当前会话），不会影响员工会话。
            </p>
            {!confirmLogoutAll ? (
              <div className="dev-sec__actions">
                <Button variant="danger" onClick={() => setConfirmLogoutAll(true)}>
                  退出全部设备
                </Button>
              </div>
            ) : (
              <div className="dev-sec__confirm">
                <Alert kind="warn">确认退出本人全部运维设备？当前运维会话也会失效。</Alert>
                <div className="dev-sec__actions">
                  <Button variant="danger" onClick={handleConfirmLogoutAll}>
                    确认退出全部设备
                  </Button>
                  <Button variant="sm" onClick={() => setConfirmLogoutAll(false)}>
                    取消
                  </Button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

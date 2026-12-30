import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  DEVELOPER_MFA_CHALLENGE_TTL_SECONDS,
  type DeveloperMfaNext,
} from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import {
  createDeveloperAuthApi,
  type DeveloperAuthApi,
  type DeveloperPasswordLoginInput,
} from '../../api/developer-auth';
import { Alert, Button, Card, CardHeader, Field, FormGrid, Input } from '../../ui';
import { LoginInteractiveStage } from '../../components/LoginInteractiveStage';
import { clearDeveloperCaches } from './developer-cache';
import { developerLandingPath } from './developer-ops-rules';
import { useDeveloperLogout } from './developer-session';
import {
  DeveloperMfaPanel,
  type DeveloperAuthProblem,
  type DeveloperMfaIdentity,
} from './DeveloperMfaPanel';
import './CustomerDirectoryPage.css';
import './DeveloperOps.css';

export type { DeveloperAuthProblem } from './DeveloperMfaPanel';

/**
 * 开发者后台独立运维登录（/developer/login，#659 公网双重验证）：
 *
 * - 仅运维密码登录：页面不提供短信登录，也没有员工登录/员工会话降级；
 * - password/login 与首改只接收下一步（Next），不签发会话；首改只发 { newPassword }；
 * - 按下一步进入 DeveloperMfaPanel：首改→扫码/手动密钥→6 位动态码→一次 10 个恢复码→
 *   明确确认已离线保存后 ack→按实际授权落点；已绑定支持动态码或恢复码重新绑定；
 * - 不在页面输出验证码/密码/凭据，不在 URL/缓存/存储/剪贴板/日志留存敏感材料；
 * - 401 与 403 文案分开；取消/断网/429/过期只允许手动重试，不自动重发敏感请求；
 * - 无可访问 scope 时停留在无可访问页面，不显示任何后台数据，仍可退出当前会话。
 */

export const DEVELOPER_PASSWORD_MIN_LENGTH = 8;
export const DEVELOPER_PASSWORD_MAX_LENGTH = 128;
/** 本地挑战截止与契约 300 秒一致；仅为本地清屏，不替代服务端失效。 */
export const DEVELOPER_CHALLENGE_DEADLINE_MS = DEVELOPER_MFA_CHALLENGE_TTL_SECONDS * 1000;

export function validateDeveloperPasswordInput(input: {
  readonly phone: string;
  readonly password: string;
}): DeveloperPasswordLoginErrors {
  const errors: { phone?: string; password?: string } = {};
  if (!/^1[0-9]{10}$/.test(input.phone)) {
    errors.phone = '手机号必须是 11 位数字、以 1 开头';
  }
  if (input.password.length === 0) {
    errors.password = '请输入密码';
  }
  return errors;
}

export interface DeveloperPasswordLoginErrors {
  readonly phone?: string;
  readonly password?: string;
}

export interface DeveloperPasswordChangeErrors {
  readonly newPassword?: string;
  readonly confirmPassword?: string;
}

/** 运维密码登录表单校验：11 位手机号 + 非空密码。 */
export function validateDeveloperPasswordLoginInput(input: {
  readonly phone: string;
  readonly password: string;
}): DeveloperPasswordLoginErrors {
  return validateDeveloperPasswordInput(input);
}

/** 首次登录 / 重置后的改密本地校验：8–128 位、两次一致；临时密码复用由服务端权威校验。 */
export function validateDeveloperPasswordChangeInput(input: {
  readonly newPassword: string;
  readonly confirmPassword: string;
}): DeveloperPasswordChangeErrors {
  const errors: { newPassword?: string; confirmPassword?: string } = {};
  if (input.newPassword.length === 0) {
    errors.newPassword = '请输入新密码';
  } else if (
    input.newPassword.length < DEVELOPER_PASSWORD_MIN_LENGTH ||
    input.newPassword.length > DEVELOPER_PASSWORD_MAX_LENGTH ||
    input.newPassword.trim().length < DEVELOPER_PASSWORD_MIN_LENGTH
  ) {
    errors.newPassword = `新密码需为 ${DEVELOPER_PASSWORD_MIN_LENGTH}–${DEVELOPER_PASSWORD_MAX_LENGTH} 位`;
  }
  if (input.confirmPassword.length === 0) {
    errors.confirmPassword = '请再次输入新密码';
  } else if (input.confirmPassword !== input.newPassword) {
    errors.confirmPassword = '两次输入的新密码不一致';
  }
  return errors;
}

function readDeveloperErrorField(details: unknown): string | null {
  if (typeof details !== 'object' || details === null) return null;
  const record = details as Record<string, unknown>;
  const direct = record.field;
  if (direct === 'phone' || direct === 'password' || direct === 'newPassword') {
    return direct;
  }
  const issues = record.issues;
  if (Array.isArray(issues)) {
    for (const issue of issues) {
      if (typeof issue === 'object' && issue !== null) {
        const path = (issue as Record<string, unknown>).path;
        if (path === 'phone' || path === 'password' || path === 'newPassword') {
          return path;
        }
      }
    }
  }
  return null;
}

/**
 * 运维密码登录错误文案：
 *   - 401 统一「手机号或密码不正确」，不暴露账号是否存在；
 *   - 403 说明开关未开启或无权限；429 提示稍后再试；422 指到具体输入；
 *   - 不引导短信登录或员工登录，不自动重试。
 */
export function describeDeveloperPasswordLoginError(error: unknown): DeveloperAuthProblem {
  if (!(error instanceof ApiError)) {
    return { title: '登录失败', desc: '请稍后手动重试。' };
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    return { title: '手机号或密码不正确', desc: '请确认手机号和密码后重试；连续输错会暂时无法登录。' };
  }
  if (error.code === 'FORBIDDEN' || error.status === 403) {
    return {
      title: '运维密码登录未开启或无权限',
      desc: '运维密码登录暂未开启，或当前账号没有权限；请联系平台负责人。',
    };
  }
  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    return { title: '操作太频繁', desc: '尝试次数过多，请稍后再试；本页不会自动重试。' };
  }
  if (error.code === 'VALIDATION_FAILED' || error.status === 422) {
    const field = readDeveloperErrorField(error.details);
    if (field === 'phone') {
      return { title: '手机号不正确', desc: '请输入 11 位数字手机号。' };
    }
    if (field === 'password') {
      return { title: '请输入密码', desc: '密码不能为空。' };
    }
    return { title: '输入内容不合法', desc: '请检查手机号与密码后重试。' };
  }
  if (error.status === 0) {
    return { title: '无法连接服务', desc: '网络连接异常，请检查网络后重试；本页不会自动重发请求。' };
  }
  return { title: '登录失败', desc: '请稍后手动重试。' };
}

/** 改密错误文案：401 不暴露账号是否存在；422 指向新密码规则；不出现短信/员工登录。 */
export function describeDeveloperPasswordChangeError(error: unknown): DeveloperAuthProblem {
  if (!(error instanceof ApiError)) {
    return { title: '修改密码失败', desc: '请稍后手动重试。' };
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    return {
      title: '修改密码验证已失效',
      desc: '当前改密挑战无效或已过期，请取消并返回重新登录后重试。',
    };
  }
  if (error.code === 'FORBIDDEN' || error.status === 403) {
    return {
      title: '运维密码登录未开启或无权限',
      desc: '运维密码登录暂未开启，或当前账号没有权限；请联系平台负责人。',
    };
  }
  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    return { title: '操作太频繁', desc: '尝试次数过多，请稍后再试；本页不会自动重试。' };
  }
  if (error.code === 'VALIDATION_FAILED' || error.status === 422) {
    const field = readDeveloperErrorField(error.details);
    if (field === 'newPassword') {
      return {
        title: '新密码不符合要求',
        desc: '新密码需为 8–128 位，且不能与临时密码相同。',
      };
    }
    return {
      title: '新密码不符合要求',
      desc: '新密码需为 8–128 位，且不能与临时密码相同。',
    };
  }
  if (error.status === 0) {
    return { title: '无法连接服务', desc: '网络连接异常，请检查网络后重试；本页不会自动重发请求。' };
  }
  return { title: '修改密码失败', desc: '请稍后手动重试。' };
}

export interface DeveloperPasswordLoginFormProps {
  readonly onLogin: (input: DeveloperPasswordLoginInput) => Promise<DeveloperMfaNext['status']>;
}

/** 运维密码登录表单：只有手机号 + 密码；不提供短信入口或验证码字段。 */
export function DeveloperPasswordLoginForm({ onLogin }: DeveloperPasswordLoginFormProps) {
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<DeveloperPasswordLoginErrors>({});
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current) return;
    const input = { phone: phone.trim(), password };
    const errors = validateDeveloperPasswordLoginInput(input);
    setProblem(null);
    if (errors.phone || errors.password) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    pendingRef.current = true;
    setPending(true);
    try {
      await onLogin(input);
    } catch (error) {
      if (mountedRef.current) setProblem(describeDeveloperPasswordLoginError(error));
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setPending(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="开发者登录"
        hint="仅支持运维账号密码登录；首次登录或重置后需先设置新密码并绑定身份验证器"
      />
      <form className="dev-cust__section dev-mfa__password-form" onSubmit={handleSubmit} noValidate>
        <FormGrid>
          <Field label="手机号" required error={fieldErrors.phone}>
            <Input
              name="phone"
              type="tel"
              value={phone}
              onChange={(value) => {
                setPhone(value);
                setFieldErrors((current) => ({ ...current, phone: undefined }));
                setProblem(null);
              }}
              placeholder="11 位手机号"
              disabled={pending}
              error={Boolean(fieldErrors.phone)}
            />
          </Field>
          <Field label="密码" required error={fieldErrors.password}>
            <Input
              name="password"
              type="password"
              value={password}
              onChange={(value) => {
                setPassword(value);
                setFieldErrors((current) => ({ ...current, password: undefined }));
                setProblem(null);
              }}
              placeholder="运维密码"
              disabled={pending}
              error={Boolean(fieldErrors.password)}
            />
          </Field>
        </FormGrid>
        {problem && (
          <Alert kind="warn">
            <div>{problem.title}</div>
            <div className="muted">{problem.desc}</div>
          </Alert>
        )}
        <div className="dev-cust__section-h">
          <Button type="submit" variant="pri" disabled={pending}>
            {pending ? '验证中…' : '下一步'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export interface DeveloperPasswordChangeFormProps {
  readonly onSubmit: (newPassword: string) => Promise<void>;
  readonly onBack?: () => void;
}

/**
 * 首次 / 重置后的强制改密表单：新密码 + 确认新密码；提交只发 { newPassword }。
 * 不接收/不保存原临时密码或手机号，防复用由服务端权威校验并给出明确提示。
 */
export function DeveloperPasswordChangeForm({
  onSubmit,
  onBack,
}: DeveloperPasswordChangeFormProps) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<DeveloperPasswordChangeErrors>({});
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current) return;
    const errors = validateDeveloperPasswordChangeInput({
      newPassword,
      confirmPassword,
    });
    setProblem(null);
    if (errors.newPassword || errors.confirmPassword) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    pendingRef.current = true;
    setPending(true);
    try {
      await onSubmit(newPassword);
    } catch (error) {
      if (mountedRef.current) setProblem(describeDeveloperPasswordChangeError(error));
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setPending(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="设置新密码"
        hint="首次登录或重置后需先设置新密码（8–128 位，两次一致；不能与临时密码相同，由服务端校验）"
      />
      <form className="dev-cust__section dev-mfa__password-form" onSubmit={handleSubmit} noValidate>
        <FormGrid>
          <Field label="新密码" required error={fieldErrors.newPassword}>
            <Input
              name="newPassword"
              type="password"
              value={newPassword}
              onChange={(value) => {
                setNewPassword(value);
                setFieldErrors((current) => ({ ...current, newPassword: undefined }));
                setProblem(null);
              }}
              placeholder="8–128 位新密码"
              disabled={pending}
              error={Boolean(fieldErrors.newPassword)}
            />
          </Field>
          <Field label="确认新密码" required error={fieldErrors.confirmPassword}>
            <Input
              name="confirmPassword"
              type="password"
              value={confirmPassword}
              onChange={(value) => {
                setConfirmPassword(value);
                setFieldErrors((current) => ({ ...current, confirmPassword: undefined }));
                setProblem(null);
              }}
              placeholder="再输入一遍新密码"
              disabled={pending}
              error={Boolean(fieldErrors.confirmPassword)}
            />
          </Field>
        </FormGrid>
        <p className="dev-mfa__hint">
          新密码不能与临时密码相同（提交后由服务端校验）；关闭、超时或离开后需返回登录，本页不保留原临时密码或手机号。
        </p>
        {problem && (
          <Alert kind="warn">
            <div>{problem.title}</div>
            <div className="muted">{problem.desc}</div>
          </Alert>
        )}
        <div className="dev-cust__section-h">
          <Button type="submit" variant="pri" disabled={pending}>
            {pending ? '提交中…' : '确认修改'}
          </Button>
          {onBack && (
            <Button variant="sm" onClick={onBack}>
              取消并返回登录
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}

type DeveloperLoginStep = 'password' | 'change' | 'mfa';

export function DeveloperLoginPage({ api = createDeveloperAuthApi() }: { readonly api?: DeveloperAuthApi }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [optionsState, setOptionsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [optionsProblem, setOptionsProblem] = useState<DeveloperAuthProblem | null>(null);
  const [step, setStep] = useState<DeveloperLoginStep>('password');
  const [mfaNext, setMfaNext] = useState<'enrollment_required' | 'totp_required' | null>(null);
  const [challengeDeadlineAt, setChallengeDeadlineAt] = useState<number | null>(null);
  const [mfaFlowKey, setMfaFlowKey] = useState(0);
  const [passwordFormKey, setPasswordFormKey] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState<{ readonly name: string } | null>(null);

  const mountedRef = useRef(true);
  const optionsLoadedRef = useRef(false);
  const optionsSeqRef = useRef(0);
  const pageEpochRef = useRef(0);
  const challengeDeadlineRef = useRef<number | null>(null);
  const resetToPasswordRef = useRef<(message?: string | null) => void>(() => {});
  const leftPageRef = useRef(false);

  const updateChallengeDeadline = (deadline: number | null) => {
    challengeDeadlineRef.current = deadline;
    setChallengeDeadlineAt(deadline);
  };

  const loadLoginOptions = async () => {
    const seq = ++optionsSeqRef.current;
    setOptionsState('loading');
    setOptionsProblem(null);
    try {
      const result = await api.loginOptions();
      if (!mountedRef.current || seq !== optionsSeqRef.current) return;
      setPasswordEnabled(result.passwordLoginEnabled === true);
      setOptionsState('ready');
    } catch {
      if (!mountedRef.current || seq !== optionsSeqRef.current) return;
      setPasswordEnabled(false);
      setOptionsState('error');
      setOptionsProblem({ title: '无法加载登录方式', desc: '请检查网络后手动重试。' });
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    if (!optionsLoadedRef.current) {
      optionsLoadedRef.current = true;
      void loadLoginOptions();
    }
    return () => {
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout: logoutNoAccessAccount,
    retryLogout: retryLogoutNoAccess,
  } = useDeveloperLogout({
    logoutFn: () => api.logout(),
    onConfirmed: () => {
      clearDeveloperCaches(queryClient);
      pageEpochRef.current += 1;
      updateChallengeDeadline(null);
      setNoAccess(null);
      setStep('password');
      setMfaNext(null);
      setPasswordFormKey((key) => key + 1);
      setNotice('已退出开发者登录，请使用有权限的账号重新登录。');
    },
  });

  const resetToPassword = (message: string | null = null) => {
    pageEpochRef.current += 1;
    updateChallengeDeadline(null);
    setNoAccess(null);
    setStep('password');
    setMfaNext(null);
    setPasswordFormKey((key) => key + 1);
    setNotice(message);
  };

  const completeLogin = async (identity: DeveloperMfaIdentity) => {
    pageEpochRef.current += 1;
    updateChallengeDeadline(null);
    setMfaNext(null);
    setPasswordFormKey((key) => key + 1);
    clearDeveloperCaches(queryClient);
    const landing = developerLandingPath(identity.scopes);
    if (landing === null) {
      setNotice(null);
      setStep('password');
      setNoAccess({ name: identity.name });
      return;
    }
    setNotice(null);
    setNoAccess(null);
    await navigate({ to: landing, replace: true });
  };

  const handlePasswordLogin = async (input: DeveloperPasswordLoginInput) => {
    const epoch = ++pageEpochRef.current;
    setNotice(null);
    setNoAccess(null);
    const result = await api.passwordLogin(input);
    if (!mountedRef.current || pageEpochRef.current !== epoch) return result.status;
    // 第一步成功建立 300 秒挑战；不保存手机号或原密码。
    updateChallengeDeadline(Date.now() + DEVELOPER_CHALLENGE_DEADLINE_MS);
    if (result.status === 'password_change_required') {
      setStep('change');
    } else {
      setMfaNext(result.status);
      setMfaFlowKey((key) => key + 1);
      setStep('mfa');
    }
    return result.status;
  };

  const handlePasswordChange = async (newPassword: string) => {
    const epoch = ++pageEpochRef.current;
    const result = await api.passwordChange({ newPassword });
    if (!mountedRef.current || pageEpochRef.current !== epoch) return;
    if (result.status === 'password_change_required') {
      resetToPassword('当前状态需要重新登录，请重试。');
      return;
    }
    // 强改成功轮换到下一挑战：按新挑战重新计 300 秒本地截止。
    updateChallengeDeadline(Date.now() + DEVELOPER_CHALLENGE_DEADLINE_MS);
    setMfaNext(result.status);
    setMfaFlowKey((key) => key + 1);
    setStep('mfa');
  };

  const handleCancelMfa = async () => {
    resetToPassword('已取消验证并清除本页验证信息，请重新登录。');
    const epoch = pageEpochRef.current;
    try {
      await api.mfaCancel();
    } catch {
      if (mountedRef.current && pageEpochRef.current === epoch) {
        setNotice(
          '已清除本页验证信息；服务端确认失败时旧挑战会在 5 分钟内失效，请稍后重试登录。',
        );
      }
    }
  };

  const beginNoAccessLogout = () => {
    if (logoutStatus === 'pending') return;
    setNotice(null);
    logoutNoAccessAccount();
  };

  const retryNoAccessLogout = () => {
    if (logoutStatus === 'pending') return;
    setNotice(null);
    retryLogoutNoAccess();
  };

  resetToPasswordRef.current = resetToPassword;

  useEffect(() => {
    if (challengeDeadlineAt === null || noAccess || step === 'password') return;
    const remaining = challengeDeadlineAt - Date.now();
    const expire = () => resetToPasswordRef.current('登录验证已超时，请重新登录。');
    if (remaining <= 0) {
      expire();
      return;
    }
    const timer = setTimeout(expire, remaining);
    return () => clearTimeout(timer);
  }, [challengeDeadlineAt, noAccess, step]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const checkExpiryOnReturn = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const deadline = challengeDeadlineRef.current;
      if (deadline !== null && Date.now() >= deadline) {
        resetToPasswordRef.current('登录验证已超时，请重新登录。');
      }
    };
    const clearSensitiveOnLeave = () => {
      leftPageRef.current = true;
      resetToPasswordRef.current('已清除本页验证信息，请重新登录。');
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted || leftPageRef.current) {
        leftPageRef.current = false;
        resetToPasswordRef.current('已清除本页验证信息，请重新登录。');
      }
    };
    document.addEventListener('visibilitychange', checkExpiryOnReturn);
    window.addEventListener('focus', checkExpiryOnReturn);
    window.addEventListener('pagehide', clearSensitiveOnLeave);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', checkExpiryOnReturn);
      window.removeEventListener('focus', checkExpiryOnReturn);
      window.removeEventListener('pagehide', clearSensitiveOnLeave);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  const bgTone = optionsProblem ? 'error' : 'neutral';
  const noticeKind = notice && (notice.includes('超时') || notice.includes('清除')) ? 'warn' : 'ok';

  return (
    <LoginInteractiveStage tone={bgTone}>
      <div className="lg-wrap">
        <aside className="lg-brand">
          <div className="lg-brand-top">
            <div className="lg-mark">轻</div>
            <div className="lg-brand-meta">
              <span className="lg-brand-name">轻单</span>
              <span className="lg-brand-tag">开发者后台</span>
            </div>
          </div>
          <h1 className="lg-slogan">
            运维后台
            <br />与<em>身份验证</em>入口
          </h1>
          <p className="lg-brand-desc">独立运维会话与双重验证，用于管理客户目录、授权与运维审计。</p>
          <div className="lg-foot">QINGDAN · DEVELOPER CONSOLE</div>
        </aside>

        <main className="lg-formpane" data-lg-card>
          {noAccess ? (
            <div className="lg-dev-form">
              {logoutStatus === 'pending' ? (
                <>
                  <h2>正在退出开发者登录…</h2>
                  <p className="lg-lead">正在等待服务端确认退出，确认前请勿离开设备。</p>
                </>
              ) : logoutStatus === 'failed' ? (
                <>
                  <h2>退出未确认</h2>
                  <Alert kind="bad">
                    {logoutError ?? '未确认退出，请勿离开设备。请检查网络后重试退出。'}
                  </Alert>
                  <p className="lg-lead">
                    当前账号仍可能处于登录状态；请确认网络或服务状态后手动重试退出，退出请求不会自动重试。
                  </p>
                  <div className="lg-dev-submit">
                    <Button variant="pri" disabled={false} onClick={retryNoAccessLogout}>
                      重试退出
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <h2>无可访问功能</h2>
                  <p className="lg-lead">
                    当前开发者账号没有可访问的运维功能，请联系平台负责人授予相应权限后重新登录。
                  </p>
                  <Alert kind="warn">
                    已登录账号：{noAccess.name}。该账号的授权不包含任何可进入的开发者后台页面。
                  </Alert>
                  <div className="lg-dev-submit">
                    <Button variant="pri" disabled={false} onClick={beginNoAccessLogout}>
                      退出开发者登录
                    </Button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="dev-mfa__flow">
              {notice && <Alert kind={noticeKind}>{notice}</Alert>}
              {step === 'password' &&
                (optionsState === 'loading' ? (
                  <div className="lg-dev-form">
                    <h2>开发者登录</h2>
                    <p className="lg-lead">正在检查运维登录方式…</p>
                  </div>
                ) : optionsState === 'error' ? (
                  <div className="lg-dev-form">
                    <h2>开发者登录</h2>
                    <Alert kind="warn">
                      <div>{optionsProblem?.title ?? '无法加载登录方式'}</div>
                      <div className="muted">{optionsProblem?.desc ?? '请检查网络后手动重试。'}</div>
                    </Alert>
                    <div className="lg-dev-submit">
                      <Button variant="pri" onClick={() => void loadLoginOptions()}>
                        重新加载
                      </Button>
                    </div>
                  </div>
                ) : !passwordEnabled ? (
                  <div className="lg-dev-form">
                    <h2>开发者登录</h2>
                    <p className="lg-lead">当前仅支持运维账号密码登录。</p>
                    <Alert kind="warn">运维密码登录未开启，请联系平台负责人。</Alert>
                  </div>
                ) : (
                  <DeveloperPasswordLoginForm key={passwordFormKey} onLogin={handlePasswordLogin} />
                ))}
              {step === 'change' && (
                <DeveloperPasswordChangeForm
                  onSubmit={handlePasswordChange}
                  onBack={() => {
                    void handleCancelMfa();
                  }}
                />
              )}
              {step === 'mfa' && mfaNext && (
                <DeveloperMfaPanel
                  key={mfaFlowKey}
                  api={api}
                  initialNext={mfaNext}
                  onVerified={completeLogin}
                  onCancel={handleCancelMfa}
                  onChallengeRotated={() => {
                    updateChallengeDeadline(Date.now() + DEVELOPER_CHALLENGE_DEADLINE_MS);
                  }}
                />
              )}
              {step === 'password' && optionsState === 'ready' && passwordEnabled && (
                <p className="lg-hint lg-hint--foot">
                  仅限已授权运维账号，使用独立 HttpOnly 会话与身份验证器。
                </p>
              )}
            </div>
          )}
        </main>
      </div>
    </LoginInteractiveStage>
  );
}

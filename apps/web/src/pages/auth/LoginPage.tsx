import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { LoginFieldShell, LoginFormShell } from '../../components/LoginFormPrimitives';
import { LoginInteractiveStage } from '../../components/LoginInteractiveStage';
import type { MeteorBackdropTone } from '../../components/MeteorBackdrop';
import { Icon } from '../../components/icons/Icon';
import { DEFAULT_ROUTE_PATH } from '../../router/routes';
import {
  authApi,
  authKeys,
  describeLoginError,
  describePasswordChangeError,
  describePasswordLoginError,
  normalizePhoneInput,
  PHONE_PATTERN,
  validateLoginForm,
  validatePasswordChangeForm,
  validatePasswordLoginForm,
  type LoginErrorView,
  type LoginField,
  type LoginFieldErrors,
  type LoginInput,
  type PasswordLoginResult,
} from './auth-api';

/**
 * 登录页（IA 第 1 页 / #4），按 **v3.0** 实现（#435）。
 *
 * 口径（负责人 2026-11-24 拍板）：
 *   - 视觉基线 `design/v3.0/index.html` 的 `PG` 登录页：左品牌 6 : 右表单 4，
 *     样式全部来自 `app-v30.css` 的 `.lg-*`（#443 已合，不改底座、不新造类）。
 *   - 表单三态走 `data-state="idle|loading|error"`：提交中禁用 + 转圈，
 *     错误时 `.lg-alert` 出现（常驻 CSS 已就绪），输入框按 `err` 类标红。
 *   - **入企降级**：后端 `/auth/*` 只有 `code|login|logout|me`，没有邀请码/注册端点，
 *     所以「未加入任何企业」只做空态（`data-state="empty"`），加入企业由管理员在员工页建号。
 *   - 会话是 HttpOnly Cookie，登录后靠 `GET /auth/me` 确认再决定去向。
 *   - 错误按统一错误体的 `code` 分支展示，绝不提示「手机号是否存在」（服务端 401 不区分）。
 *
 * 拆成三层便于测试：`LoginBrandShell`（纯版式）→ `LoginForm`（表单状态机）→ `LoginPage`（接线）。
 */

/** 输入框的 `err` 类由 CSS 接管（`.lg-field input.err`），这里只决定要不要加。 */
function fieldClass(invalid: boolean): string | undefined {
  return invalid ? 'err' : undefined;
}

/** 登录失败提示：文案 + 请求编号（排查审计日志用）。 */
export function LoginErrorAlert({ error }: { error: LoginErrorView }) {
  return (
    <div className="lg-alert" role="alert">
      <Icon name="shield" size={16} />
      <span>
        {error.message}
        {error.requestId && <span className="mono"> · 请求编号 {error.requestId}</span>}
      </span>
    </div>
  );
}

/** 版式壳：开放式品牌区 + 悬浮表单卡，统一衬在全屏流星雨交互背景之上。 */
export function LoginBrandShell({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  readonly tone?: MeteorBackdropTone;
}) {
  return (
    <LoginInteractiveStage tone={tone}>
      <div className="lg-wrap">
        <aside className="lg-brand">
          <div className="lg-brand-top">
            <div className="lg-mark">轻</div>
            <div className="lg-brand-meta">
              <span className="lg-brand-name">轻单</span>
              <span className="lg-brand-tag">内部账本</span>
            </div>
          </div>
          <h1 className="lg-slogan">
            每一笔内部交易
            <br />都<em>算得清</em>成本
          </h1>
          <p className="lg-brand-desc">面向多公司协作的轻量进销存与内部结算工作台。</p>
          <div className="lg-foot">QINGDAN · INTERNAL LEDGER</div>
        </aside>

        <main className="lg-formpane" data-lg-card>
          {children}
        </main>
      </div>
    </LoginInteractiveStage>
  );
}

/**
 * 未加入任何企业（入企降级后的唯一形态）。
 *
 * 后端没有邀请码/注册端点，登录成功但 `me.companyIds` 为空时停在这里；
 * 空态用 `data-state="empty"` + `.st-block .st-empty`（app-v013 的四态机制，不新造）。
 */
export function LoginNoCompany({ onBack }: { onBack?: () => void }) {
  return (
    <LoginInteractiveStage tone="neutral">
      <div className="ent-wrap">
        <aside className="ent-brand">
          <div className="lg-brand-top">
            <div className="lg-mark">轻</div>
            <div className="lg-brand-meta">
              <span className="lg-brand-name">轻单</span>
              <span className="lg-brand-tag">等待入企</span>
            </div>
          </div>
          <h1 className="lg-slogan">
            这个手机号
            <br />还<em>没有公司</em>
          </h1>
          <p className="lg-brand-desc">管理员在员工页开通所属公司后，重新登录即可进入。</p>
          <div className="lg-foot">QINGDAN · NO COMPANY YET</div>
        </aside>

        <main className="ent-pane" data-lg-card>
          <div className="ent-card" data-state="empty">
            <div className="st-block st-empty">
              <div className="st-ico">
                <Icon name="shield" size={96} />
              </div>
              <div className="st-title">还没有加入任何企业</div>
              <p className="st-desc">
                请联系管理员开通，开通后用同一手机号登录。
              </p>
              <div className="st-actions">
                <button type="button" className="btn btn-primary" onClick={onBack}>
                  返回登录
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    </LoginInteractiveStage>
  );
}

export interface LoginFormProps {
  /** 提交登录；抛错时由表单翻译成人话。成功 resolve 视为登录成功。 */
  readonly onLogin: (input: LoginInput) => Promise<void>;
  /** 发送验证码；不传则不渲染「获取验证码」按钮（SSR / 旧用法保持兼容）。 */
  readonly onSendCode?: (phone: string) => Promise<void>;
  /** 登录成功、提示已显示之后的回调（由外层负责跳转）。 */
  readonly onSucceeded?: () => void;
  /** 内测密码登录入口；开关关闭/未传入时不渲染（默认隐藏）。 */
  readonly passwordEntry?: ReactNode;
  readonly onToneChange?: (tone: MeteorBackdropTone) => void;
}

export function LoginForm({ onLogin, onSendCode, onSucceeded, passwordEntry, onToneChange }: LoginFormProps) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [fieldErrors, setFieldErrors] = useState<LoginFieldErrors>({});
  const [formError, setFormError] = useState<LoginErrorView | null>(null);
  const [pending, setPending] = useState(false);
  const [succeeded, setSucceeded] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [sendNotice, setSendNotice] = useState<string | null>(null);

  const busy = pending || succeeded;
  /** v3.0 三态：提交中 loading、有错 error、其余 idle（样式见 `.lg-form[data-state=…]`）。 */
  const formState = busy ? 'loading' : formError ? 'error' : 'idle';
  const bgTone: MeteorBackdropTone = succeeded ? 'success' : formError ? 'error' : 'neutral';

  useEffect(() => {
    onToneChange?.(bgTone);
  }, [bgTone, onToneChange]);

  // 倒计时每秒减一；到 0 自动停。
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((current) => current - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const clearFieldError = (field: LoginField) => {
    setFieldErrors((current) => ({ ...current, [field]: undefined }));
    setFormError(null);
  };

  /** 前端校验失败也走统一的错误条，不另造字段级提示样式（底座里没有这一类）。 */
  const showFieldErrors = (errors: LoginFieldErrors) => {
    setFieldErrors(errors);
    const message = errors.phone ?? errors.code;
    setFormError(message ? { message, field: errors.phone ? 'phone' : 'code', requestId: null } : null);
  };

  const handleSendCode = async () => {
    if (!onSendCode || sendingCode || cooldown > 0 || busy) return;
    const value = phone.trim();
    if (!PHONE_PATTERN.test(value)) {
      showFieldErrors({ phone: '手机号需为 11 位数字' });
      return;
    }
    setSendingCode(true);
    setFormError(null);
    setSendNotice(null);
    try {
      await onSendCode(value);
      setSendNotice('验证码已发送，请查看短信');
      setCooldown(60);
    } catch (error) {
      setFormError(describeLoginError(error));
      // 失败也给一个短冷却，避免连点把频控额度耗尽。
      setCooldown(10);
    } finally {
      setSendingCode(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;

    const input: LoginInput = { phone: phone.trim(), code: code.trim() };
    const errors = validateLoginForm(input);
    setFormError(null);
    if (errors.phone || errors.code) {
      showFieldErrors(errors);
      return;
    }
    setFieldErrors({});

    setPending(true);
    try {
      await onLogin(input);
      setSucceeded(true);
      onSucceeded?.();
    } catch (error) {
      setFormError(describeLoginError(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="lg-form" id="lgForm" data-state={formState} onSubmit={handleSubmit} noValidate>
      <h2>登录轻单</h2>
      <p className="lg-lead">使用手机号验证码登录工作台</p>

      {formError && <LoginErrorAlert error={formError} />}

      <div className="lg-field">
        <label htmlFor="phone">手机号</label>
        <input
          id="phone"
          name="phone"
          type="tel"
          inputMode="numeric"
          autoComplete="tel"
          placeholder="11 位手机号"
          value={phone}
          disabled={busy}
          aria-invalid={Boolean(fieldErrors.phone)}
          className={fieldClass(Boolean(fieldErrors.phone))}
          onChange={(event) => {
            // 输入法合成期间不管：中文/日文输入法会把数字当候选词，这时改写 value
            // 会把合成打断，反而导致「最后一位打不进去」。合成结束在 onCompositionEnd 收口。
            // React 把 nativeEvent 标成 Event，`isComposing` 只在 InputEvent 上有。
            const composing = (event.nativeEvent as unknown as { isComposing?: boolean }).isComposing;
            if (composing) {
              setPhone(event.target.value);
            } else {
              setPhone(normalizePhoneInput(event.target.value));
            }
            clearFieldError('phone');
          }}
          onCompositionEnd={(event) => {
            setPhone(normalizePhoneInput(event.currentTarget.value));
          }}
          onBlur={(event) => {
            // 粘贴/自动填充可能绕过 onChange 的归一，失焦再收一次口（幂等）。
            setPhone(normalizePhoneInput(event.target.value));
          }}
        />
      </div>

      <div className="lg-field">
        <label htmlFor="code">验证码</label>
        <div className="lg-code">
          <input
            id="code"
            name="code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="6 位验证码"
            value={code}
            disabled={busy}
            aria-invalid={Boolean(fieldErrors.code)}
            className={fieldClass(Boolean(fieldErrors.code))}
            onChange={(event) => {
              setCode(event.target.value);
              clearFieldError('code');
            }}
          />
          {onSendCode && (
            <button
              type="button"
              onClick={() => void handleSendCode()}
              disabled={busy || sendingCode || cooldown > 0}
            >
              {cooldown > 0 ? `${cooldown}s 后重发` : sendingCode ? '发送中…' : '获取验证码'}
            </button>
          )}
        </div>
        {sendNotice && (
          <p className="lg-status" role="status">
            {sendNotice}
          </p>
        )}
      </div>

      <button
        type="submit"
        className="lg-submit"
        disabled={busy}
        aria-busy={pending || undefined}
      >
        {pending ? (
          <>
            <Icon name="refresh" size={16} className="spin" />
            登录中…
          </>
        ) : (
          '登 录'
        )}
      </button>

      {passwordEntry}

      {succeeded && (
        <p className="lg-status" role="status">
          登录成功，正在进入工作台…
        </p>
      )}

      <p className="lg-hint lg-hint--foot">
        账号由管理员统一创建。
        {/* 演示账号只在开发构建里提示：生产下后端对 000000 一律拒绝
            （login.ts 的 devCodeAccepted 带 !isProduction），把老板演示号
            印在登录页等于泄露最高权限账号。 */}
        {import.meta.env.DEV && (
          <>
            <br />
            测试环境演示账号 10000000001，验证码 000000。
          </>
        )}
      </p>
    </form>
  );
}

/** 内测密码登录入口：开关关闭时返回空（前端隐藏入口）。 */
export function PasswordLoginEntry({
  enabled,
  onSwitch,
}: {
  readonly enabled: boolean;
  readonly onSwitch: () => void;
}) {
  if (!enabled) return null;
  return (
    <div className="lg-alt">
      <Icon name="key" size={14} />
      <button type="button" onClick={onSwitch}>
        使用内测密码登录
      </button>
    </div>
  );
}

export interface LoginPasswordFormProps {
  readonly onLogin: (input: {
    readonly phone: string;
    readonly password: string;
  }) => Promise<PasswordLoginResult['status']>;
  readonly onChangeRequired?: (input: {
    readonly phone: string;
    readonly currentPassword: string;
  }) => void;
  readonly onSucceeded?: () => void;
  readonly onSwitchToSms?: () => void;
}

/** 员工内测密码登录表单：只复用既有的 lg-* 样式与三态壳，不改视觉底座。 */
export function LoginPasswordForm({
  onLogin,
  onChangeRequired,
  onSucceeded,
  onSwitchToSms,
}: LoginPasswordFormProps) {
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ phone?: string; password?: string }>({});
  const [formError, setFormError] = useState<LoginErrorView | null>(null);
  const [pending, setPending] = useState(false);
  const [succeeded, setSucceeded] = useState(false);

  const busy = pending || succeeded;
  const formState = busy ? 'loading' : formError ? 'error' : 'idle';

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const input = { phone: phone.trim(), password };
    const errors = validatePasswordLoginForm(input);
    setFormError(null);
    if (errors.phone || errors.password) {
      setFieldErrors(errors);
      const message = errors.phone ?? errors.password ?? '';
      setFormError({
        message,
        field: errors.phone ? 'phone' : 'password',
        requestId: null,
      });
      return;
    }
    setFieldErrors({});
    setPending(true);
    try {
      const status = await onLogin(input);
      if (status === 'password_change_required') {
        onChangeRequired?.({ phone: input.phone, currentPassword: input.password });
        return;
      }
      setSucceeded(true);
      onSucceeded?.();
    } catch (error) {
      setFormError(describePasswordLoginError(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <LoginFormShell data-state={formState} onSubmit={handleSubmit} noValidate>
      <h2>密码登录</h2>
      <p className="lg-hint">员工内测密码登录 · 首次或重置后需先改密</p>

      {formError && <LoginErrorAlert error={formError} />}

      <LoginFieldShell>
        <label htmlFor="phone">手机号</label>
        <input
          id="phone"
          name="phone"
          type="tel"
          inputMode="numeric"
          autoComplete="tel"
          placeholder="11 位手机号"
          value={phone}
          disabled={busy}
          aria-invalid={Boolean(fieldErrors.phone)}
          className={fieldClass(Boolean(fieldErrors.phone))}
          onChange={(event) => {
            setPhone(normalizePhoneInput(event.target.value));
            setFieldErrors((current) => ({ ...current, phone: undefined }));
            setFormError(null);
          }}
          onBlur={(event) => setPhone(normalizePhoneInput(event.target.value))}
        />
      </LoginFieldShell>

      <LoginFieldShell>
        <label htmlFor="login-password">密码</label>
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          placeholder="临时密码"
          value={password}
          disabled={busy}
          aria-invalid={Boolean(fieldErrors.password)}
          className={fieldClass(Boolean(fieldErrors.password))}
          onChange={(event) => {
            setPassword(event.target.value);
            setFieldErrors((current) => ({ ...current, password: undefined }));
            setFormError(null);
          }}
        />
      </LoginFieldShell>

      <button type="submit" className="lg-submit" disabled={busy} aria-busy={pending || undefined}>
        {pending ? (
          <>
            <Icon name="refresh" size={16} className="spin" />
            登录中…
          </>
        ) : (
          '登 录'
        )}
      </button>

      {succeeded && (
        <p className="lg-hint" role="status">
          登录成功，正在进入工作台…
        </p>
      )}

      {onSwitchToSms && (
        <div className="lg-alt">
          <button type="button" onClick={onSwitchToSms}>
            返回验证码登录
          </button>
        </div>
      )}

      <p className="lg-hint">账号由管理员统一创建，不开放注册。</p>
    </LoginFormShell>
  );
}

export interface PasswordChangeFormProps {
  readonly phone: string;
  readonly currentPassword?: string;
  readonly onSubmit: (newPassword: string) => Promise<void>;
  readonly onSucceeded?: () => void;
  readonly onBack?: () => void;
}

/** 首次/重置后的强制改密表单：服务端确认改密成功后才签发业务会话。 */
export function PasswordChangeForm({
  currentPassword = '',
  onSubmit,
  onSucceeded,
  onBack,
}: PasswordChangeFormProps) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ newPassword?: string; confirmPassword?: string }>(
    {},
  );
  const [formError, setFormError] = useState<LoginErrorView | null>(null);
  const [pending, setPending] = useState(false);
  const [succeeded, setSucceeded] = useState(false);

  const busy = pending || succeeded;
  const formState = busy ? 'loading' : formError ? 'error' : 'idle';

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const errors = validatePasswordChangeForm({ currentPassword, newPassword, confirmPassword });
    setFormError(null);
    if (errors.newPassword || errors.confirmPassword) {
      setFieldErrors(errors);
      setFormError({
        message: errors.newPassword ?? errors.confirmPassword ?? '',
        field: errors.newPassword ? 'newPassword' : null,
        requestId: null,
      });
      return;
    }
    setFieldErrors({});
    setPending(true);
    try {
      await onSubmit(newPassword);
      setSucceeded(true);
      onSucceeded?.();
    } catch (error) {
      setFormError(describePasswordChangeError(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <LoginFormShell data-state={formState} onSubmit={handleSubmit} noValidate>
      <h2>设置新密码</h2>
      <p className="lg-hint">
        首次登录或重置后需先设置新密码（8–128 位，不能与临时密码相同）。
      </p>

      {formError && <LoginErrorAlert error={formError} />}

      <LoginFieldShell>
        <label htmlFor="new-password">新密码</label>
        <input
          id="new-password"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          placeholder="8–128 位新密码"
          value={newPassword}
          disabled={busy}
          aria-invalid={Boolean(fieldErrors.newPassword)}
          className={fieldClass(Boolean(fieldErrors.newPassword))}
          onChange={(event) => {
            setNewPassword(event.target.value);
            setFieldErrors((current) => ({ ...current, newPassword: undefined }));
            setFormError(null);
          }}
        />
      </LoginFieldShell>

      <LoginFieldShell>
        <label htmlFor="confirm-password">确认新密码</label>
        <input
          id="confirm-password"
          name="confirmPassword"
          type="password"
          autoComplete="new-password"
          placeholder="再输入一遍新密码"
          value={confirmPassword}
          disabled={busy}
          aria-invalid={Boolean(fieldErrors.confirmPassword)}
          className={fieldClass(Boolean(fieldErrors.confirmPassword))}
          onChange={(event) => {
            setConfirmPassword(event.target.value);
            setFieldErrors((current) => ({ ...current, confirmPassword: undefined }));
            setFormError(null);
          }}
        />
      </LoginFieldShell>

      <button type="submit" className="lg-submit" disabled={busy} aria-busy={pending || undefined}>
        {pending ? (
          <>
            <Icon name="refresh" size={16} className="spin" />
            提交中…
          </>
        ) : (
          '确认修改'
        )}
      </button>

      {succeeded && (
        <p className="lg-hint" role="status">
          密码已更新，正在进入工作台…
        </p>
      )}

      {onBack && (
        <div className="lg-alt">
          <button type="button" onClick={onBack}>
            返回密码登录
          </button>
        </div>
      )}
    </LoginFormShell>
  );
}

/** 页面接线：登录成功 → 写回 me 缓存 → 已绑公司进工作台；未绑公司停在空态。 */
export function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [noCompany, setNoCompany] = useState(false);
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [mode, setMode] = useState<'sms' | 'password' | 'change'>('sms');
  const [pendingCredentials, setPendingCredentials] = useState<{
    readonly phone: string;
    readonly currentPassword: string;
  } | null>(null);
  const [tone, setTone] = useState<MeteorBackdropTone>('neutral');

  useEffect(() => {
    let active = true;
    void authApi
      .loginOptions()
      .then((result) => {
        if (active) setPasswordEnabled(result.passwordLoginEnabled === true);
      })
      .catch(() => {
        if (active) setPasswordEnabled(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const completeLogin = async () => {
    // Cookie 落地后再取 /auth/me，一次拿全 companyIds / scope / entries。
    const me = await authApi.me();
    queryClient.setQueryData(authKeys.me, me);
    // 入企降级（#435）：没绑任何公司 → 停在空态，不跳工作台（工作台对空公司没有意义）。
    if (me.companyIds.length === 0) setNoCompany(true);
  };

  const handleLogin = async (input: LoginInput) => {
    await authApi.login(input);
    await completeLogin();
  };

  const handleSendCode = async (phone: string) => {
    await authApi.sendCode(phone);
  };

  const handlePasswordLogin = async (input: {
    readonly phone: string;
    readonly password: string;
  }): Promise<PasswordLoginResult['status']> => {
    const result = await authApi.passwordLogin(input);
    if (result.status === 'password_change_required') return 'password_change_required';
    await completeLogin();
    return 'ok';
  };

  const handlePasswordChange = async (newPassword: string) => {
    if (!pendingCredentials) throw new Error('缺少当前登录信息，请重新登录');
    await authApi.passwordChange({
      phone: pendingCredentials.phone,
      currentPassword: pendingCredentials.currentPassword,
      newPassword,
    });
    await completeLogin();
  };

  const handleSucceeded = () => {
    // 留一拍让「登录成功」被看见，再进工作台；无公司时由 noCompany 分支接管画面。
    window.setTimeout(() => {
      setNoCompany((current) => {
        if (!current) void navigate({ to: DEFAULT_ROUTE_PATH });
        return current;
      });
    }, 500);
  };

  const handleBackToLogin = () => {
    // 清掉会话与缓存，回到干净登录态（不整页刷新）。
    void authApi.logout().catch(() => undefined);
    queryClient.removeQueries({ queryKey: authKeys.me });
    setNoCompany(false);
  };

  if (noCompany) return <LoginNoCompany onBack={handleBackToLogin} />;

  return (
    <LoginBrandShell tone={mode === 'sms' ? tone : 'neutral'}>
      {mode === 'password' ? (
        <LoginPasswordForm
          onLogin={handlePasswordLogin}
          onChangeRequired={(credentials) => {
            setPendingCredentials(credentials);
            setMode('change');
          }}
          onSucceeded={handleSucceeded}
          onSwitchToSms={() => setMode('sms')}
        />
      ) : mode === 'change' && pendingCredentials ? (
        <PasswordChangeForm
          phone={pendingCredentials.phone}
          currentPassword={pendingCredentials.currentPassword}
          onSubmit={handlePasswordChange}
          onSucceeded={handleSucceeded}
          onBack={() => {
            setPendingCredentials(null);
            setMode('password');
          }}
        />
      ) : (
        <LoginForm
          onLogin={handleLogin}
          onSendCode={handleSendCode}
          onSucceeded={handleSucceeded}
          onToneChange={setTone}
          passwordEntry={
            <PasswordLoginEntry
              enabled={passwordEnabled}
              onSwitch={() => setMode('password')}
            />
          }
        />
      )}
    </LoginBrandShell>
  );
}

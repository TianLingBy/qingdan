import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import {
  createDeveloperAuthApi,
  type DeveloperAuthApi,
  type DeveloperPasswordLoginInput,
  type DeveloperPasswordLoginResult,
} from '../../api/developer-auth';
import { Alert, Button, Card, CardHeader, Field, FormGrid, Input } from '../../ui';
import { LoginInteractiveStage } from '../../components/LoginInteractiveStage';
import type { MeteorBackdropTone } from '../../components/MeteorBackdrop';
import { clearDeveloperCaches } from './developer-cache';
import { developerLandingPath } from './developer-ops-rules';
import { useDeveloperLogout } from './developer-session';
import './CustomerDirectoryPage.css';

/**
 * 开发者后台独立登录（/developer/login）。
 *
 * - 只用开发者 auth 契约（独立 HttpOnly Cookie），不发员工会话或 bearer；
 * - 成功后按实际授权选择私有落点（可读工作台优先；仅目录读者仍进客户目录；
 *   无可访问项停留在登录页提示并给退出按钮），不做可控外站 returnTo；
 * - 内测密码登录默认关闭：开关加载中 / 失败 / 关闭都隐藏入口；
 * - 不在页面输出验证码/密码/凭据；401 与 403 文案分开。
 */
export function validateDeveloperLoginInput(input: {
  readonly phone: string;
  readonly code: string;
}): string | null {
  if (!/^1[0-9]{10}$/.test(input.phone)) return '手机号必须是 11 位数字、以 1 开头';
  if (!/^\d{6}$/.test(input.code)) return '验证码必须是 6 位数字';
  return null;
}

export const DEVELOPER_PASSWORD_MIN_LENGTH = 8;
export const DEVELOPER_PASSWORD_MAX_LENGTH = 128;

export interface DeveloperPasswordLoginErrors {
  readonly phone?: string;
  readonly password?: string;
}

export interface DeveloperPasswordChangeErrors {
  readonly newPassword?: string;
  readonly confirmPassword?: string;
}

/** 内测密码登录表单校验：11 位手机号 + 非空密码。 */
export function validateDeveloperPasswordLoginInput(input: {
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

/** 首次登录 / 重置后的改密校验：8–128 位、两次一致、不能与临时密码相同。 */
export function validateDeveloperPasswordChangeInput(input: {
  readonly currentPassword: string;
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
  } else if (input.newPassword === input.currentPassword) {
    errors.newPassword = '新密码不能与临时密码相同';
  }
  if (input.confirmPassword.length === 0) {
    errors.confirmPassword = '请再次输入新密码';
  } else if (input.confirmPassword !== input.newPassword) {
    errors.confirmPassword = '两次输入的新密码不一致';
  }
  return errors;
}

export interface DeveloperAuthProblem {
  readonly title: string;
  readonly desc: string;
}

export function describeDeveloperAuthError(error: unknown): DeveloperAuthProblem {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return { title: '手机号或验证码无效', desc: '请确认验证码未过期；连续输错会暂时无法登录。' };
    }
    if (error.status === 403) {
      return { title: '没有开发者后台权限', desc: '该手机号不是开发者后台账号，或账号已被停用。' };
    }
    if (error.status === 429) {
      return { title: '操作太频繁', desc: '请稍后再试，或检查是否刚刚已经发送过验证码。' };
    }
    if (error.status === 0) {
      return { title: '无法连接服务', desc: error.message };
    }
  }
  return { title: '登录失败', desc: '请稍后重试。' };
}

function readDeveloperErrorField(details: unknown): string | null {
  if (typeof details !== 'object' || details === null) return null;
  const record = details as Record<string, unknown>;
  const direct = record.field;
  if (
    direct === 'phone' ||
    direct === 'password' ||
    direct === 'currentPassword' ||
    direct === 'newPassword' ||
    direct === 'confirmPassword'
  ) {
    return direct;
  }
  const issues = record.issues;
  if (Array.isArray(issues)) {
    for (const issue of issues) {
      if (typeof issue === 'object' && issue !== null) {
        const path = (issue as Record<string, unknown>).path;
        if (
          path === 'phone' ||
          path === 'password' ||
          path === 'currentPassword' ||
          path === 'newPassword' ||
          path === 'confirmPassword'
        ) {
          return path;
        }
      }
    }
  }
  return null;
}

/**
 * 内测密码登录错误文案：
 *   - 401 统一「手机号或密码不正确」，不暴露账号是否存在；
 *   - 403 说明开关未开启或无权限；429 提示稍后再试；422 指到具体输入。
 */
export function describeDeveloperPasswordLoginError(error: unknown): DeveloperAuthProblem {
  if (!(error instanceof ApiError)) {
    if (error instanceof Error && error.message.length > 0) {
      return { title: '登录失败', desc: error.message };
    }
    return { title: '登录失败', desc: '请稍后重试。' };
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    return { title: '手机号或密码不正确', desc: '请确认手机号和密码后重试；连续输错会暂时无法登录。' };
  }
  if (error.code === 'FORBIDDEN' || error.status === 403) {
    return {
      title: '内测密码登录未开启或无权限',
      desc: '内测密码登录暂未开启，或当前账号没有权限；请改用验证码登录。',
    };
  }
  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    return { title: '操作太频繁', desc: '尝试次数过多，请稍后再试。' };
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
    return { title: '无法连接服务', desc: error.message };
  }
  return { title: '登录失败', desc: '请稍后重试。' };
}

/** 改密错误文案：401 同样不暴露账号是否存在；422 指向新密码规则。 */
export function describeDeveloperPasswordChangeError(error: unknown): DeveloperAuthProblem {
  if (!(error instanceof ApiError)) {
    if (error instanceof Error && error.message.length > 0) {
      return { title: '修改密码失败', desc: error.message };
    }
    return { title: '修改密码失败', desc: '请稍后重试。' };
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    return {
      title: '手机号或密码不正确',
      desc: '请确认手机号与当前密码是否正确，或返回验证码登录重试。',
    };
  }
  if (error.code === 'FORBIDDEN' || error.status === 403) {
    return {
      title: '内测密码登录未开启或无权限',
      desc: '内测密码登录暂未开启，或当前账号没有权限；请改用验证码登录。',
    };
  }
  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    return { title: '操作太频繁', desc: '尝试次数过多，请稍后再试。' };
  }
  if (error.code === 'VALIDATION_FAILED' || error.status === 422) {
    const field = readDeveloperErrorField(error.details);
    if (field === 'confirmPassword') {
      return { title: '两次输入的新密码不一致', desc: '请重新确认新密码。' };
    }
    return {
      title: '新密码不符合要求',
      desc: '新密码需为 8–128 位，且不能与临时密码相同。',
    };
  }
  if (error.status === 0) {
    return { title: '无法连接服务', desc: error.message };
  }
  return { title: '修改密码失败', desc: '请稍后重试。' };
}

/** 内测密码登录入口：开关关闭时返回空（前端隐藏入口）。 */
export function DeveloperPasswordEntry({
  enabled,
  onSwitch,
}: {
  readonly enabled: boolean;
  readonly onSwitch: () => void;
}) {
  if (!enabled) return null;
  return (
    <div className="dev-cust__section-h">
      <Button variant="sm" onClick={onSwitch}>
        使用内测密码登录
      </Button>
    </div>
  );
}

export interface DeveloperPasswordLoginFormProps {
  readonly onLogin: (input: DeveloperPasswordLoginInput) => Promise<
    DeveloperPasswordLoginResult['status']
  >;
  readonly onChangeRequired?: (credentials: {
    readonly phone: string;
    readonly currentPassword: string;
  }) => void;
  readonly onSwitchToSms?: () => void;
}

/** 开发者内测密码登录表单：手机号 + 密码，无验证码字段。 */
export function DeveloperPasswordLoginForm({
  onLogin,
  onChangeRequired,
  onSwitchToSms,
}: DeveloperPasswordLoginFormProps) {
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<DeveloperPasswordLoginErrors>({});
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [pending, setPending] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const input = { phone: phone.trim(), password };
    const errors = validateDeveloperPasswordLoginInput(input);
    setProblem(null);
    if (errors.phone || errors.password) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setPending(true);
    try {
      const status = await onLogin(input);
      if (status === 'password_change_required') {
        onChangeRequired?.({ phone: input.phone, currentPassword: input.password });
      }
    } catch (error) {
      setProblem(describeDeveloperPasswordLoginError(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="内测密码登录"
        hint="请使用管理员提供的临时密码；首次登录或重置后需先设置新密码"
      />
      <form className="dev-cust__section" onSubmit={handleSubmit} noValidate>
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
              placeholder="临时密码"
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
            {pending ? '登录中…' : '登录并进入后台'}
          </Button>
          {onSwitchToSms && (
            <Button variant="sm" onClick={onSwitchToSms}>
              返回验证码登录
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}

export interface DeveloperPasswordChangeFormProps {
  readonly currentPassword: string;
  readonly onSubmit: (newPassword: string) => Promise<void>;
  readonly onBack?: () => void;
}

/** 首次 / 重置后的强制改密表单：新密码 + 确认新密码。 */
export function DeveloperPasswordChangeForm({
  currentPassword,
  onSubmit,
  onBack,
}: DeveloperPasswordChangeFormProps) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<DeveloperPasswordChangeErrors>({});
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [pending, setPending] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const errors = validateDeveloperPasswordChangeInput({
      currentPassword,
      newPassword,
      confirmPassword,
    });
    setProblem(null);
    if (errors.newPassword || errors.confirmPassword) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setPending(true);
    try {
      await onSubmit(newPassword);
    } catch (error) {
      setProblem(describeDeveloperPasswordChangeError(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="设置新密码"
        hint="首次登录或重置后需先设置新密码（8–128 位，不能与临时密码相同）"
      />
      <form className="dev-cust__section" onSubmit={handleSubmit} noValidate>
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
              返回验证码登录
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}

type DeveloperLoginMode = 'sms' | 'password' | 'change';

interface PendingDeveloperCredentials {
  readonly phone: string;
  readonly currentPassword: string;
}

export function DeveloperLoginPage({ api = createDeveloperAuthApi() }: { readonly api?: DeveloperAuthApi }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [mode, setMode] = useState<DeveloperLoginMode>('sms');
  const [pendingCredentials, setPendingCredentials] = useState<PendingDeveloperCredentials | null>(
    null,
  );
  const [noAccess, setNoAccess] = useState<{ readonly name: string } | null>(null);
  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout: logoutNoAccessAccount,
    retryLogout: retryLogoutNoAccess,
  } = useDeveloperLogout({
    logoutFn: () => api.logout(),
    onConfirmed: () => {
      clearDeveloperCaches(queryClient);
      setNoAccess(null);
      setMode('sms');
      setPendingCredentials(null);
      setProblem(null);
      setNotice('已退出开发者登录，请使用有权限的账号重新登录。');
    },
  });

  useEffect(() => {
    let active = true;
    void api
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

  const completeLogin = async (identity: { readonly name: string; readonly scopes: readonly string[] }) => {
    setProblem(null);
    setNotice(null);
    // 登录身份变了：清掉所有开发者查询缓存（保留员工会话缓存）。
    clearDeveloperCaches(queryClient);
    const landing = developerLandingPath(identity.scopes);
    if (landing === null) {
      setNoAccess({ name: identity.name });
      return;
    }
    setNoAccess(null);
    await navigate({ to: landing, replace: true });
  };

  const beginNoAccessLogout = () => {
    if (logoutStatus === 'pending') return;
    setNotice(null);
    setProblem(null);
    logoutNoAccessAccount();
  };

  const retryNoAccessLogout = () => {
    if (logoutStatus === 'pending') return;
    setNotice(null);
    setProblem(null);
    retryLogoutNoAccess();
  };

  const sendCode = useMutation({
    mutationFn: () => api.sendCode(phone),
    onSuccess: () => {
      setProblem(null);
      setNotice('验证码已发送，请查收短信（10 分钟内有效）。');
    },
    onError: (error) => {
      setNotice(null);
      setProblem(describeDeveloperAuthError(error));
    },
  });

  const login = useMutation({
    mutationFn: () => api.login({ phone, code }),
    onSuccess: (identity) => completeLogin(identity),
    onError: (error) => {
      setNotice(null);
      setProblem(describeDeveloperAuthError(error));
    },
  });

  const handlePasswordLogin = async (input: DeveloperPasswordLoginInput) => {
    const result = await api.passwordLogin(input);
    if (result.status === 'password_change_required') return result.status;
    await completeLogin(result);
    return result.status;
  };

  const handlePasswordChange = async (newPassword: string) => {
    if (pendingCredentials === null) throw new Error('缺少当前登录信息，请重新登录');
    const identity = await api.passwordChange({
      phone: pendingCredentials.phone,
      currentPassword: pendingCredentials.currentPassword,
      newPassword,
    });
    await completeLogin(identity);
  };

  const bgTone: MeteorBackdropTone = login.isSuccess
    ? 'success'
    : inputError || problem
      ? 'error'
      : 'neutral';

  return (
    <LoginInteractiveStage tone={mode === 'sms' ? bgTone : 'neutral'}>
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
            多租户目录
            <br />与<em>集成联调</em>入口
          </h1>
          <p className="lg-brand-desc">独立会话鉴权，用于管理客户目录、授权与联调诊断。</p>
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
                    <Button
                      variant="pri"
                      disabled={false}
                      onClick={retryNoAccessLogout}
                    >
                      重试退出
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <h2>无可访问功能</h2>
                  <p className="lg-lead">当前开发者账号没有可访问的运维功能，请联系平台负责人授予相应权限后重新登录。</p>
                  <Alert kind="warn">
                    已登录账号：{noAccess.name}。该账号的授权不包含任何可进入的开发者后台页面。
                  </Alert>
                  <div className="lg-dev-submit">
                    <Button
                      variant="pri"
                      disabled={false}
                      onClick={beginNoAccessLogout}
                    >
                      退出开发者登录
                    </Button>
                  </div>
                </>
              )}
            </div>
          ) : mode === 'password' ? (
            <DeveloperPasswordLoginForm
              onLogin={handlePasswordLogin}
              onChangeRequired={(credentials) => {
                setPendingCredentials(credentials);
                setMode('change');
              }}
              onSwitchToSms={() => {
                setPendingCredentials(null);
                setMode('sms');
              }}
            />
          ) : mode === 'change' && pendingCredentials ? (
            <DeveloperPasswordChangeForm
              currentPassword={pendingCredentials.currentPassword}
              onSubmit={handlePasswordChange}
              onBack={() => {
                setPendingCredentials(null);
                setMode('sms');
              }}
            />
          ) : (
            <div className="lg-dev-form">
              <h2>开发者登录</h2>
              <p className="lg-lead">手机号验证码登录后台控制台</p>

              <div className="lg-dev-field">
                <Field label="手机号" required>
                  <Input value={phone} onChange={setPhone} placeholder="11 位手机号" type="tel" />
                </Field>
              </div>

              <div className="lg-dev-code-row">
                <div className="lg-dev-field">
                  <Field label="验证码" required>
                    <Input value={code} onChange={setCode} placeholder="6 位数字" />
                  </Field>
                </div>
                <Button
                  disabled={sendCode.isPending || !/^1[0-9]{10}$/.test(phone)}
                  onClick={() => {
                    if (!/^1[0-9]{10}$/.test(phone)) {
                      setInputError('手机号必须是 11 位数字、以 1 开头');
                      return;
                    }
                    setInputError(null);
                    sendCode.mutate();
                  }}
                >
                  {sendCode.isPending ? '发送中…' : '发送验证码'}
                </Button>
              </div>

              {inputError && <Alert kind="warn">{inputError}</Alert>}
              {notice && <Alert kind="ok">{notice}</Alert>}
              {problem && (
                <Alert kind="warn">
                  <div>{problem.title}</div>
                  <div className="muted">{problem.desc}</div>
                </Alert>
              )}

              <div className="lg-dev-submit">
                <Button
                  variant="pri"
                  disabled={login.isPending}
                  onClick={() => {
                    const message = validateDeveloperLoginInput({ phone, code });
                    if (message !== null) {
                      setInputError(message);
                      return;
                    }
                    setInputError(null);
                    login.mutate();
                  }}
                >
                  {login.isPending ? '登录中…' : '登录并进入后台'}
                </Button>
              </div>

              <DeveloperPasswordEntry
                enabled={passwordEnabled}
                onSwitch={() => setMode('password')}
              />
              <p className="lg-hint lg-hint--foot">仅限已授权开发者账号，使用独立 HttpOnly 会话。</p>
            </div>
          )}
        </main>
      </div>
    </LoginInteractiveStage>
  );
}

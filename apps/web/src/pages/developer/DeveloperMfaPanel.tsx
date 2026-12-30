import { QRCodeSVG } from 'qrcode.react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import type { DeveloperAuthApi } from '../../api/developer-auth';
import { Alert, Button, Card, CardHeader, Field, FormGrid, Input } from '../../ui';

/**
 * #659 公网运维双重验证面板（5A 登录主流程）：
 * - 首改后的 enrollment_required：本地 qrcode.react 渲染二维码 + 手动录入密钥，
 *   6 位动态码保留前导零，成功后一次展示 10 个恢复码，必须明确确认已离线保存后才 ack 签发会话；
 * - 已绑定的 totp_required：动态码或恢复码重新绑定；恢复成功进入 enrollment 绑定，不直接进入后台；
 * - 所有绑定密钥、动态码与恢复码只保存在组件内存，不写 localStorage/sessionStorage/URL/剪贴板/日志；
 * - 取消/错误/429/断网可恢复：不自动重发敏感请求，仅保留手动重试；卸载/取消/迟到响应只清本地并忽略结果；
 * - 窄屏与手机切换验证器：二维码与密钥同屏可用，手动密钥可复制录入到另一台设备（本页不提供复制按钮）。
 */

export interface DeveloperAuthProblem {
  readonly title: string;
  readonly desc: string;
}

export type DeveloperMfaErrorContext = 'setup' | 'verify' | 'recover' | 'ack';

export const DEVELOPER_MFA_CODE_LENGTH = 6;
export const DEVELOPER_MFA_RECOVERY_CODE_COUNT = 10;

/** 只去掉空白，保留前导零与原始数字字符串；不转数字、不改写内容。 */
export function normalizeDeveloperTotpCode(value: string): string {
  return value.replace(/\s+/g, '');
}

export function validateDeveloperTotpCode(value: string): string | null {
  const normalized = normalizeDeveloperTotpCode(value);
  if (!new RegExp(`^\\d{${DEVELOPER_MFA_CODE_LENGTH}}$`).test(normalized)) {
    return '请输入 6 位数字动态码（可含前导零）';
  }
  return null;
}

export function validateDeveloperRecoveryCode(value: string): string | null {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(normalized)) {
    return '恢复码格式不正确，请检查是否为 8–64 位字母、数字或短横线';
  }
  return null;
}

function retryAfterSecondsFrom(details: unknown): number | null {
  if (typeof details !== 'object' || details === null) return null;
  const raw = (details as Record<string, unknown>).retryAfterSeconds;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.ceil(raw);
}

/** 受控错误文案：不回显原始响应/输入/凭据，不引导短信或员工登录。 */
export function describeDeveloperMfaError(
  error: unknown,
  context: DeveloperMfaErrorContext = 'verify',
): DeveloperAuthProblem {
  if (!(error instanceof ApiError)) {
    return { title: '操作未完成', desc: '请稍后手动重试；本页不会自动重发请求。' };
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) {
    if (context === 'verify') {
      return {
        title: '动态码验证失败',
        desc: '请核对身份验证器时间与 6 位动态码后重试；如果提示挑战已失效，请取消并返回重新登录。',
      };
    }
    if (context === 'recover') {
      return {
        title: '恢复码验证失败',
        desc: '恢复码可能不正确或已使用；请核对后重试，或取消并返回重新登录。',
      };
    }
    return {
      title: '验证挑战已失效',
      desc: '当前验证步骤已过期或已被作废，请取消并返回重新登录后重新完成验证。',
    };
  }
  if (error.code === 'FORBIDDEN' || error.status === 403) {
    return {
      title: '运维密码登录未开启或无权限',
      desc: '当前操作暂不可用，请联系平台负责人。',
    };
  }
  if (error.code === 'RATE_LIMITED' || error.status === 429) {
    const seconds = retryAfterSecondsFrom(error.details);
    const wait =
      seconds === null
        ? '请稍后再试；本页不会自动重试，请等待一段时间后手动重试。'
        : seconds >= 60
          ? `请等待约 ${Math.ceil(seconds / 60)} 分钟后重试；本页不会自动重试。`
          : `请等待约 ${seconds} 秒后重试；本页不会自动重试。`;
    return { title: '尝试次数过多', desc: wait };
  }
  if (error.code === 'VALIDATION_FAILED' || error.status === 422) {
    if (context === 'verify') {
      return { title: '动态码格式不正确', desc: '请输入 6 位数字动态码（可含前导零）。' };
    }
    if (context === 'recover') {
      return {
        title: '恢复码格式不正确',
        desc: '请检查是否为 8–64 位字母、数字或短横线。',
      };
    }
    if (context === 'ack') {
      return { title: '确认操作不合法', desc: '请勾选已离线保存恢复码后再确认。' };
    }
    return { title: '绑定请求不合法', desc: '请重新获取绑定信息后重试。' };
  }
  if (error.code === 'STATE_CONFLICT' || error.status === 409) {
    return {
      title: '当前验证状态已变化',
      desc: '请取消并返回登录后重新验证。',
    };
  }
  if (error.status === 0) {
    return {
      title: '无法连接服务',
      desc: '网络连接异常，请检查网络后重试；本页不会自动重发请求。',
    };
  }
  return {
    title: '操作未完成',
    desc: '服务暂时不可用或请求失败，请稍后手动重试；本页不会自动重发请求。',
  };
}

export interface DeveloperMfaIdentity {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
}

type MfaPhase =
  | 'setup_loading'
  | 'setup_error'
  | 'setup'
  | 'verify'
  | 'recovery'
  | 'ack'
  | 'confirm_expired'
  | 'done';
type RecoveryOrigin = 'verify' | 'setup' | null;

export interface DeveloperMfaPanelProps {
  readonly api: DeveloperAuthApi;
  readonly initialNext: 'enrollment_required' | 'totp_required';
  readonly onVerified: (identity: DeveloperMfaIdentity) => void | Promise<void>;
  readonly onCancel: () => void | Promise<void>;
  readonly onChallengeRotated?: () => void;
}

export function DeveloperMfaPanel({
  api,
  initialNext,
  onVerified,
  onCancel,
  onChallengeRotated,
}: DeveloperMfaPanelProps) {
  const [phase, setPhase] = useState<MfaPhase>(
    initialNext === 'enrollment_required' ? 'setup_loading' : 'verify',
  );
  const [setup, setSetup] = useState<{
    readonly secret: string;
    readonly otpauthUri: string;
  } | null>(null);
  const [setupProblem, setSetupProblem] = useState<DeveloperAuthProblem | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<readonly string[] | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryOrigin, setRecoveryOrigin] = useState<RecoveryOrigin>(null);
  const [recoveryRebind, setRecoveryRebind] = useState(false);
  const [recoveryAttempted, setRecoveryAttempted] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [pending, setPending] = useState(false);
  const [savedConfirmed, setSavedConfirmed] = useState(false);

  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const pendingRef = useRef(false);
  const cancellingRef = useRef(false);
  const setupStartedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearSensitive = () => {
    setSetup(null);
    setRecoveryCodes(null);
    setCode('');
    setRecoveryCode('');
    setSavedConfirmed(false);
    setFieldError(null);
    setProblem(null);
    setSetupProblem(null);
    setRecoveryOrigin(null);
    setRecoveryRebind(false);
    setRecoveryAttempted(false);
  };

  const beginRequest = (): number => {
    const epoch = ++epochRef.current;
    pendingRef.current = true;
    setPending(true);
    setFieldError(null);
    setProblem(null);
    return epoch;
  };

  const finishRequest = (epoch: number) => {
    if (epochRef.current !== epoch) return;
    pendingRef.current = false;
    if (mountedRef.current) setPending(false);
  };

  const isCurrent = (epoch: number) => mountedRef.current && epochRef.current === epoch;

  const startSetup = async () => {
    if (pendingRef.current) return;
    const epoch = beginRequest();
    setSetup(null);
    setCode('');
    setRecoveryCode('');
    setSavedConfirmed(false);
    setSetupProblem(null);
    setRecoveryOrigin(null);
    setRecoveryAttempted(false);
    setPhase('setup_loading');
    try {
      const result = await api.mfaSetup();
      if (!isCurrent(epoch)) return;
      setSetup({ secret: result.secret, otpauthUri: result.otpauthUri });
      setPhase('setup');
    } catch (error) {
      if (!isCurrent(epoch)) return;
      setSetupProblem(describeDeveloperMfaError(error, 'setup'));
      setPhase('setup_error');
    } finally {
      finishRequest(epoch);
    }
  };

  useEffect(() => {
    if (initialNext === 'enrollment_required' && !setupStartedRef.current) {
      setupStartedRef.current = true;
      void startSetup();
    }
    // 仅在首次进入 enrollment 时自动获取一次绑定信息；不自动重发/轮询。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialNext]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let leftPage = false;
    const clearOnPageLeave = () => {
      epochRef.current += 1;
      pendingRef.current = false;
      cancellingRef.current = false;
      if (mountedRef.current) setPending(false);
      clearSensitive();
      if (initialNext === 'enrollment_required') {
        setSetupProblem({
          title: '页面已离开',
          desc: '为保护验证材料，本页已清除敏感内容；请取消并返回登录重新开始。',
        });
        setPhase('setup_error');
      } else {
        setProblem({
          title: '页面已离开',
          desc: '为保护验证材料，本页已清除敏感内容；请取消并返回登录重新开始。',
        });
        setPhase('verify');
      }
    };
    const onPageHide = () => {
      leftPage = true;
      clearOnPageLeave();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!(event.persisted || leftPage)) return;
      leftPage = false;
      clearOnPageLeave();
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleVerify = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current) return;
    const normalized = normalizeDeveloperTotpCode(code);
    const validation = validateDeveloperTotpCode(normalized);
    if (validation !== null) {
      setFieldError(validation);
      return;
    }
    const epoch = beginRequest();
    try {
      const result = await api.mfaVerify({ code: normalized });
      if (!isCurrent(epoch)) return;
      if (result.status === 'ok') {
        const identity: DeveloperMfaIdentity = {
          id: result.id,
          name: result.name,
          scopes: [...result.scopes],
        };
        setPhase('done');
        clearSensitive();
        pendingRef.current = false;
        setPending(false);
        await onVerified(identity);
        return;
      }
      setRecoveryCodes(result.recoveryCodes);
      setSetup(null);
      setCode('');
      setSavedConfirmed(false);
      setPhase('ack');
      // enrollment 验证成功会轮换出新的 ack 挑战：按新挑战重新计 300 秒本地截止。
      onChallengeRotated?.();
      pendingRef.current = false;
      setPending(false);
    } catch (error) {
      if (!isCurrent(epoch)) return;
      setProblem(describeDeveloperMfaError(error, 'verify'));
    } finally {
      finishRequest(epoch);
    }
  };

  const handleRecover = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current) return;
    const normalized = recoveryCode.trim();
    const validation = validateDeveloperRecoveryCode(normalized);
    if (validation !== null) {
      setFieldError(validation);
      return;
    }
    const epoch = beginRequest();
    setRecoveryAttempted(true);
    try {
      const result = await api.mfaRecover({ recoveryCode: normalized });
      if (!isCurrent(epoch)) return;
      if (result.status !== 'enrollment_required') {
        setProblem(describeDeveloperMfaError(new Error('unexpected'), 'recover'));
        return;
      }
      setRecoveryCode('');
      setRecoveryOrigin(null);
      setRecoveryRebind(true);
      setProblem(null);
      // 恢复码消费成功会轮换到新的 enrollment 挑战：重置本地截止。
      onChallengeRotated?.();
      pendingRef.current = false;
      setPending(false);
      void startSetup();
    } catch (error) {
      if (!isCurrent(epoch)) return;
      setProblem(describeDeveloperMfaError(error, 'recover'));
    } finally {
      finishRequest(epoch);
    }
  };

  const handleAck = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current || !savedConfirmed) return;
    const epoch = beginRequest();
    try {
      const identityResult = await api.mfaAck({ confirmed: true });
      if (!isCurrent(epoch)) return;
      const identity: DeveloperMfaIdentity = {
        id: identityResult.id,
        name: identityResult.name,
        scopes: [...identityResult.scopes],
      };
      setPhase('done');
      clearSensitive();
      pendingRef.current = false;
      setPending(false);
      await onVerified(identity);
    } catch (error) {
      if (!isCurrent(epoch)) return;
      const invalidConfirmation =
        error instanceof ApiError &&
        (error.status === 401 ||
          error.status === 409 ||
          error.code === 'UNAUTHENTICATED' ||
          error.code === 'STATE_CONFLICT');
      if (invalidConfirmation) {
        // 确认已失效：立即清掉本页的 10 个恢复码与相关敏感状态，不自动重试。
        setRecoveryCodes(null);
        setSetup(null);
        setCode('');
        setRecoveryCode('');
        setSavedConfirmed(false);
        setFieldError(null);
        setProblem(null);
        setSetupProblem(null);
        setRecoveryOrigin(null);
        setRecoveryRebind(false);
        setRecoveryAttempted(false);
        setPhase('confirm_expired');
        return;
      }
      setProblem(describeDeveloperMfaError(error, 'ack'));
    } finally {
      finishRequest(epoch);
    }
  };

  const handleCancel = () => {
    if (cancellingRef.current) return;
    cancellingRef.current = true;
    epochRef.current += 1;
    pendingRef.current = false;
    setPending(false);
    clearSensitive();
    setPhase(initialNext === 'enrollment_required' ? 'setup_loading' : 'verify');
    void Promise.resolve()
      .then(() => onCancel())
      .catch(() => {})
      .finally(() => {
        cancellingRef.current = false;
      });
  };

  const switchToRecovery = (origin: 'verify' | 'setup') => {
    if (pendingRef.current) return;
    epochRef.current += 1;
    pendingRef.current = false;
    setPending(false);
    setSetup(null);
    setSetupProblem(null);
    setCode('');
    setRecoveryCode('');
    setFieldError(null);
    setProblem(null);
    setRecoveryAttempted(false);
    setRecoveryOrigin(origin);
    setPhase('recovery');
  };

  const switchBackToVerify = () => {
    if (pendingRef.current) return;
    epochRef.current += 1;
    setRecoveryCode('');
    setFieldError(null);
    setProblem(null);
    setRecoveryAttempted(false);
    setRecoveryOrigin(null);
    setPhase('verify');
  };

  if (phase === 'done') {
    return (
      <Card className="dev-mfa">
        <CardHeader title="验证通过" hint="正在进入运维后台…" />
        <div className="dev-mfa__body">
          <p className="dev-mfa__lead">身份已确认，请稍候。</p>
        </div>
      </Card>
    );
  }

  const title =
    phase === 'confirm_expired'
      ? '确认已失效'
      : phase === 'verify'
      ? '验证身份验证器'
      : phase === 'recovery'
        ? '使用恢复码重新绑定'
        : phase === 'ack'
          ? '保存恢复码'
          : recoveryRebind
            ? '重新绑定身份验证器'
            : '绑定身份验证器';
  const hint =
    phase === 'confirm_expired'
      ? '新恢复码已从本页清除，请返回登录后重新开始。'
      : phase === 'verify'
      ? '请输入身份验证器中当前显示的 6 位动态码；已丢失验证器时可改用恢复码重新绑定。'
      : phase === 'recovery'
        ? '每个恢复码只能使用一次；验证成功后需要重新绑定身份验证器，不会直接进入后台。'
        : phase === 'ack'
          ? '新验证器已绑定成功，以下 10 个恢复码只显示一次。'
          : '使用常用身份验证器扫描二维码，或在无法扫码时手动录入密钥。';

  return (
    <Card className="dev-mfa">
      <CardHeader title={title} hint={hint} />
      <div className="dev-mfa__body">
        {problem && (
          <Alert kind="warn">
            <div>{problem.title}</div>
            <div className="muted">{problem.desc}</div>
          </Alert>
        )}

        {phase === 'setup_loading' && (
          <>
            <Alert kind="ok">
              <div>正在获取绑定信息，请稍候…</div>
            </Alert>
            <div className="dev-mfa__actions">
              <Button variant="sm" onClick={handleCancel}>
                取消并返回登录
              </Button>
            </div>
          </>
        )}

        {phase === 'setup_error' && setupProblem && (
          <Alert kind="bad">
            <div>{setupProblem.title}</div>
            <div>{setupProblem.desc}</div>
          </Alert>
        )}

        {phase === 'setup' && setup && (
          <>
            <div className="dev-mfa__qr-row">
              <div
                className="dev-mfa__qr"
                data-testid="mfa-setup-qr"
                role="img"
                aria-label="身份验证器绑定二维码"
              >
                <QRCodeSVG
                  value={setup.otpauthUri}
                  size={176}
                  level="M"
                  marginSize={2}
                  title="身份验证器绑定二维码"
                />
              </div>
              <div className="dev-mfa__manual">
                <div className="dev-mfa__label">手动录入密钥</div>
                <code className="dev-mfa__secret" data-testid="mfa-setup-secret">
                  {setup.secret}
                </code>
                <p className="dev-mfa__hint">
                  无法扫码时，可在手机或另一台设备的手动输入选项中录入以上密钥继续绑定；显示密钥时请避免截图或发送给他人。
                </p>
              </div>
            </div>
            <form className="dev-mfa__form" onSubmit={handleVerify} noValidate>
              <FormGrid>
                <Field label="动态码" required error={fieldError ?? undefined}>
                  <Input
                    name="code"
                    value={code}
                    onChange={(value) => {
                      setCode(value);
                      setFieldError(null);
                      setProblem(null);
                    }}
                    placeholder="6 位数字（可含前导零）"
                    disabled={pending}
                    error={Boolean(fieldError)}
                  />
                </Field>
              </FormGrid>
              <p className="dev-mfa__hint">
                输入身份验证器当前显示的 6 位动态码；若数字以 0 开头请完整输入。
              </p>
              <div className="dev-mfa__actions">
                <Button type="submit" variant="pri" disabled={pending}>
                  {pending ? '验证中…' : '验证并继续'}
                </Button>
                <Button
                  variant="sm"
                  disabled={pending}
                  onClick={() => {
                    void startSetup();
                  }}
                >
                  重新获取绑定信息
                </Button>
                {recoveryRebind && (
                  <Button
                    variant="sm"
                    disabled={pending}
                    onClick={() => switchToRecovery('setup')}
                  >
                    改用其他恢复码
                  </Button>
                )}
                <Button variant="sm" onClick={handleCancel}>
                  取消并返回登录
                </Button>
              </div>
            </form>
          </>
        )}

        {phase === 'verify' && (
          <form className="dev-mfa__form" onSubmit={handleVerify} noValidate>
            <FormGrid>
              <Field label="动态码" required error={fieldError ?? undefined}>
                <Input
                  name="code"
                  value={code}
                  onChange={(value) => {
                    setCode(value);
                    setFieldError(null);
                    setProblem(null);
                  }}
                  placeholder="6 位数字（可含前导零）"
                  disabled={pending}
                  error={Boolean(fieldError)}
                />
              </Field>
            </FormGrid>
            <p className="dev-mfa__hint">请输入身份验证器当前显示的 6 位动态码。</p>
            <div className="dev-mfa__actions">
              <Button type="submit" variant="pri" disabled={pending}>
                {pending ? '验证中…' : '验证并进入后台'}
              </Button>
              <Button
                variant="sm"
                disabled={pending}
                onClick={() => switchToRecovery('verify')}
              >
                改用恢复码
              </Button>
              <Button variant="sm" onClick={handleCancel}>
                取消并返回登录
              </Button>
            </div>
          </form>
        )}

        {phase === 'recovery' && (
          <form className="dev-mfa__form" onSubmit={handleRecover} noValidate>
            <FormGrid>
              <Field label="恢复码" required error={fieldError ?? undefined}>
                <Input
                  name="recoveryCode"
                  value={recoveryCode}
                  onChange={(value) => {
                    setRecoveryCode(value);
                    setFieldError(null);
                    setProblem(null);
                  }}
                  placeholder="例如 XXXX-XXXX-XXXX"
                  disabled={pending}
                  error={Boolean(fieldError)}
                />
              </Field>
            </FormGrid>
            <p className="dev-mfa__hint">
              请输入一个未使用的恢复码；成功后进入重新绑定流程，不会直接进入后台。
            </p>
            <div className="dev-mfa__actions">
              <Button type="submit" variant="pri" disabled={pending}>
                {pending ? '验证中…' : '验证恢复码'}
              </Button>
              {recoveryOrigin === 'verify' && !recoveryAttempted && (
                <Button variant="sm" disabled={pending} onClick={switchBackToVerify}>
                  改用动态码
                </Button>
              )}
              <Button variant="sm" onClick={handleCancel}>
                取消并返回登录
              </Button>
            </div>
          </form>
        )}

        {phase === 'ack' && recoveryCodes && (
          <form className="dev-mfa__form" onSubmit={handleAck} noValidate>
            <Alert kind="warn">
              <div>以下 {DEVELOPER_MFA_RECOVERY_CODE_COUNT} 个恢复码只显示一次，请立即离线保存。</div>
              <div className="muted">不要截图、复制或发送给他人；离开本页后无法再次查看。</div>
            </Alert>
            <ol className="dev-mfa__codes" data-testid="mfa-recovery-codes" aria-label="恢复码列表">
              {recoveryCodes.map((item, index) => (
                <li key={index}>
                  <code>{item}</code>
                </li>
              ))}
            </ol>
            <label className="dev-mfa__check">
              <input
                type="checkbox"
                name="savedConfirmed"
                checked={savedConfirmed}
                disabled={pending}
                onChange={(event) => {
                  setSavedConfirmed(event.target.checked);
                  setProblem(null);
                }}
              />
              <span>我已离线保存全部 {DEVELOPER_MFA_RECOVERY_CODE_COUNT} 个恢复码</span>
            </label>
            <div className="dev-mfa__actions">
              <Button type="submit" variant="pri" disabled={pending || !savedConfirmed}>
                {pending ? '确认中…' : '确认已保存并进入后台'}
              </Button>
              <Button variant="sm" onClick={handleCancel}>
                取消并返回登录
              </Button>
            </div>
          </form>
        )}

        {phase === 'confirm_expired' && (
          <>
            <Alert kind="warn">
              <div>确认已失效</div>
              <div className="muted">
                验证挑战无效或已过期，本页的 10 个恢复码已清除且不会自动重试；如果新验证器已完成绑定，请返回登录后使用新验证器登录，或在登录后重新生成恢复码。
              </div>
            </Alert>
            <div className="dev-mfa__actions">
              <Button variant="sm" onClick={handleCancel}>
                取消并返回登录
              </Button>
            </div>
          </>
        )}

        {phase === 'setup_error' && (
          <div className="dev-mfa__actions">
            <Button
              variant="pri"
              disabled={pending}
              onClick={() => {
                void startSetup();
              }}
            >
              重试获取绑定信息
            </Button>
            <Button variant="sm" disabled={pending} onClick={handleCancel}>
              取消并返回登录
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

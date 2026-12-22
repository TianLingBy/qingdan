import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi, type DeveloperAuthApi } from '../../api/developer-auth';
import { LoginInteractiveStage } from '../../components/LoginInteractiveStage';
import type { MeteorBackdropTone } from '../../components/MeteorBackdrop';
import { Alert, Button, Field, Input } from '../../ui';
import './CustomerDirectoryPage.css';

/**
 * 开发者后台独立登录（/developer/login）。
 *
 * - 只用开发者 auth 契约的 code/login（独立 HttpOnly Cookie），不发员工会话或 bearer；
 * - 成功后直接进入真实客户目录 /developer/customers，不做可控外站 returnTo；
 * - 不在页面输出验证码/凭据；401 与 403 文案分开。
 */
export function validateDeveloperLoginInput(input: {
  readonly phone: string;
  readonly code: string;
}): string | null {
  if (!/^1[0-9]{10}$/.test(input.phone)) return '手机号必须是 11 位数字、以 1 开头';
  if (!/^\d{6}$/.test(input.code)) return '验证码必须是 6 位数字';
  return null;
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

export function DeveloperLoginPage({ api = createDeveloperAuthApi() }: { readonly api?: DeveloperAuthApi }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState<DeveloperAuthProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);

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
    onSuccess: async () => {
      setProblem(null);
      // 登录身份变了：清掉旧开发者数据缓存再进真实客户目录。
      queryClient.removeQueries({ queryKey: ['developer-customer-accounts'] });
      await navigate({ to: '/developer/customers', replace: true });
    },
    onError: (error) => {
      setNotice(null);
      setProblem(describeDeveloperAuthError(error));
    },
  });

  const bgTone: MeteorBackdropTone = login.isSuccess
    ? 'success'
    : inputError || problem
      ? 'error'
      : 'neutral';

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
            多租户目录
            <br />与<em>集成联调</em>入口
          </h1>
          <p className="lg-brand-desc">独立会话鉴权，用于管理客户目录、授权与联调诊断。</p>
          <div className="lg-foot">QINGDAN · DEVELOPER CONSOLE</div>
        </aside>

        <main className="lg-formpane" data-lg-card>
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
                {login.isPending ? '登录中…' : '登录并进入客户目录'}
              </Button>
            </div>

            <p className="lg-hint lg-hint--foot">仅限已授权开发者账号，使用独立 HttpOnly 会话。</p>
          </div>
        </main>
      </div>
    </LoginInteractiveStage>
  );
}

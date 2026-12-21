import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { createDeveloperAuthApi, type DeveloperAuthApi } from '../../api/developer-auth';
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

  return (
    <main className="dev-login-stage">
      <div className="dev-login-card">
        <aside className="dev-login-brand" aria-hidden="true">
          <div>
            <div className="dev-login-brand-row">
              <div className="dev-login-logo">轻</div>
              <b>轻单 v3.0</b>
            </div>
            <p className="dev-login-slogan">
              轻量进销存
              <br />
              与业财一体化
            </p>
            <p className="dev-login-desc">开发者入口用于管理多租户客户目录、API 密钥与集成联调。</p>
          </div>
          <div className="dev-login-foot">开发者独立会话 · 安全鉴权</div>
        </aside>

        <div className="dev-login-form">
          <h1>开发者登录</h1>
          <p className="dev-login-sub">手机号验证码登录</p>

          <Field label="手机号" required>
            <Input value={phone} onChange={setPhone} placeholder="11 位手机号" />
          </Field>

          <div className="dev-login-code-row">
            <Field label="验证码" required>
              <Input value={code} onChange={setCode} placeholder="6 位数字" />
            </Field>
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

          <div className="dev-login-submit">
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
        </div>
      </div>
    </main>
  );
}

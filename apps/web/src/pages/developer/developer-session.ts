import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import { describeDeveloperLogoutFailure } from './developer-ops-rules';

export type DeveloperLogoutStatus = 'idle' | 'pending' | 'failed';

export interface UseDeveloperLogoutOptions {
  /** 仅在服务端确认退出成功或明确 401 会话失效后调用。 */
  readonly onConfirmed?: () => void | Promise<void>;
  /** 测试/既有注入客户端使用；默认调用真实 `/developer/auth/logout`。 */
  readonly logoutFn?: () => Promise<unknown>;
}

export interface DeveloperLogoutAllState {
  readonly status: DeveloperLogoutStatus;
  readonly errorMessage: string | null;
}

let logoutAllState: DeveloperLogoutAllState = { status: 'idle', errorMessage: null };
const logoutAllListeners = new Set<() => void>();
let logoutAllInFlight = false;
let logoutAllRequestFn: (() => Promise<unknown>) | undefined;
const SERVER_LOGOUT_ALL_SNAPSHOT: DeveloperLogoutAllState = {
  status: 'idle',
  errorMessage: null,
};

function updateLogoutAllState(next: DeveloperLogoutAllState): void {
  logoutAllState = next;
  for (const listener of logoutAllListeners) listener();
}

function subscribeLogoutAll(listener: () => void): () => void {
  logoutAllListeners.add(listener);
  return () => {
    logoutAllListeners.delete(listener);
  };
}

function getLogoutAllSnapshot(): DeveloperLogoutAllState {
  return logoutAllState;
}

function getLogoutAllServerSnapshot(): DeveloperLogoutAllState {
  return SERVER_LOGOUT_ALL_SNAPSHOT;
}

async function performDeveloperLogoutAll(): Promise<void> {
  if (logoutAllInFlight) return;
  logoutAllInFlight = true;
  updateLogoutAllState({ status: 'pending', errorMessage: null });
  const logoutFn = logoutAllRequestFn ?? (() => createDeveloperAuthApi().logoutAll());
  let confirmed = false;
  let message: string | null = null;
  try {
    await logoutFn();
    confirmed = true;
  } catch (error) {
    const outcome = describeDeveloperLogoutFailure(error);
    confirmed = outcome.confirmed;
    message = outcome.message;
  }
  if (!confirmed) {
    logoutAllInFlight = false;
    updateLogoutAllState({ status: 'failed', errorMessage: message });
    return;
  }
  if (typeof window !== 'undefined') {
    // 与单设备退出同语义：确认后跳独立登录页；pending 状态保留到整页导航完成，避免旧数据闪回。
    window.location.assign('/developer/login');
    return;
  }
  logoutAllInFlight = false;
  updateLogoutAllState({ status: 'idle', errorMessage: null });
}

/** 登录安全面板发起「退出全部设备」；成功后复用原退出语义跳独立登录页，失败可手动重试。 */
export function beginDeveloperLogoutAll(logoutFn?: () => Promise<unknown>): void {
  if (logoutFn) logoutAllRequestFn = logoutFn;
  if (logoutAllState.status === 'pending') return;
  void performDeveloperLogoutAll();
}

export function retryDeveloperLogoutAll(logoutFn?: () => Promise<unknown>): void {
  if (logoutFn) logoutAllRequestFn = logoutFn;
  if (logoutAllState.status === 'pending') return;
  void performDeveloperLogoutAll();
}

/** 仅测试使用：重置模块级全部下线状态，避免用例间串扰。 */
export function resetDeveloperLogoutAllStateForTests(): void {
  logoutAllInFlight = false;
  logoutAllRequestFn = undefined;
  updateLogoutAllState({ status: 'idle', errorMessage: null });
}

export function useDeveloperLogoutAll(logoutFn?: () => Promise<unknown>) {
  const state = useSyncExternalStore(
    subscribeLogoutAll,
    getLogoutAllSnapshot,
    getLogoutAllServerSnapshot,
  );
  const logoutFnRef = useRef(logoutFn);
  logoutFnRef.current = logoutFn;
  return {
    status: state.status,
    errorMessage: state.errorMessage,
    logoutAll: () => beginDeveloperLogoutAll(logoutFnRef.current),
    retryLogoutAll: () => retryDeveloperLogoutAll(logoutFnRef.current),
  };
}

/**
 * 统一开发者退出状态机：
 * - 点击后立即进入 pending（页面必须立刻替换成退出界面清屏隔离旧数据）；
 * - 只有服务端 2xx 确认成功或明确 401（会话已失效）才算退出成功；
 * - 网络错误、5xx、403 等一律进入 failed 并给出「未确认退出，请勿离开设备」警告；
 * - 失败后不自动重试、不自动跳转；用户手动调用 retryLogout 才再发一次请求；
 * - 在途期间防重，不触碰员工会话。
 */
export function useDeveloperLogout(options: UseDeveloperLogoutOptions = {}) {
  const [status, setStatus] = useState<DeveloperLogoutStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const logoutAll = useSyncExternalStore(
    subscribeLogoutAll,
    getLogoutAllSnapshot,
    getLogoutAllServerSnapshot,
  );
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    // StrictMode 开发模式会执行 setup → cleanup → setup；重挂载时必须恢复 mountedRef，
    // 否则退出失败/成功的回调会被误判为已卸载而永远停在 pending。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const attempt = () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setStatus('pending');
    setErrorMessage(null);

    const run = async (): Promise<
      { readonly confirmed: true } | { readonly confirmed: false; readonly message: string }
    > => {
      const logoutFn =
        optionsRef.current.logoutFn ?? (() => createDeveloperAuthApi().logout());
      try {
        await logoutFn();
        return { confirmed: true };
      } catch (error) {
        const outcome = describeDeveloperLogoutFailure(error);
        if (outcome.confirmed) return { confirmed: true };
        return { confirmed: false, message: outcome.message };
      }
    };

    void run().then(async (outcome) => {
      if (!outcome.confirmed) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setStatus('failed');
          setErrorMessage(outcome.message);
        }
        return;
      }

      const onConfirmed = optionsRef.current.onConfirmed;
      if (onConfirmed) {
        try {
          await onConfirmed();
        } catch {
          // onConfirmed 仅做本地清理/切回登录态，不因回调异常假装退出失败。
        }
        inFlightRef.current = false;
        if (mountedRef.current) setStatus('idle');
        return;
      }

      if (typeof window !== 'undefined') {
        // 保留 pending/清屏状态直到整页导航完成，避免旧页面内容闪回。
        window.location.assign('/developer/login');
        return;
      }
      inFlightRef.current = false;
      if (mountedRef.current) setStatus('idle');
    });
  };

  // 任何页面的「退出全部设备」也走同一清屏/警告/手动重试状态机，避免各页面重复实现。
  if (logoutAll.status !== 'idle') {
    return {
      status: logoutAll.status,
      errorMessage: logoutAll.errorMessage,
      logout: attempt,
      retryLogout: () => retryDeveloperLogoutAll(),
    };
  }
  return { status, errorMessage, logout: attempt, retryLogout: attempt };
}

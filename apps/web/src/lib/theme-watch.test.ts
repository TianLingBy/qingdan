import { describe, expect, it, vi, afterEach } from 'vitest';
import { applyTheme, subscribeTheme } from './theme';

/**
 * 守卫「会话中途切到跟随系统后不再实时跟随」这个 bug（2026-12-05 审计发现）。
 *
 * 旧实现只在 initTheme 且启动时偏好已是 system 才挂 matchMedia 监听；
 * 用户在设置页从亮色切到「跟随系统」不会挂上，之后系统换色界面不动。
 * 现在 applyTheme 在 mode==='system' 时就挂。
 */

interface FakeMq {
  addEventListener?: (type: string, cb: () => void) => void;
  addListener?: (cb: () => void) => void;
  fire: () => void;
}

function installWindow(): { mq: FakeMq } {
  const listeners: (() => void)[] = [];
  const mq: FakeMq = {
    addEventListener: (_t, cb) => listeners.push(cb),
    addListener: (cb) => listeners.push(cb),
    fire: () => listeners.forEach((cb) => cb()),
  };
  (globalThis as unknown as { window: unknown }).window = {
    matchMedia: () => mq,
  };
  return { mq };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('applyTheme(system) 必须挂上系统变更监听', () => {
  it('会话中途切到 system 后，系统换色能通知订阅者', () => {
    const { mq } = installWindow();
    const onChange = vi.fn();
    const off = subscribeTheme(onChange);

    // 模拟设置页执行 applyTheme('system')——不是 initTheme
    applyTheme('system');

    mq.fire();

    expect(onChange).toHaveBeenCalled();
    off();
  });

  it('F12：主动切换主题 applyTheme 会通知 subscribeTheme 订阅者（供设置页同步）', () => {
    const onChange = vi.fn();
    const off = subscribeTheme(onChange);

    applyTheme('dark', {
      env: {
        root: { dataset: {}, style: {} },
        storage: { getItem: () => null, setItem: () => {} },
        prefersDark: () => false,
      },
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });
});

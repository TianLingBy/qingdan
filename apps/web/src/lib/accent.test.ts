import { describe, expect, it } from 'vitest';
import {
  applyAccent,
  DEFAULT_ACCENT,
  initTheme,
  readStoredAccent,
  type ThemeEnv,
  type ThemeStorage,
} from './theme';

/**
 * 强调色（2026-12-06）：设置页四个色块原来点了没反应（只有 style={{'--c':color}}，
 * 无 onClick、不写存储、不改 --accent）。这组测试锁住「真能改」的三件事：
 * 写 html[data-accent]、持久化、启动时回读。
 */

function fakeRoot(): { dataset: { mode?: string; accent?: string }; style: { colorScheme?: string } } {
  return { dataset: {}, style: {} };
}

function fakeStorage(initial: Record<string, string> = {}): ThemeStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function env(overrides: Partial<ThemeEnv> = {}): ThemeEnv & { root: ReturnType<typeof fakeRoot> } {
  return {
    root: fakeRoot(),
    storage: fakeStorage(),
    prefersDark: () => false,
    ...overrides,
  } as ThemeEnv & { root: ReturnType<typeof fakeRoot> };
}

describe('强调色', () => {
  it('applyAccent 写 dataset.accent 并持久化', () => {
    const e = env();
    applyAccent('blue', { env: e });
    expect(e.root.dataset.accent).toBe('blue');
    expect(readStoredAccent(e.storage)).toBe('blue');
  });

  it('persist:false 只改当前会话，不写存储（启动回填时用）', () => {
    const e = env({ storage: fakeStorage({ 'qingdan.accent': 'green' }) });
    applyAccent('violet', { env: e, persist: false });
    expect(e.root.dataset.accent).toBe('violet');
    expect(readStoredAccent(e.storage)).toBe('green');
  });

  it('存储里的值坏掉时回默认橙，不炸', () => {
    expect(readStoredAccent(fakeStorage({ 'qingdan.accent': 'neon-pink' }))).toBe(DEFAULT_ACCENT);
    expect(readStoredAccent(fakeStorage())).toBe(DEFAULT_ACCENT);
  });

  it('initTheme 启动时把已存强调色贴上（刷新后不跳回默认橙）', () => {
    const e = env({ storage: fakeStorage({ 'qingdan.accent': 'blue' }) });
    initTheme({ env: e });
    expect(e.root.dataset.accent).toBe('blue');
  });
});

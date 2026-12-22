import { describe, expect, it } from 'vitest';
import {
  applyDensity,
  applyFontSize,
  applyModalBlur,
  applyMotion,
  applyRadius,
  applyTheme,
  DEFAULT_ACCENT,
  DEFAULT_THEME_MODE,
  DEFAULT_UI_PREFS,
  initTheme,
  isThemeMode,
  readStoredMode,
  readStoredUiPrefs,
  resetAllUiPreferences,
  resolveTheme,
  THEME_STORAGE_KEY,
  UI_PREF_KEYS,
  type ThemeEnv,
  type ThemeStorage,
} from './theme';

/** 假 DOM：只要 dataset 与 style 两个字段，node 环境就能跑（本仓库没装 jsdom）。 */
function fakeRoot(): {
  dataset: {
    mode?: string;
    accent?: string;
    density?: string;
    fontSize?: string;
    radius?: string;
    motion?: string;
    modalBlur?: string;
  };
  style: { colorScheme?: string };
} {
  return { dataset: {}, style: {} };
}

/** 假存储：内存 map，可选地抛错模拟隐私模式。 */
function fakeStorage(initial: Record<string, string> = {}, broken = false): ThemeStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => {
      if (broken) throw new Error('denied');
      return map.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (broken) throw new Error('denied');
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

describe('主题（INC-2026-11-29-01 修复项）', () => {
  it('resolveTheme：system 跟随系统，显式值原样返回', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('isThemeMode 只认三种取值', () => {
    expect(isThemeMode('system')).toBe(true);
    expect(isThemeMode('dark')).toBe(true);
    expect(isThemeMode('auto')).toBe(false);
    expect(isThemeMode(null)).toBe(false);
  });

  it('readStoredMode：没存过 / 存了脏值都退回默认（跟随系统）', () => {
    expect(readStoredMode(fakeStorage())).toBe(DEFAULT_THEME_MODE);
    expect(readStoredMode(fakeStorage({ [THEME_STORAGE_KEY]: '斜杠' }))).toBe(DEFAULT_THEME_MODE);
    expect(readStoredMode(fakeStorage({ [THEME_STORAGE_KEY]: 'dark' }))).toBe('dark');
  });

  it('applyTheme 写 data-mode 与 color-scheme，并持久化偏好', () => {
    const e = env();

    expect(applyTheme('dark', { env: e })).toBe('dark');
    expect(e.root.dataset.mode).toBe('dark');
    expect(e.root.style.colorScheme).toBe('dark');
    expect(e.storage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    expect(applyTheme('light', { env: e })).toBe('light');
    expect(e.root.dataset.mode).toBe('light');
    expect(e.root.style.colorScheme).toBe('light');
  });

  it('applyTheme(system) 按系统偏好落地，但存的是 system 而不是解析结果', () => {
    const dark = env({ prefersDark: () => true });
    expect(applyTheme('system', { env: dark })).toBe('dark');
    expect(dark.root.dataset.mode).toBe('dark');
    expect(dark.storage.getItem(THEME_STORAGE_KEY)).toBe('system');

    const light = env({ prefersDark: () => false });
    expect(applyTheme('system', { env: light })).toBe('light');
    expect(light.root.dataset.mode).toBe('light');
    expect(light.storage.getItem(THEME_STORAGE_KEY)).toBe('system');
  });

  it('applyTheme 的 prefersDark 显式传入时优先于注入的系统偏好', () => {
    const e = env({ prefersDark: () => false });
    expect(applyTheme('system', { env: e, prefersDark: true })).toBe('dark');
    expect(e.root.dataset.mode).toBe('dark');
  });

  it('applyTheme(persist:false) 不写存储（跟随系统变更时用）', () => {
    const e = env({ prefersDark: () => true });
    applyTheme('system', { env: e, persist: false });
    expect(e.storage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('initTheme 在没有偏好时按系统走，不写存储', () => {
    const e = env({ prefersDark: () => true });
    expect(initTheme({ env: e })).toBe('dark');
    expect(e.root.dataset.mode).toBe('dark');
    expect(e.storage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('initTheme 会尊重已保存的偏好（存 light 但系统暗色 → 仍是亮色）', () => {
    const e = env({
      prefersDark: () => true,
      storage: fakeStorage({ [THEME_STORAGE_KEY]: 'light' }),
    });
    expect(initTheme({ env: e })).toBe('light');
    expect(e.root.dataset.mode).toBe('light');
  });

  it('存储不可用时不崩（隐私模式），主题照常落地', () => {
    const e = env({ storage: fakeStorage({}, true), prefersDark: () => true });
    expect(readStoredMode(e.storage)).toBe(DEFAULT_THEME_MODE);
    expect(applyTheme('dark', { env: e })).toBe('dark');
    expect(e.root.dataset.mode).toBe('dark');
  });
});

describe('界面与排版偏好（纯本机）', () => {
  it('未保存或脏值时回退到默认值', () => {
    expect(readStoredUiPrefs(fakeStorage())).toEqual(DEFAULT_UI_PREFS);
    expect(
      readStoredUiPrefs(
        fakeStorage({
          [UI_PREF_KEYS.density]: 'huge',
          [UI_PREF_KEYS.fontSize]: 'xl',
          [UI_PREF_KEYS.radius]: 'none',
          [UI_PREF_KEYS.motion]: 'fast',
          [UI_PREF_KEYS.modalBlur]: 'extreme',
        }),
      ),
    ).toEqual(DEFAULT_UI_PREFS);
  });

  it('各偏好写对应 dataset 与 localStorage，并在 initTheme 时回读', () => {
    const e = env();
    applyDensity('compact', { env: e });
    applyFontSize('lg', { env: e });
    applyRadius('round', { env: e });
    applyMotion('reduced', { env: e });
    applyModalBlur('strong', { env: e });

    expect(e.root.dataset).toMatchObject({
      density: 'compact',
      fontSize: 'lg',
      radius: 'round',
      motion: 'reduced',
      modalBlur: 'strong',
    });

    const freshRoot = fakeRoot();
    initTheme({ env: { ...e, root: freshRoot } });
    expect(freshRoot.dataset).toMatchObject({
      density: 'compact',
      fontSize: 'lg',
      radius: 'round',
      motion: 'reduced',
      modalBlur: 'strong',
    });
  });

  it('resetAllUiPreferences 一键重置主题、强调色和全部排版偏好', () => {
    const e = env({ prefersDark: () => false });
    applyTheme('dark', { env: e });
    applyDensity('compact', { env: e });
    applyFontSize('sm', { env: e });
    applyRadius('sharp', { env: e });
    applyMotion('reduced', { env: e });
    applyModalBlur('off', { env: e });

    expect(resetAllUiPreferences({ env: e })).toEqual(DEFAULT_UI_PREFS);
    expect(e.root.dataset).toMatchObject({
      mode: 'light',
      accent: DEFAULT_ACCENT,
      density: 'standard',
      fontSize: 'md',
      radius: 'default',
      motion: 'standard',
      modalBlur: 'standard',
    });
    expect(e.storage.getItem(THEME_STORAGE_KEY)).toBe('system');
  });
});

/**
 * 主题（亮 / 暗 / 跟随系统）。
 *
 * 为什么要有这个文件：INC-2026-11-29-01 之前，主题是 `main.tsx` 里写死的一行
 * `document.documentElement.dataset.mode = 'light'`——界面里没有开关，暗色永远关不上，
 * 而设计稿（`design/v3.0/index.html`）右上角本来就有太阳/月亮切换。
 *
 * 约定（与 `apps/web/src/styles/tokens-v30.css` 配套）：
 * - 开关属性统一是 `html[data-mode="light"|"dark"]`，不写稿子早期的 `data-theme`；
 * - 用户偏好存 `localStorage`，三种取值 `system` / `light` / `dark`；
 * - `system` 时按 `prefers-color-scheme` 实时跟随，系统切换后无需刷新；
 * - 页面与组件**一律不直接写 `dataset.mode`**，只调 `applyTheme`，否则会盖掉「跟随系统」。
 *
 * 依赖（document / localStorage / matchMedia）全部走参数注入 —— 单测在 node 环境跑，
 * 不需要 jsdom（本仓库也没装，别为这个加依赖）。
 */

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'qingdan.theme-mode';
export const DEFAULT_THEME_MODE: ThemeMode = 'system';

const MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];

/** 只需要这两个字段，方便测试传一个普通对象。 */
export interface ThemeRoot {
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
}

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
}

export interface ThemeEnv {
  root: ThemeRoot;
  storage: ThemeStorage;
  prefersDark: () => boolean;
}

/** 把偏好解析成实际生效的主题；系统偏好由调用方注入，便于测试。 */
export function resolveTheme(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  if (mode === 'system') {
    return prefersDark ? 'dark' : 'light';
  }
  return mode;
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

/** 内存兜底：隐私模式下 localStorage 抛错时用它，保证本次会话仍能工作。 */
function memoryStorage(): ThemeStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function defaultStorage(): ThemeStorage {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* 访问 localStorage 本身就抛（部分隐私模式） */
  }
  return memoryStorage();
}

function defaultRoot(): ThemeRoot {
  if (typeof document === 'undefined') return { dataset: {}, style: {} };
  return document.documentElement as unknown as ThemeRoot;
}

/** 浏览器侧的系统偏好；非浏览器环境一律当作亮色。 */
export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function defaultEnv(): ThemeEnv {
  return { root: defaultRoot(), storage: defaultStorage(), prefersDark: systemPrefersDark };
}

/** 读取已保存的偏好；读取失败（隐私模式 / 手工改坏）时退回默认值。 */
export function readStoredMode(storage: ThemeStorage = defaultStorage()): ThemeMode {
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(raw) ? raw : DEFAULT_THEME_MODE;
  } catch {
    return DEFAULT_THEME_MODE;
  }
}

export interface ApplyThemeOptions {
  /** 是否把偏好写回存储（跟随系统变更的被动刷新不写）。 */
  persist?: boolean;
  /** 覆盖系统偏好（默认读 window.matchMedia）。 */
  prefersDark?: boolean;
  env?: Partial<ThemeEnv>;
}

/**
 * 应用主题：写 `data-mode`、同步 `color-scheme`（滚动条与原生控件跟着变）、存偏好。
 * 返回实际生效的亮/暗，供调用方做 UI 状态。
 */
export function applyTheme(mode: ThemeMode, options: ApplyThemeOptions = {}): ResolvedTheme {
  const env = { ...defaultEnv(), ...options.env };
  const prefersDark = options.prefersDark ?? env.prefersDark();
  const persist = options.persist ?? true;
  const resolved = resolveTheme(mode, prefersDark);

  env.root.dataset.mode = resolved;
  // color-scheme 让浏览器把滚动条、原生下拉、自动填充底色一起切过去
  env.root.style.colorScheme = resolved;

  if (persist) {
    try {
      env.storage.setItem?.(THEME_STORAGE_KEY, mode);
    } catch {
      /* 存不了就算了，本次会话仍然生效 */
    }
  }
  // 只要当前是「跟随系统」就确保监听已挂上（会话中途切过去也能实时跟）。
  if (mode === 'system') watchSystem();
  if (persist) emitThemeChange();
  return resolved;
}

let watching = false;

/** 主题实际生效值变化时的订阅者（会话中途切「跟随系统」后系统换色也要能重渲染）。 */
const themeListeners = new Set<() => void>();

/** 订阅「实际生效的亮/暗」变化；返回取消订阅函数。 */
export function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function emitThemeChange(): void {
  for (const listener of themeListeners) listener();
}

/**
 * 跟随系统的实时监听（只挂一次）。
 *
 * 2026-12-05 修：原先只在 `initTheme` 且启动时偏好已是 `system` 才挂，
 * 用户在会话里从亮色切到「跟随系统」不会挂上——之后系统换色界面不动，
 * 与本文件承诺的「实时跟随」相反。现在由 `applyTheme` 按需挂。
 */
function watchSystem(): void {
  if (watching || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return;
  }
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const handler = (): void => {
    if (readStoredMode() !== 'system') {
      return;
    }
    applyTheme('system', { persist: false });
    emitThemeChange();
  };
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', handler);
  } else if (typeof mq.addListener === 'function') {
    mq.addListener(handler);
  }
  watching = true;
}

/**
 * 启动时调用一次：按已保存的偏好定主题（「跟随系统」的监听由 applyTheme 负责挂上）。
 */
/* --------------------------- 强调色（2026-12-06） --------------------------- */

/** 强调色档位。与 `app-v30-ext.css` 的 `html[data-accent=…]` 一一对应。 */
export type AccentKey = 'orange' | 'blue' | 'green' | 'violet';

export const ACCENT_STORAGE_KEY = 'qingdan.accent';
export const DEFAULT_ACCENT: AccentKey = 'orange';

export const ACCENT_KEYS: readonly AccentKey[] = ['orange', 'blue', 'green', 'violet'];

export function isAccentKey(value: unknown): value is AccentKey {
  return typeof value === 'string' && (ACCENT_KEYS as readonly string[]).includes(value);
}

/** 读本机保存的强调色；没存/存坏了都回默认。 */
export function readStoredAccent(storage: ThemeStorage = defaultStorage()): AccentKey {
  try {
    const raw = storage.getItem(ACCENT_STORAGE_KEY);
    return isAccentKey(raw) ? raw : DEFAULT_ACCENT;
  } catch {
    return DEFAULT_ACCENT;
  }
}

/**
 * 应用强调色：写 `html[data-accent]`，颜色本身由 CSS 提供。
 *
 * 组件不许直接写 `dataset.accent`（与主题同理：跳过这里就丢持久化）。
 */
export function applyAccent(
  accent: AccentKey,
  options: ApplyThemeOptions = {},
): AccentKey {
  const env = { ...defaultEnv(), ...options.env };
  const persist = options.persist ?? true;
  env.root.dataset.accent = accent;
  if (persist) {
    try {
      env.storage.setItem?.(ACCENT_STORAGE_KEY, accent);
    } catch {
      /* 存不了就算了，本次会话仍然生效 */
    }
  }
  return accent;
}

export function initTheme(options: ApplyThemeOptions = {}): ResolvedTheme {
  const env = { ...defaultEnv(), ...options.env };
  const mode = readStoredMode(env.storage);
  const resolved = applyTheme(mode, { ...options, persist: false, env });
  // 强调色与排版偏好和主题一起在启动时落地，避免刷新后跳回默认样式
  applyAccent(readStoredAccent(env.storage), { ...options, persist: false, env });
  initUiPrefs({ ...options, persist: false, env });
  return resolved;
}

/* --------------------- 界面与排版偏好（纯本机，不走后端） --------------------- */

export type DensityKey = 'compact' | 'standard' | 'comfortable';
export type FontSizeKey = 'sm' | 'md' | 'lg';
export type RadiusKey = 'sharp' | 'default' | 'round';
export type MotionKey = 'standard' | 'reduced';
export type ModalBlurKey = 'off' | 'standard' | 'strong';

export interface UiPrefs {
  readonly density: DensityKey;
  readonly fontSize: FontSizeKey;
  readonly radius: RadiusKey;
  readonly motion: MotionKey;
  readonly modalBlur: ModalBlurKey;
}

export const UI_PREF_KEYS = {
  density: 'qingdan.density',
  fontSize: 'qingdan.fontSize',
  radius: 'qingdan.radius',
  motion: 'qingdan.motion',
  modalBlur: 'qingdan.modalBlur',
} as const;

export const DEFAULT_UI_PREFS: UiPrefs = {
  density: 'standard',
  fontSize: 'md',
  radius: 'default',
  motion: 'standard',
  modalBlur: 'standard',
};

const DENSITY_VALUES: readonly DensityKey[] = ['compact', 'standard', 'comfortable'];
const FONT_SIZE_VALUES: readonly FontSizeKey[] = ['sm', 'md', 'lg'];
const RADIUS_VALUES: readonly RadiusKey[] = ['sharp', 'default', 'round'];
const MOTION_VALUES: readonly MotionKey[] = ['standard', 'reduced'];
const MODAL_BLUR_VALUES: readonly ModalBlurKey[] = ['off', 'standard', 'strong'];

function readEnumPref<T extends string>(
  storage: ThemeStorage,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  try {
    const raw = storage.getItem(key);
    return typeof raw === 'string' && (allowed as readonly string[]).includes(raw)
      ? (raw as T)
      : fallback;
  } catch {
    return fallback;
  }
}

function writePref(storage: ThemeStorage, key: string, value: string): void {
  try {
    storage.setItem?.(key, value);
  } catch {
    /* 存不了就算了，本次会话仍然生效 */
  }
}

function applyRootDataset(
  root: ThemeEnv['root'],
  attr: keyof ThemeEnv['root']['dataset'],
  value: string,
): void {
  root.dataset[attr] = value;
}

export function readStoredUiPrefs(storage: ThemeStorage = defaultStorage()): UiPrefs {
  return {
    density: readEnumPref(storage, UI_PREF_KEYS.density, DENSITY_VALUES, DEFAULT_UI_PREFS.density),
    fontSize: readEnumPref(storage, UI_PREF_KEYS.fontSize, FONT_SIZE_VALUES, DEFAULT_UI_PREFS.fontSize),
    radius: readEnumPref(storage, UI_PREF_KEYS.radius, RADIUS_VALUES, DEFAULT_UI_PREFS.radius),
    motion: readEnumPref(storage, UI_PREF_KEYS.motion, MOTION_VALUES, DEFAULT_UI_PREFS.motion),
    modalBlur: readEnumPref(storage, UI_PREF_KEYS.modalBlur, MODAL_BLUR_VALUES, DEFAULT_UI_PREFS.modalBlur),
  };
}

export function applyDensity(value: DensityKey, options: ApplyThemeOptions = {}): DensityKey {
  const env = { ...defaultEnv(), ...options.env };
  const next = (DENSITY_VALUES as readonly string[]).includes(value) ? value : DEFAULT_UI_PREFS.density;
  applyRootDataset(env.root, 'density', next);
  if (options.persist ?? true) writePref(env.storage, UI_PREF_KEYS.density, next);
  return next;
}

export function applyFontSize(value: FontSizeKey, options: ApplyThemeOptions = {}): FontSizeKey {
  const env = { ...defaultEnv(), ...options.env };
  const next = (FONT_SIZE_VALUES as readonly string[]).includes(value) ? value : DEFAULT_UI_PREFS.fontSize;
  applyRootDataset(env.root, 'fontSize', next);
  if (options.persist ?? true) writePref(env.storage, UI_PREF_KEYS.fontSize, next);
  return next;
}

export function applyRadius(value: RadiusKey, options: ApplyThemeOptions = {}): RadiusKey {
  const env = { ...defaultEnv(), ...options.env };
  const next = (RADIUS_VALUES as readonly string[]).includes(value) ? value : DEFAULT_UI_PREFS.radius;
  applyRootDataset(env.root, 'radius', next);
  if (options.persist ?? true) writePref(env.storage, UI_PREF_KEYS.radius, next);
  return next;
}

export function applyMotion(value: MotionKey, options: ApplyThemeOptions = {}): MotionKey {
  const env = { ...defaultEnv(), ...options.env };
  const next = (MOTION_VALUES as readonly string[]).includes(value) ? value : DEFAULT_UI_PREFS.motion;
  applyRootDataset(env.root, 'motion', next);
  if (options.persist ?? true) writePref(env.storage, UI_PREF_KEYS.motion, next);
  return next;
}

export function applyModalBlur(value: ModalBlurKey, options: ApplyThemeOptions = {}): ModalBlurKey {
  const env = { ...defaultEnv(), ...options.env };
  const next = (MODAL_BLUR_VALUES as readonly string[]).includes(value) ? value : DEFAULT_UI_PREFS.modalBlur;
  applyRootDataset(env.root, 'modalBlur', next);
  if (options.persist ?? true) writePref(env.storage, UI_PREF_KEYS.modalBlur, next);
  return next;
}

export function applyUiPrefs(prefs: UiPrefs, options: ApplyThemeOptions = {}): UiPrefs {
  return {
    density: applyDensity(prefs.density, options),
    fontSize: applyFontSize(prefs.fontSize, options),
    radius: applyRadius(prefs.radius, options),
    motion: applyMotion(prefs.motion, options),
    modalBlur: applyModalBlur(prefs.modalBlur, options),
  };
}

export function initUiPrefs(options: ApplyThemeOptions = {}): UiPrefs {
  const env = { ...defaultEnv(), ...options.env };
  return applyUiPrefs(readStoredUiPrefs(env.storage), { ...options, persist: false, env });
}

export function resetAllUiPreferences(options: ApplyThemeOptions = {}): UiPrefs {
  const env = { ...defaultEnv(), ...options.env };
  applyTheme(DEFAULT_THEME_MODE, { ...options, env });
  applyAccent(DEFAULT_ACCENT, { ...options, env });
  return applyUiPrefs(DEFAULT_UI_PREFS, { ...options, env });
}

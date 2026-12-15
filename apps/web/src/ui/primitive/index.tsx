import type { ReactNode } from 'react';
import { Icon, type IconName } from '../../components/icons/Icon';

/**
 * ui/primitive（#510 PR-1）：设计稿零件的唯一实现。
 *
 * 硬规矩（#510 / docs/ui/frontend-change-rules.md）：
 * - 组件只吃语义 props，不收自由 className（className 只允许在白名单布局场景）；
 * - 颜色/圆角/字号全部来自 app-v30.css 的稿子类（.btn/.chip/.st…）与 tokens-v30.css 的变量；
 *   本文件不写任何十六进制色值、不写 Tailwind。
 * - 稿子出处见 docs/ui/component-catalog.md。
 */

export type ButtonVariant = 'default' | 'pri' | 'ghost' | 'danger' | 'sm' | 'big';

export interface ButtonProps {
  readonly children: ReactNode;
  readonly variant?: ButtonVariant;
  readonly icon?: IconName;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly type?: 'button' | 'submit';
  readonly onClick?: () => void;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  default: '',
  pri: 'pri',
  ghost: 'ghost',
  danger: 'danger',
  sm: 'sm',
  big: 'big',
};

export function Button({ children, variant = 'default', icon, disabled, title, type = 'button', onClick }: ButtonProps) {
  const cls = ['btn', VARIANT_CLASS[variant]].filter(Boolean).join(' ');
  return (
    <button type={type} className={cls} disabled={disabled} title={title} onClick={onClick}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

export interface IconButtonProps {
  readonly name: IconName;
  readonly label: string;
  readonly title?: string;
  readonly disabled?: boolean;
  readonly onClick?: () => void;
}

export function IconButton({ name, label, title, disabled, onClick }: IconButtonProps) {
  return (
    <button type="button" className="ib" aria-label={label} title={title ?? label} disabled={disabled} onClick={onClick}>
      <Icon name={name} />
    </button>
  );
}

export interface ChipProps {
  readonly children: ReactNode;
  readonly on?: boolean;
  readonly count?: number | string;
  /** 前置图标：稿子 `chip` 允许 `图标 + 文案 + 计数`（日志页的成功/被拒绝）。 */
  readonly icon?: IconName;
  /** 悬停说明；不传时不输出 title（与稿子按钮一致）。 */
  readonly title?: string;
  readonly onClick?: () => void;
}

export function Chip({ children, on, count, icon, title, onClick }: ChipProps) {
  return (
    <button type="button" className={on ? 'chip on' : 'chip'} title={title} onClick={onClick}>
      {icon && <Icon name={icon} className="ic" />}
      {children}
      {count !== undefined && <b>{count}</b>}
    </button>
  );
}

export interface ChipGroupProps {
  readonly children: ReactNode;
}

export function ChipGroup({ children }: ChipGroupProps) {
  return <div className="chips">{children}</div>;
}

export type StatusKind = 'now' | 'transit' | 'ok' | 'warn' | 'bad' | 'low' | 'idle' | 'cancel';

export interface StatusProps {
  readonly children: ReactNode;
  readonly kind?: StatusKind;
}

/** 状态徽标；稿子 .st 用 --c 变量上色，idle 不加类走默认 --ink-3。 */
export function Status({ children, kind = 'idle' }: StatusProps) {
  return <span className={kind === 'idle' ? 'st' : `st ${kind}`}>{children}</span>;
}

export interface TagProps {
  readonly children: ReactNode;
  readonly icon?: IconName;
  /**
   * 色调。`primary` 对应稿子的 `.tag.primary`（对接人这种「有值且要突出」的标签，
   * 主数据四页的对接人列就是它，带星标）。
   */
  readonly tone?: 'default' | 'primary';
}

export function Tag({ children, icon, tone = 'default' }: TagProps) {
  return (
    <span className={tone === 'primary' ? 'tag primary' : 'tag'}>
      {icon && <Icon name={icon} size={14} />}
      {children}
    </span>
  );
}

export interface SegOption {
  readonly value: string;
  readonly label: string;
}

export interface SegProps {
  readonly options: readonly SegOption[];
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** 悬停说明：稿子 `seg()` 的 `title="选择要查看的岗位"`。 */
  readonly title?: string;
}

/**
 * 分段选择器。稿子 `seg()` 产出的是裸 `div.seg > button`，没有 `role="group"` ——
 * 这里保持同构（按钮本身带 `aria-pressed`，选择态对读屏是可读的）。
 */
export function Seg({ options, value, onChange, title }: SegProps) {
  return (
    <div className="seg" title={title}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={option.value === value ? 'on' : undefined}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface SearchProps {
  readonly placeholder: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly kbd?: string;
  /** 无障碍名字；省略时用 placeholder（稿子的 `.field` 没有可见标签）。 */
  readonly label?: string;
}

/**
 * 稿子的 `searchField()`（`design/v3.0/index.html:1554`）：
 *
 * ```html
 * <label class="field"><svg class="ic">…</svg><input placeholder="…"></label>
 * ```
 *
 * 注意**不是** `.search`：`.search` 是顶栏那颗「搜索 / ⌘K」的假输入框
 * （`span` + `.kbd`，见稿子 L126），列表页筛选条用的是 `.field`（L218，36px、
 * 聚焦时描边变深）。用错类名不只是对不上第 7 关 —— 视觉上列表页的搜索框
 * 会比稿子少一圈 focus 高亮。
 */
export function Search({ placeholder, value, onChange, kbd, label }: SearchProps) {
  return (
    <label className="field">
      <Icon name="search" />
      <input
        value={value}
        placeholder={placeholder}
        aria-label={label ?? placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {kbd && <kbd className="kbd">{kbd}</kbd>}
    </label>
  );
}

export function Kbd({ children }: { readonly children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Avatar({ label }: { readonly label: string }) {
  return <span className="ava">{label}</span>;
}

export function Mono({ children }: { readonly children: ReactNode }) {
  return <span className="mono">{children}</span>;
}

export function Num({ children }: { readonly children: ReactNode }) {
  return <span className="num">{children}</span>;
}

import type { ReactNode } from 'react';
import { Icon, type IconName } from './icons/Icon';

/**
 * 列表页页头（稿子 `.ph`，`design/v3.0/index.html:1556` 的 `head()`）：
 *
 * ```html
 * <div class="ph"><div><h1>采购单 A</h1><p>…说明…</p></div><div class="acts">…按钮…</div></div>
 * ```
 *
 * 为什么收成组件：`.ph` / `.acts` / `.btn` / `.btn.pri` 都是设计稿的**原语类名**，
 * 页面直接写会被第 3 道机器关（`ui:component-only`）判「自己拼零件」。收进组件里，
 * 页面只传标题、说明和动作，既守住「页面不许手写原语」，也让六页单据的页头不可能再各写各的。
 *
 * 空心 `.acts` 也要画：稿子 `head(h, p, acts = '')` 在没有按钮时**照样输出** `<div class="acts">`，
 * `ui:dom` 比块序列时少这一层就整体错位。
 */

export interface PageActionProps {
  readonly label: string;
  readonly icon?: IconName;
  /** `btn pri`（主按钮）还是 `btn`（次按钮）。 */
  readonly primary?: boolean;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  /** 悬停说明（为什么点不动 / 这个按钮要什么权限）。 */
  readonly title?: string;
}

/** 页头右上的一颗按钮。 */
export function PageAction({ label, icon, primary, onClick, disabled, title }: PageActionProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={primary ? 'btn pri' : 'btn'}
    >
      {icon ? <Icon name={icon} /> : null}
      {label}
    </button>
  );
}

export interface PageHeaderProps {
  /** 大标题（稿子写「采购单 A」这种带字母编号的写法）。 */
  readonly title: string;
  /** 一行说明，可选；不传则不渲染副标题。 */
  readonly subtitle?: string;
  /** 右上动作，一般传若干 `<PageAction />`。 */
  readonly actions?: ReactNode;
}

/** 列表页页头：标题 + 说明 + 右上动作。 */
export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  return (
    <div className="ph">
      <div>
        <h1>{title}</h1>
        {subtitle ? <p>{subtitle}</p> : null}
      </div>
      <div className="acts">{actions}</div>
    </div>
  );
}

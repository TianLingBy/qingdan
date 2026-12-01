import type { ReactNode } from 'react';
import { ApiError } from '../api/client';
import { Icon, type IconName } from './icons/Icon';

/**
 * 列表页统一的空态 / 加载态 / 错误态（#300 验收第 4 条；v3.0 起按稿子 `stateRows()` 逐节点搬）。
 *
 * 稿子的三行状态是**同一份 DOM 常驻、靠 `data-state` 显隐**（`design/v3.0/index.html:1209`），
 * 所以这三个组件只负责 `<td>` 里面那块，`<tr class="st-tr st-*">` 由页面套：
 *
 * - `ListLoading` → `div.st-wrap.st-skel` + 5 条 `.sk` 骨架（宽度按稿子的 92/78/86/64/80%）；
 * - `ListEmpty`   → `div.st-center.st-wrap`：图标 + 标题 + 说明 + 一个主行动；
 * - `ListError`   → `div.st-center.st-wrap.st-error`：稿子固定文案 + 「重试」。
 *
 * 为什么不再自己写 Tailwind 骨架：`text-slate-400` / `bg-slate-100` 这类死色在暗色主题下
 * 是「亮底浅字」，正是 INC-2026-11-29-01 的根因（第 4 道机器关拦的就是它）。
 *
 * 错误细节（错误码 / 请求号）不上屏占版面 —— 稿子里这块是固定文案；细节挂到容器的
 * `title` 上，鼠标停一下就能看到，排查时不丢信息。
 */

export interface ListLoadingProps {
  /** 无障碍名字（不上屏，稿子这块只有骨架），默认「列表加载中」。 */
  readonly label?: string;
  /** 骨架条数，默认按稿子的 5 条。 */
  readonly rows?: number;
}

const SKELETON_WIDTHS = [92, 78, 86, 64, 80] as const;

/** 列表加载态：`div.st-wrap.st-skel` + `.sk` 骨架。 */
export function ListLoading({ label = '列表加载中', rows = SKELETON_WIDTHS.length }: ListLoadingProps) {
  return (
    <div className="st-wrap st-skel" aria-busy="true" aria-label={label} role="status">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="sk"
          style={{ height: 12, margin: '11px 0', width: `${SKELETON_WIDTHS[index % SKELETON_WIDTHS.length]}%` }}
        />
      ))}
    </div>
  );
}

export interface ListEmptyProps {
  /** 主提示。稿子 `EMPTY[pg]` 的首句，如「还没有采购单」。 */
  readonly title: string;
  /** 下一步说明。稿子 `EMPTY[pg]` 的第二句。 */
  readonly hint?: ReactNode;
  /** 主行动（一般是「新建 xxx」），没有就不画那一行。 */
  readonly action?: ReactNode;
  /**
   * 图标，默认 `inbox`。
   *
   * 稿子 `stateRows()` 的 `opts.ico` 就是干这个的：筛完为空时用 `filter`
   * （「不是你这里没数据，是筛没了」），未筛过的空态才用 `inbox`。
   */
  readonly icon?: IconName;
  /**
   * 主行动的简写：给它文字和回调，组件自己画稿子的 `btn pri` + `plus`。
   *
   * 为什么要这一层：`ui:component-only` 不许**页面**写 `btn` / `pri` 这类原语类名，
   * 组件里写才合规。空态那颗「新建 xxx」是每页都有的同一个东西，收进组件正好少两处原语。
   */
  readonly actionLabel?: string;
  /** 简写按钮的图标；传 `null` 表示不带图标（稿子的「清除筛选」就没有图标）。 */
  readonly actionIcon?: IconName | null;
  /**
   * 简写按钮是否强调（`btn pri`），默认强调。
   *
   * 稿子里「新建 xxx」是 `btn pri`，而筛空后的「清除筛选」是普通 `btn` ——
   * 一个是促成新建、一个是撤回筛选，视觉权重本来就该不一样。
   */
  readonly actionPrimary?: boolean;
  readonly onAction?: () => void;
}

/** 列表空态：图标 + 标题 + 说明 + 主行动。 */
export function ListEmpty({
  title,
  hint,
  action,
  icon = 'inbox',
  actionLabel,
  actionIcon = 'plus',
  actionPrimary = true,
  onAction,
}: ListEmptyProps) {
  const actions =
    action ??
    (actionLabel && onAction ? (
      <button
        type="button"
        className={actionPrimary ? 'btn pri' : 'btn'}
        onClick={onAction}
      >
        {actionIcon ? <Icon name={actionIcon} /> : null}
        {actionLabel}
      </button>
    ) : null);
  return (
    <div className="st-center st-wrap">
      <div className="st-ico">
        <Icon name={icon} />
      </div>
      <div className="st-title">{title}</div>
      {hint ? <p className="st-desc">{hint}</p> : null}
      {actions ? <div className="st-actions">{actions}</div> : null}
    </div>
  );
}

export interface ListErrorProps {
  /** 前缀，如「库存流水加载失败」；与后端文案拼接后挂在 `title` 上，供排查。 */
  readonly title: string;
  readonly error?: unknown;
  /** 页面已有更细的错误翻译时传它；此时错误码单独展示。 */
  readonly message?: ReactNode;
  /** 补充说明，例如缺哪个权限点、下一步怎么办。 */
  readonly hint?: ReactNode;
  readonly onRetry?: () => void;
}

/** 把任意错误翻成「标题 + 后端文案 + 错误码」；非 ApiError 也不吞成空白。 */
export function describeListError(title: string, error: unknown): string {
  if (error instanceof ApiError) {
    const detail = error.message.length > 0 ? error.message : '请求失败';
    return `${title}：${detail}（${error.code}）`;
  }
  if (error instanceof Error && error.message.length > 0) {
    return `${title}：${error.message}`;
  }
  return `${title}：未知错误`;
}

/** 列表错误态：固定文案上屏，具体错误压进 `title`，重试可点。 */
export function ListError({ title, error, message, hint, onRetry }: ListErrorProps) {
  const detail =
    typeof message === 'string'
      ? message
      : describeListError(title, error) + (error instanceof ApiError && error.requestId ? ` · 请求号 ${error.requestId}` : '');
  return (
    <div className="st-center st-wrap st-error" title={hint ? `${detail}｜${String(hint)}` : detail}>
      <div className="st-ico">
        <Icon name="warn" />
      </div>
      <div className="st-title">数据加载失败</div>
      <p className="st-desc">网络波动或服务暂不可用，已保留你的筛选条件。</p>
      {onRetry ? (
        <div className="st-actions">
          <button type="button" className="btn pri" onClick={onRetry}>
            <Icon name="refresh" />
            重试
          </button>
        </div>
      ) : null}
    </div>
  );
}

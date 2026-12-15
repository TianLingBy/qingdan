import type { ReactNode } from 'react';
import { Icon, type IconName } from '../../components/icons/Icon';

/**
 * ui/state（#510 PR-2）：稿子的四态零件（.state/.st-ico/.st-title/.st-desc/.st-actions/.sk）。
 * 硬规矩：四态分支常驻 DOM，切状态只改 data-state，不在 JS 里条件渲染。
 */

export type DataState = 'filled' | 'empty' | 'loading' | 'error';

export interface StateBlockProps {
  readonly state: DataState;
  readonly filled: ReactNode;
  readonly empty?: ReactNode;
  readonly loading?: ReactNode;
  readonly error?: ReactNode;
}

export function StateBlock({ state, filled, empty, loading, error }: StateBlockProps) {
  return (
    <div data-state={state}>
      {/* 分块顺序照稿子 `dynHTML()` + `blockStates()`（`design/v3.0/index.html:1490-1493、1220-1224`）：
          filled → empty → loading → error。四块互斥，顺序不影响观感，只影响 DOM 对位。 */}
      <div className="st-block st-filled">{filled}</div>
      <div className="st-block st-empty">{empty ?? <EmptyState />}</div>
      <div className="st-block st-loading">{loading ?? <LoadingState />}</div>
      <div className="st-block st-error">{error ?? <ErrorState />}</div>
    </div>
  );
}

export interface StateShellProps {
  readonly icon?: IconName;
  readonly title: string;
  readonly desc?: string;
  readonly actions?: ReactNode;
}

export function EmptyState({ icon = 'inbox', title, desc, actions }: Partial<StateShellProps> & { readonly title?: string }) {
  return (
    <div className="state">
      <div>
        <div className="st-ico"><Icon name={icon} size={40} /></div>
        <div className="st-title">{title ?? '这里还没有数据'}</div>
        {desc && <p className="st-desc">{desc}</p>}
        {actions && <div className="st-actions">{actions}</div>}
      </div>
    </div>
  );
}

export function ErrorState({ title, desc, onRetry }: { readonly title?: string; readonly desc?: string; readonly onRetry?: () => void }) {
  return (
    <div className="state">
      <div>
        <div className="st-ico"><Icon name="warn" size={40} /></div>
        <div className="st-title">{title ?? '数据加载失败'}</div>
        <p className="st-desc">{desc ?? '请稍后重试，或检查网络连接。'}</p>
        {onRetry && <div className="st-actions"><button type="button" className="btn" onClick={onRetry}>重试</button></div>}
      </div>
    </div>
  );
}

/**
 * 骨架：稿子 `blockStates()` 的 `.st-wrap.st-skel` + 若干 `.sk`。
 *
 * 为什么宽度走 `--w` 而不是 `width`：`.sk` 是稿子类，宽度是每处调用方的参数，
 * 写进 className 会变成内联宽度；用 CSS 变量让 `.sk` 的规则统一收口到样式表。
 */
export function LoadingState({ rows = 4 }: { readonly rows?: number }) {
  const widths = ['70%', '92%', '84%', '55%'];
  return (
    <div className="st-wrap st-skel" role="status" aria-busy="true" aria-label="正在加载">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="sk"
          style={{ height: 12, margin: '13px 0', ['--w' as string]: widths[index % widths.length] }}
        />
      ))}
    </div>
  );
}

export interface StateCenterProps {
  readonly icon?: IconName;
  readonly title: string;
  readonly desc?: ReactNode;
  readonly actions?: ReactNode;
  /** `error` 追加稿子的 `.st-error`（错误态用暖色图标底色）。 */
  readonly tone?: 'default' | 'error';
}

/**
 * 稿子的「面板级」空态 / 错误态：`div.st-center.st-wrap`（错误态再加 `.st-error`）。
 *
 * 为什么不复用 `EmptyState` / `ErrorState`：那两个用 `.state`（整页居中的大留白），
 * 而稿子的设置页 / 列表页在 `.st-block` 里用的是 `.st-center.st-wrap`（34px 上下留白）。
 * 两者视觉不同，`ui:dom` 也按不同类名对节点，混用会对不上。
 */
export function StateCenter({ icon = 'inbox', title, desc, actions, tone = 'default' }: StateCenterProps) {
  return (
    <div className={tone === 'error' ? 'st-center st-wrap st-error' : 'st-center st-wrap'}>
      <div className="st-ico">
        <Icon name={icon} size={40} />
      </div>
      <div className="st-title">{title}</div>
      {desc !== undefined && <p className="st-desc">{desc}</p>}
      {actions !== undefined && <div className="st-actions">{actions}</div>}
    </div>
  );
}

export function StateTitle({ children }: { readonly children: ReactNode }) {
  return <div className="st-title">{children}</div>;
}

export function StateDesc({ children }: { readonly children: ReactNode }) {
  return <p className="st-desc">{children}</p>;
}

export function StateIco({ name }: { readonly name: IconName }) {
  return <div className="st-ico"><Icon name={name} size={40} /></div>;
}

export function StateActions({ children }: { readonly children: ReactNode }) {
  return <div className="st-actions">{children}</div>;
}

export interface SkeletonProps {
  /** 宽度：百分比或长度。走 `--w`，不直接写 `width`，与稿子的 `.sk` 规则同源。 */
  readonly width?: string | number;
  readonly height?: string | number;
  readonly radius?: string | number;
  readonly margin?: string;
}

/**
 * 单条骨架。`LoadingState` 用不到 34px 的方块，流程图节点会用到，
 * 所以尺寸与间距做成 props，统一收口在这里（页面不许自己拼 `.sk`）。
 */
export function Skeleton({ width, height, radius, margin }: SkeletonProps) {
  const style: Record<string, string | number> = {};
  if (width !== undefined) style['--w'] = typeof width === 'number' ? `${width}px` : width;
  if (height !== undefined) style.height = typeof height === 'number' ? `${height}px` : height;
  if (radius !== undefined) style.borderRadius = typeof radius === 'number' ? `${radius}px` : radius;
  if (margin !== undefined) style.margin = margin;
  return <div className="sk" style={Object.keys(style).length > 0 ? style : undefined} />;
}

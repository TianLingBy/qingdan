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
      <div className="st-block st-filled">{filled}</div>
      <div className="st-block st-loading">{loading ?? <LoadingState />}</div>
      <div className="st-block st-empty">{empty ?? <EmptyState />}</div>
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

export function LoadingState({ rows = 4 }: { readonly rows?: number }) {
  const widths = ['70%', '92%', '84%', '55%'];
  return (
    <div className="st-loading-skeleton">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="sk" style={{ ['--w' as string]: widths[index % widths.length] }} />
      ))}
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

export function Skeleton({ width }: { readonly width?: string }) {
  return <div className="sk" style={width ? { ['--w' as string]: width } : undefined} />;
}

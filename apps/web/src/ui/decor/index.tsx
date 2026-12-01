import { useState, type ReactNode } from 'react';

/**
 * ui/decor（#510 PR-3）：装饰与轻交互（Toast）。
 * 流星雨/星空按钮仍由 SkyBackground（#454/#466）负责，这里只做通用 Toast。
 */

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly kind?: 'ok' | 'bad';
}

export function Toast({ message, kind = 'ok', onClose }: { readonly message: string; readonly kind?: 'ok' | 'bad'; readonly onClose?: () => void }) {
  return (
    <div className={`toast ${kind}`} role="status">
      <span>{message}</span>
      {onClose && (
        <button type="button" className="ib" aria-label="关闭提示" onClick={onClose}>
          ✕
        </button>
      )}
    </div>
  );
}

export function Toasts({ items, onDismiss }: { readonly items: readonly ToastItem[]; readonly onDismiss?: (id: string) => void }) {
  return (
    <div className="toasts">
      {items.map((item) => (
        <Toast key={item.id} message={item.message} kind={item.kind} onClose={onDismiss ? () => onDismiss(item.id) : undefined} />
      ))}
    </div>
  );
}

/** 简易 toast 队列（页面可直接用，不引第三方库）。 */
export function useToasts() {
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const push = (message: string, kind: 'ok' | 'bad' = 'ok') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setItems((current) => [...current, { id, message, kind }]);
    if (typeof setTimeout === 'function') {
      setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), 3200);
    }
  };
  const dismiss = (id: string) => setItems((current) => current.filter((item) => item.id !== id));
  return { items, push, dismiss };
}

export function SkyHint({ children }: { readonly children: ReactNode }) {
  return <div className="sky-hint">{children}</div>;
}

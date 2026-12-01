import type { CSSProperties, ReactNode } from 'react';

/**
 * v3.0 表格的统一结构皮：滚动容器、动画数据行、页脚。
 * 页面只传数据与行为，避免每个列表页重复手拼设计稿原语。
 */
export function TableScroll({ children }: { readonly children: ReactNode }) {
  return <div className="tw">{children}</div>;
}

export function TableRow({
  index,
  children,
}: {
  readonly index: number;
  readonly children: ReactNode;
}) {
  return (
    <tr
      className="r-row"
      style={{ '--i': index } as CSSProperties}
    >
      {children}
    </tr>
  );
}

export function TableFooter({ children }: { readonly children: ReactNode }) {
  return <div className="tf">{children}</div>;
}

import type { ReactNode } from 'react';
import { Card, CardHeader, Table, TableFooter, type Column } from '../layout';
import { Button } from '../primitive';
import { Status, type StatusKind } from '../primitive';

/**
 * ui/page/DetailPage（#511）：单据详情骨架。
 *
 * 结构（稿子各页 data-open 后的详情面板）：
 *   头卡（单号 + 状态 + 金额）→ 分区（sec）→ 明细表 → 行内动作（rowacts）→ 关闭/返回
 * 骨架不含任何具体单据字段，全部由 props / children 传入。
 */

export interface DetailMeta {
  readonly label: string;
  readonly value: ReactNode;
}

export interface DetailPageProps {
  readonly title: string;
  readonly status?: { readonly label: string; readonly kind?: StatusKind };
  readonly meta?: readonly DetailMeta[];
  readonly sections?: readonly { readonly title: string; readonly content: ReactNode }[];
  readonly columns?: readonly Column<Record<string, unknown>>[];
  readonly rows?: readonly Record<string, unknown>[];
  readonly rowKey?: (row: Record<string, unknown>) => string;
  readonly footerLeft?: ReactNode;
  /** 行内动作区（稿子 .rowacts）。 */
  readonly actions?: ReactNode;
  readonly onClose?: () => void;
}

export function DetailPage({
  title,
  status,
  meta,
  sections,
  columns,
  rows,
  rowKey,
  footerLeft,
  actions,
  onClose,
}: DetailPageProps) {
  return (
    <div className="drawer" aria-label={title}>
      <div className="card-h">
        <div>
          <h3>{title}</h3>
          {status && <Status kind={status.kind ?? 'idle'}>{status.label}</Status>}
        </div>
        {onClose && (
          <button type="button" className="ib" aria-label="关闭详情" onClick={onClose}>
            ✕
          </button>
        )}
      </div>

      <div className="drawer-b">
        {meta && meta.length > 0 && (
          <dl className="kv">
            {meta.map((item) => (
              <div key={item.label}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        )}

        {sections?.map((section) => (
          <section className="sec" key={section.title}>
            <h4>{section.title}</h4>
            {section.content}
          </section>
        ))}

        {columns && rows && rowKey && (
          <Card>
            <CardHeader title="明细" />
            <Table columns={columns} rows={rows} rowKey={rowKey} />
            {footerLeft && <TableFooter left={footerLeft} />}
          </Card>
        )}
      </div>

      {actions && <div className="rowacts">{actions}</div>}
    </div>
  );
}

/** 详情页底部按钮组（稿子 drawer 底部）。 */
export function DetailActions({ children }: { readonly children: ReactNode }) {
  return <div className="drawer-f">{children}</div>;
}

/** 详情页返回按钮。 */
export function BackButton({ onClick, label = '返回' }: { readonly onClick?: () => void; readonly label?: string }) {
  return <Button onClick={onClick}>{label}</Button>;
}

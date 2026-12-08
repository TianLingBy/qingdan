import type { InventoryBatch } from '@qingdan/contracts';
import type { CSSProperties, ReactNode } from 'react';
import { formatMoney, formatQty, MASKED_AMOUNT } from '../../lib/decimal';
import { Icon } from '../icons/Icon';

const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

export const COMPOSITION_SEGMENTS = [
  { key: 'referencedQty', label: '已引用', color: 'var(--ink-3)' },
  { key: 'inTransitQty', label: '在途', color: 'var(--transit)' },
  { key: 'pendingExecutionQty', label: '占用', color: 'var(--warn)' },
  { key: 'availableQty', label: '可用', color: 'var(--ok)' },
] as const;

export function amountText(
  value: string | null | undefined,
  canViewPrice: boolean,
): string {
  if (!canViewPrice) return MASKED_AMOUNT;
  return value == null ? MASKED_AMOUNT : formatMoney(value);
}

/** 库龄按批次 createdAt 到当前日期计算；契约没有单独的 ageDays 字段。 */
export function batchAgeDays(createdAt: string, now = new Date()): number {
  const created = new Date(createdAt);
  if (Number.isNaN(created.getTime())) return 0;
  return Math.max(
    0,
    Math.floor((now.getTime() - created.getTime()) / 86_400_000),
  );
}

export function Composition({ batch }: { readonly batch: InventoryBatch }) {
  const total = Number(batch.inboundQty);

  return (
    <div className="avail">
      <div
        className="trk"
        title={`已引用 ${formatQty(batch.referencedQty)} · 在途 ${formatQty(batch.inTransitQty)} · 占用 ${formatQty(batch.pendingExecutionQty)} · 可用 ${formatQty(batch.availableQty)}`}
      >
        {COMPOSITION_SEGMENTS.map((segment) => {
          const value = Number(batch[segment.key]);
          const width =
            total > 0 && Number.isFinite(value) ? (value / total) * 100 : 0;
          return (
            <i
              key={segment.key}
              style={{
                width: `${width}%`,
                background: segment.color,
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

export function InventoryPager({
  page,
  total,
  pageSize,
  onPage,
  onPageSize,
}: {
  readonly page: number;
  readonly total: number;
  readonly pageSize: number;
  readonly onPage: (page: number) => void;
  readonly onPageSize: (pageSize: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));

  const pageButton = (value: number) => (
    <button
      key={value}
      type="button"
      className={value === page ? 'on' : undefined}
      aria-current={value === page ? 'page' : undefined}
      onClick={() => onPage(value)}
    >
      {value}
    </button>
  );

  const numbers: ReactNode[] = [];
  if (pages <= 7) {
    for (let value = 1; value <= pages; value += 1) {
      numbers.push(pageButton(value));
    }
  } else {
    numbers.push(pageButton(1));
    if (page > 3) {
      numbers.push(
        <span key="dots-before" className="dots">
          …
        </span>,
      );
    }
    for (
      let value = Math.max(2, page - 1);
      value <= Math.min(pages - 1, page + 1);
      value += 1
    ) {
      numbers.push(pageButton(value));
    }
    if (page < pages - 2) {
      numbers.push(
        <span key="dots-after" className="dots">
          …
        </span>,
      );
    }
    numbers.push(pageButton(pages));
  }

  return (
    <div className="pager" aria-label="库存批次分页">
      <button
        type="button"
        aria-label="第一页"
        disabled={page === 1}
        onClick={() => onPage(1)}
      >
        <Icon name="pg-first" className="ic" />
      </button>
      <button
        type="button"
        aria-label="上一页"
        disabled={page === 1}
        onClick={() => onPage(Math.max(1, page - 1))}
      >
        <Icon name="pg-prev" className="ic" />
      </button>
      {numbers}
      <button
        type="button"
        aria-label="下一页"
        disabled={page === pages}
        onClick={() => onPage(Math.min(pages, page + 1))}
      >
        <Icon name="pg-next" className="ic" />
      </button>
      <button
        type="button"
        aria-label="最后一页"
        disabled={page === pages}
        onClick={() => onPage(pages)}
      >
        <Icon name="pg-last" className="ic" />
      </button>
      <select
        className="per"
        aria-label="每页条数"
        value={pageSize}
        onChange={(event) => onPageSize(Number(event.target.value))}
      >
        {PAGE_SIZE_OPTIONS.map((value) => (
          <option key={value} value={value}>
            {value} 条/页
          </option>
        ))}
      </select>
    </div>
  );
}

export function InventoryStateRows({
  onClearFilters,
  onRetry,
}: {
  readonly onClearFilters: () => void;
  readonly onRetry: () => void;
}) {
  return (
    <>
      <tr className="st-tr st-empty">
        <td colSpan={12}>
          <div className="st-center st-wrap">
            <div className="st-ico">
              <Icon name="filter" className="ic" />
            </div>
            <div className="st-title">没有符合条件的记录</div>
            <p className="st-desc">换个关键词试试，或清除筛选条件。</p>
            <div className="st-actions">
              <button type="button" className="btn" onClick={onClearFilters}>
                清除筛选
              </button>
            </div>
          </div>
        </td>
      </tr>
      <tr className="st-tr st-loading">
        <td colSpan={12}>
          <div className="st-wrap st-skel">
            {[92, 78, 86, 64, 80].map((width) => (
              <div
                key={width}
                className="sk"
                style={{
                  height: '12px',
                  margin: '11px 0',
                  width: `${width}%`,
                }}
              />
            ))}
          </div>
        </td>
      </tr>
      <tr className="st-tr st-error">
        <td colSpan={12}>
          <div className="st-center st-wrap st-error">
            <div className="st-ico">
              <Icon name="warn" className="ic" />
            </div>
            <div className="st-title">数据加载失败</div>
            <p className="st-desc">
              网络波动或服务暂不可用，已保留你的筛选条件。
            </p>
            <div className="st-actions">
              <button type="button" className="btn pri btn-p" onClick={onRetry}>
                <Icon name="refresh" className="ic" />
                重试
              </button>
            </div>
          </div>
        </td>
      </tr>
    </>
  );
}

export function RightHead({ children }: { readonly children: ReactNode }) {
  return <th className="r">{children}</th>;
}

export function NumericCell({
  tone,
  children,
}: {
  readonly tone?: 'pos';
  readonly children: ReactNode;
}) {
  return <td className={`r num${tone ? ` ${tone}` : ''}`}>{children}</td>;
}

export function InventoryClickableRow({
  index,
  href,
  id,
  onOpen,
  children,
}: {
  readonly index: number;
  readonly href: string;
  readonly id: string;
  readonly onOpen: () => void;
  readonly children: ReactNode;
}) {
  return (
    <tr
      className="r-row click"
      style={{ '--i': index } as CSSProperties}
      data-act="batch"
      data-id={id}
      data-href={href}
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      {children}
    </tr>
  );
}

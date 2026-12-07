import type { ReactNode } from 'react';
import { ApiError } from '../../api/client';

export function errorText(error: unknown, fallback = '操作失败'): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return `${fallback}：没有足够权限（${error.code}）`;
    if (error.status === 409) return `${fallback}：数据已被更新，请刷新后重试`;
    return `${fallback}：${error.message}（${error.code}）`;
  }
  return error instanceof Error ? `${fallback}：${error.message}` : fallback;
}

export function formatDateTime(value: string): string {
  // 与销售 / 采购 / 结算页统一：按东八区展示，不再直接切 ISO 串（那段是 UTC，
  // 会让同一笔业务在库存页比别人早 8 小时，对不上账）。
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms)).replaceAll('/', '-');
}

export function shortId(value: string): string {
  return value.length > 13 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

/**
 * 列表视觉按设计稿显示短批号 `P-####`；完整系统批号继续放在 `title`
 * 和查询参数里，检索与追溯不受影响。
 *
 * 系统批号格式见 `apps/api/src/platform/numbering/service.ts`：
 * `PB-公司码(4)-日期(8)-流水(4)`。UI 取最后四位流水，与稿子的 `P-2201` 同形。
 */
export function displayBatchNo(value: string): string {
  const trimmed = value.trim();
  const matched = /(?:^|[-_])(\d{4})$/.exec(trimmed);
  return matched ? `P-${matched[1]}` : trimmed;
}

export function PageShell({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="mx-auto max-w-7xl space-y-5">
      <header>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
            真实接口
          </span>
        </div>
        <p className="mt-1 text-sm text-slate-500">{description}</p>
      </header>
      {children}
    </section>
  );
}

export function Pagination({
  pageIndex,
  nextCursor,
  onPrevious,
  onNext,
}: {
  pageIndex: number;
  nextCursor: string | null;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      <button
        type="button"
        disabled={pageIndex === 0}
        onClick={onPrevious}
        className="rounded border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50 disabled:opacity-40"
      >
        上一页
      </button>
      <span className="text-sm text-slate-500">第 {pageIndex + 1} 页</span>
      <button
        type="button"
        disabled={!nextCursor}
        onClick={() => {
          if (nextCursor) onNext(nextCursor);
        }}
        className="rounded border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50 disabled:opacity-40"
      >
        下一页
      </button>
    </div>
  );
}

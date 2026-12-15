import { BROWSER_BASELINE_LABEL } from '../browser-baseline';
import { Card, Mono, Tag } from '../ui';
import type { RouteEntry } from '../router/routes';

export interface PlaceholderPageProps {
  readonly entry: RouteEntry;
}

/** 22 页统一占位页：标题 + 待实现 + 所属功能域。不写业务逻辑。 */
export function PlaceholderPage({ entry }: PlaceholderPageProps) {
  return (
    <section className="mx-auto max-w-3xl">
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{entry.page}</h1>
        <Tag>待实现</Tag>
      </div>

      <dl className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Card className="p-4">
          <dt className="text-xs muted">所属功能域</dt>
          <dd className="mt-1 text-sm font-medium">{entry.domain}</dd>
        </Card>
        <Card className="p-4">
          <dt className="text-xs muted">路由</dt>
          <dd className="mt-1 font-mono text-sm">{entry.path}</dd>
        </Card>
      </dl>

      <p className="mt-6 text-sm muted">
        页面骨架已就位，业务逻辑、字段校验与权限判定待对应模块实现（权限与数据隔离一律服务端判定，
        前端隐藏不算数）。业务能力直接对接 <Mono>/api/v1</Mono>。
      </p>
      <p className="mt-2 text-xs muted">{BROWSER_BASELINE_LABEL}</p>
    </section>
  );
}

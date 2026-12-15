import type { AuditLog } from '@qingdan/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { platformAdminApi } from '../../api/platform-admin';
import { BatchPager } from '../../components/ListPager';
import { ListEmpty } from '../../components/ListStates';
import { Icon, type IconName } from '../../components/icons/Icon';
import { allows } from '../../lib/access';
import { useEmployeeLabel } from '../../lib/employee-directory';
import { resolveListState } from '../../lib/list-state';
import {
  Button,
  ListPage,
  Status,
  Tag,
  type Column,
  type ListChipSpec,
  type StatusKind,
} from '../../ui';
import { authApi, authKeys } from '../auth/auth-api';

/**
 * 操作日志页（22 页 IA 第 21 页，`/audit-logs`；#144 建页、#434 首轮 v3.0、#431 按 `ui/ListPage` 重做）。
 *
 * - `GET /api/v1/audit-logs`：只追加、不可改删；游标分页（`PageQuerySchema`，没有 `total`）；
 *   敏感读（D54②：读日志这件事本身也会被记下来）。
 * - 契约查询参数只有分页，**搜索 / 结果 / 来源筛选都在客户端做**，所以筛选只作用于「当前这一批」。
 * - 口径：`docs/ui/page-recipes.md` 第 15 条 —— 页面 = 填 `ListPage` 的 props，
 *   表头 / 状态片 / 空态文案逐字照稿子 `PG['audit-logs']`（`design/v3.0/index.html` L1796）。
 */

const PAGE_SUBTITLE = '谁 / 从哪 / 对谁 / 做了什么 / 成没成。只追加，金额脱敏（D51）。本页会实时记录你在工作台里的操作。';

const ACTOR_LABELS: Readonly<Record<string, string>> = {
  platform: '平台',
  employee: '员工',
  ai: 'AI',
  system: '系统',
};

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  web: 'Web',
  cli: 'CLI',
  api: 'API',
  mcp: 'MCP',
  job: 'Job',
};

/** 稿子 `PG['audit-logs'].table` 只给 API 与默认两种图标（演示数据只有 Web / API）。 */
const SOURCE_ICONS: Readonly<Record<string, IconName>> = {
  web: 'workbench',
  api: 'api-integration',
};

/** 结果 → 徽标色档。写成常量而不是三元：`st` 的档位是设计稿的语义值，别在 JSX 里散落。 */
const RESULT_KIND: Readonly<Record<AuditLog['result'], StatusKind>> = { success: 'ok', fail: 'bad' };
const RESULT_LABELS: Readonly<Record<AuditLog['result'], string>> = { success: '成功', fail: '被拒绝' };

/** 状态片（稿子 `PG['audit-logs'].tools`）：全部 / 成功 / 被拒绝，顺序与图标逐字。 */
const CHIP_SPECS: readonly Omit<ListChipSpec, 'count'>[] = [
  { key: 'all', label: '全部' },
  { key: 'success', label: '成功', icon: 'check' },
  { key: 'fail', label: '被拒绝', icon: 'x' },
];

type ResultFilter = 'all' | 'success' | 'fail';

/** 来源筛选项：稿子只列了 Web / API（演示数据里只有这两个），契约有 5 个来源，这里全给。 */
const SOURCE_OPTIONS = [
  { value: 'all', label: '全部来源' },
  { value: 'web', label: 'Web' },
  { value: 'cli', label: 'CLI' },
  { value: 'api', label: 'API' },
  { value: 'mcp', label: 'MCP' },
  { value: 'job', label: 'Job' },
] as const;

export interface AuditLogFilter {
  readonly keyword: string;
  readonly result: 'all' | 'success' | 'fail';
  readonly source: string;
}

/** 客户端筛选（纯函数，便于单测）：关键字匹配操作人/动作/对象，另按结果与来源过滤。 */
export function filterAuditLogs(logs: readonly AuditLog[], filter: AuditLogFilter): AuditLog[] {
  const keyword = filter.keyword.trim().toLowerCase();
  return logs.filter((log) => {
    if (keyword !== '') {
      const haystack =
        `${log.actorType} ${log.actorId} ${log.action} ${log.objectType} ${log.objectId ?? ''}`.toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    if (filter.result === 'success' && log.result !== 'success') return false;
    if (filter.result === 'fail' && log.result === 'success') return false;
    if (filter.source !== 'all' && log.source !== filter.source) return false;
    return true;
  });
}

/** 长 uuid 只显示前 8 位，完整值放 title 悬浮。 */
function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

/**
 * 时间按**本地时区**显示（服务端给的是 UTC ISO）。
 *
 * 不直接用 `slice(0, 19)`：那会把 UTC 时间原样画出来，和用户手机上的时间差 8 小时，
 * 审计场景下等于给错时间。`padStart` 手写而不用 `toLocaleString`，是为了不依赖运行环境的 locale。
 */
export function formatAuditTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** 操作人显示名：员工查姓名簿，平台 / AI / 系统这类非员工主体用类型名。 */
function actorLabel(log: AuditLog, employeeLabel: (id: string | null | undefined) => string): string {
  if (log.actorType === 'employee') return employeeLabel(log.actorId);
  return ACTOR_LABELS[log.actorType] ?? log.actorType;
}

const COLUMNS = (employeeLabel: (id: string | null | undefined) => string): readonly Column<AuditLog>[] => [
  {
    key: 'time',
    title: '时间',
    mono: true,
    muted: true,
    // 稿子这一列是 `c: 'mono muted'`（`<td class="mono muted">`），`muted` 落在 td 上。
    render: (log) => formatAuditTime(log.time),
  },
  {
    key: 'actor',
    title: '操作人',
    // 稿子只画一个 `<b>姓名</b>`（`PG['audit-logs'].table`）；完整 id 放 title 里备查。
    render: (log) => <b title={log.actorId}>{actorLabel(log, employeeLabel)}</b>,
  },
  {
    key: 'source',
    title: '来源',
    render: (log) => <Tag icon={SOURCE_ICONS[log.source]}>{SOURCE_LABELS[log.source] ?? log.source}</Tag>,
  },
  { key: 'action', title: '动作', mono: true, render: (log) => log.action },
  {
    key: 'object',
    title: '对象',
    mono: true,
    render: (log) => `${log.objectType}${log.objectId ? ` · ${shortId(log.objectId)}` : ''}`,
  },
  {
    key: 'result',
    title: '结果',
    render: (log) => <Status kind={RESULT_KIND[log.result]}>{RESULT_LABELS[log.result]}</Status>,
  },
];

export function AuditLogsPage() {
  const me = useQuery({ queryKey: authKeys.me, queryFn: () => authApi.me(), retry: false });
  const canView = allows(me.data?.scope, 'audit', 'read');

  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [result, setResult] = useState<ResultFilter>('all');
  const [source, setSource] = useState('all');

  const listQuery = useQuery({
    queryKey: ['admin', 'audit-logs', cursors[pageIndex] ?? null],
    queryFn: () => platformAdminApi.listAuditLogs(cursors[pageIndex] ?? null),
    enabled: canView,
  });

  useEffect(() => {
    setCursors([null]);
    setPageIndex(0);
  }, [keyword, result, source]);

  const logs = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.nextCursor ?? null;
  const filtered = useMemo(
    () => filterAuditLogs(logs, { keyword, result, source }),
    [logs, keyword, result, source],
  );

  const hasFilter = keyword.trim() !== '' || result !== 'all' || source !== 'all';
  /** 四态看「筛完之后还剩几行」：筛空了也要给「清除筛选」，不是「还没有操作日志」。 */
  const listState = resolveListState({
    isPending: listQuery.isPending,
    hasError: listQuery.isError,
    isEmpty: filtered.length === 0,
  });

  /**
   * 状态片条数：契约是游标分页、没有 `total`，所以数的是**当前这一批**
   * （和库存流水页同一口径）；chip 的 `title` 里写明范围，避免被当成全量。
   */
  const countOf = (key: string) =>
    key === 'all' ? logs.length : logs.filter((log) => log.result === key).length;
  const chips = CHIP_SPECS.map((chip) => ({
    ...chip,
    count: countOf(chip.key),
    title: `当前这一批 ${logs.length} 条中的「${chip.label}」计数（游标分页没有全量总数）`,
  }));

  const employeeLabel = useEmployeeLabel();
  const columns = useMemo(() => COLUMNS(employeeLabel), [employeeLabel]);

  const clearFilter = () => {
    setKeyword('');
    setResult('all');
    setSource('all');
  };

  const empty = hasFilter ? (
    <ListEmpty
      icon="filter"
      title="没有符合条件的记录"
      hint="换个关键词试试，或清除筛选条件。"
      action={<Button onClick={clearFilter}>清除筛选</Button>}
    />
  ) : (
    <ListEmpty
      title="还没有操作日志"
      hint="谁在什么时候从哪来、对谁做了什么、成没成，都会记在这里。"
    />
  );

  if (!canView) {
    return (
      <ListPage<AuditLog>
        title="操作日志"
        subtitle={PAGE_SUBTITLE}
        columns={[]}
        rows={[]}
        rowKey={(log) => log.id}
        state="empty"
        empty={
          <ListEmpty
            icon="shield"
            title="没有查看权限"
            hint="查看操作日志需要 audit.read 权限（敏感读），请联系老板开通。"
          />
        }
      />
    );
  }

  return (
    <ListPage<AuditLog>
      title="操作日志"
      subtitle={PAGE_SUBTITLE}
      search={{ placeholder: '搜索操作人、动作、对象…', value: keyword, onChange: setKeyword }}
      chips={chips}
      chipValue={result}
      onChipChange={(key) => setResult(key as ResultFilter)}
      seg={{ options: SOURCE_OPTIONS, value: source, onChange: setSource, title: '来源' }}
      /*
        工具栏右侧照稿子挂「只追加」提醒（`PG['audit-logs'].tools` 的 `span.note` + shield 图标）。
        `.note` 不在 `component-only` 的原语清单里，所以这一句仍留在页面。
      */
      extra={
        <span className="note">
          <Icon name="shield" />
          日志只追加，不可编辑或删除
        </span>
      }
      columns={columns}
      rows={filtered}
      rowKey={(log) => log.id}
      state={listState}
      empty={empty}
      onRetry={() => void listQuery.refetch()}
      footerLeft={`共 ${filtered.length} 条 · 只追加不修改`}
      footerRight={
        <BatchPager
          batch={pageIndex + 1}
          hasPrev={pageIndex > 0}
          hasNext={nextCursor !== null}
          onPrev={() => setPageIndex((index) => Math.max(0, index - 1))}
          onNext={() => {
            if (!nextCursor) return;
            setCursors((items) => [...items.slice(0, pageIndex + 1), nextCursor]);
            setPageIndex((index) => index + 1);
          }}
          label="操作日志分批翻页"
        />
      }
    />
  );
}

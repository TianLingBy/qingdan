import type { DeveloperAuditEvent, DeveloperAuditQuery } from '@qingdan/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError } from '../../api/client';
import { adminAccountKeys } from '../../api/admin-accounts';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import { developerOpsApi } from '../../api/developer-ops';
import { BatchPager } from '../../components/ListPager';
import { ListEmpty, ListError } from '../../components/ListStates';
import { formatShanghaiDateTime } from '../../lib/date';
import { canReadDeveloperAudit } from '../../lib/developer-access';
import {
  Button,
  Card,
  ErrorState,
  ListPage,
  LoadingState,
  Mono,
  PageHeader,
  Status,
  type Column,
} from '../../ui';
import { DeveloperLogoutScreen, DeveloperNav } from './DeveloperNav';
import { useDeveloperLogout } from './developer-session';
import {
  auditActionLabel,
  auditResultLabel,
  auditSummaryLabel,
  operatorKindLabel,
  targetTypeLabel,
} from './developer-ops-rules';

/**
 * #659 第五阶段 B：平台运维审计只读列表（/developer/audit-logs，私有懒加载页面）。
 *
 * 只读 `GET /developer/audit-logs`（developer_audit.read），只渲染投影返回的受控字段：
 * 时间、结果、操作人显示名、动作、目标类型与摘要码；不展示任何原始 changes/actor_id/
 * 会话标识/IP/UA/手机号。结果筛选与游标分页都交给服务端，不把上一批数据留到下一批。
 */

type ResultFilter = 'all' | 'success' | 'fail';
const PAGE_LIMIT = 20;

interface AuditRow {
  readonly key: string;
  readonly event: DeveloperAuditEvent;
}

function loginProblem(error: unknown): { title: string; desc: string; kind: 'login' | 'forbidden' | 'other' } | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 401) {
    return {
      title: '需要登录开发者后台',
      desc: '当前开发者会话无效或已过期，请重新登录开发者后台。',
      kind: 'login',
    };
  }
  if (error.status === 403) {
    return {
      title: '未获查看权限',
      desc: '当前开发者账号没有查看平台运维审计的权限。',
      kind: 'forbidden',
    };
  }
  return null;
}

export function DeveloperAuditPage() {
  const authApi = createDeveloperAuthApi();
  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout,
    retryLogout,
  } = useDeveloperLogout();

  const [resultFilter, setResultFilter] = useState<ResultFilter>('all');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const currentCursor = cursors[pageIndex] ?? null;

  const meQuery = useQuery({
    queryKey: adminAccountKeys.me,
    queryFn: () => authApi.me(),
    enabled: logoutStatus === 'idle',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const identity = meQuery.isSuccess ? meQuery.data : null;
  const canRead = identity !== null && canReadDeveloperAudit(identity.scopes);

  useEffect(() => {
    setResultFilter('all');
    setCursors([null]);
    setPageIndex(0);
  }, [identity?.id]);

  const auditQuery = useQuery({
    queryKey: [
      'developer-ops',
      'audit',
      identity?.id ?? 'none',
      resultFilter,
      currentCursor ?? 'first',
    ],
    queryFn: () => {
      const query: DeveloperAuditQuery = { limit: PAGE_LIMIT };
      if (currentCursor !== null) query.cursor = currentCursor;
      if (resultFilter !== 'all') query.result = resultFilter;
      return developerOpsApi.listAuditEvents(query);
    },
    enabled: canRead && logoutStatus === 'idle',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const page = auditQuery.isSuccess && !auditQuery.isError ? auditQuery.data : null;
  const events = page?.items ?? [];
  const nextCursor = page?.nextCursor ?? null;

  const rows: AuditRow[] = events.map((event, index) => ({
    key: `${event.occurredAt}-${index}`,
    event,
  }));

  const meProblem = meQuery.isError ? loginProblem(meQuery.error) : null;
  const auditProblem = auditQuery.isError ? loginProblem(auditQuery.error) : null;

  const toLogin = () => {
    if (typeof window !== 'undefined') window.location.assign('/developer/login');
  };

  const changeResult = (key: string) => {
    if (key !== 'all' && key !== 'success' && key !== 'fail') return;
    setResultFilter(key);
    setCursors([null]);
    setPageIndex(0);
  };

  const goNext = () => {
    if (nextCursor === null || auditQuery.isFetching) return;
    setCursors((current) => [...current.slice(0, pageIndex + 1), nextCursor]);
    setPageIndex(pageIndex + 1);
  };

  const goPrev = () => {
    if (pageIndex <= 0 || auditQuery.isFetching) return;
    setPageIndex(pageIndex - 1);
  };

  const columns: readonly Column<AuditRow>[] = [
    {
      key: 'time',
      title: '时间',
      mono: true,
      muted: true,
      render: (row) => formatShanghaiDateTime(row.event.occurredAt),
    },
    {
      key: 'result',
      title: '结果',
      render: (row) => (
        <Status kind={row.event.result === 'success' ? 'ok' : 'bad'}>
          {auditResultLabel(row.event.result)}
        </Status>
      ),
    },
    {
      key: 'operator',
      title: '操作人',
      render: (row) => (
        <div>
          <b>{row.event.operator.displayName}</b>
          <div className="dev-ops__cell-sub">{operatorKindLabel(row.event.operator.kind)}</div>
        </div>
      ),
    },
    {
      key: 'action',
      title: '动作',
      render: (row) => (
        <div>
          <div>{auditActionLabel(row.event.action)}</div>
          <div className="dev-ops__cell-sub"><Mono>{row.event.action}</Mono></div>
        </div>
      ),
    },
    {
      key: 'summary',
      title: '目标与摘要',
      render: (row) => (
        <div>
          <div>{auditSummaryLabel(row.event.summaryCode)}</div>
          <div className="dev-ops__cell-sub">
            {targetTypeLabel(row.event.targetType)} · <Mono>{row.event.targetType}</Mono>
          </div>
        </div>
      ),
    },
  ];

  const state: 'filled' | 'empty' | 'loading' | 'error' =
    auditQuery.isPending
      ? 'loading'
      : auditQuery.isError
        ? 'error'
        : rows.length === 0
          ? 'empty'
          : 'filled';

  const header = (
    <PageHeader
      title="运维审计"
      subtitle="平台运维事件脱敏投影（只读）"
      footnote="仅展示平台运维白名单动作的脱敏字段，不含原始变更、操作人原始标识、会话、IP、UA、原因或手机号；访问本页本身也会被审计。"
    />
  );

  let content: ReactNode;
  if (meQuery.isPending) {
    content = (
      <Card dataState="loading">
        <LoadingState rows={5} />
      </Card>
    );
  } else if (meQuery.isError) {
    content = (
      <Card>
        <ErrorState
          title={meProblem?.title ?? '开发者身份读取失败'}
          desc={meProblem?.desc ?? '请稍后重试，或重新登录开发者后台。'}
          onRetry={meProblem?.kind === 'login' ? undefined : () => void meQuery.refetch()}
        />
        {meProblem?.kind === 'login' && (
          <div className="dev-ops__callout">
            <Button variant="pri" onClick={toLogin}>去开发者登录</Button>
          </div>
        )}
      </Card>
    );
  } else if (!canRead) {
    content = (
      <Card>
        <ErrorState
          title="未获查看权限"
          desc="查看平台运维审计需要 developer_audit.read 权限，请联系平台负责人授予。"
        />
      </Card>
    );
  } else if (auditQuery.isError && auditProblem) {
    content = (
      <Card>
        <ErrorState
          title={auditProblem.title}
          desc={auditProblem.desc}
          onRetry={auditProblem.kind === 'login' ? undefined : () => void auditQuery.refetch()}
        />
        {auditProblem.kind === 'login' && (
          <div className="dev-ops__callout">
            <Button variant="pri" onClick={toLogin}>去开发者登录</Button>
          </div>
        )}
      </Card>
    );
  } else {
  content = (
    <ListPage<AuditRow>
      title="运维审计"
      subtitle="平台运维事件脱敏投影（只读）· 仅展示白名单动作的脱敏字段，不含原始变更、操作人原始标识、会话、IP、UA、原因或手机号"
        chips={[
          { key: 'all', label: '全部' },
          { key: 'success', label: '成功', icon: 'check' },
          { key: 'fail', label: '失败', icon: 'x' },
        ]}
        chipValue={resultFilter}
        onChipChange={changeResult}
        columns={columns}
        rows={auditQuery.isPending ? [] : rows}
        rowKey={(row) => row.key}
        state={state}
        empty={
          resultFilter !== 'all' ? (
            <ListEmpty
              icon="filter"
              title="没有符合条件的审计记录"
              actionLabel="清除筛选"
              actionIcon={null}
              actionPrimary={false}
              onAction={() => changeResult('all')}
            />
          ) : (
            <ListEmpty title="还没有运维审计记录" />
          )
        }
        error={
          <ListError
            title="运维审计加载失败"
            error={auditQuery.error}
            onRetry={() => void auditQuery.refetch()}
          />
        }
        footerLeft={`第 ${pageIndex + 1} 批 · 本批 ${auditQuery.isPending ? 0 : rows.length} 条`}
        footerRight={
          <BatchPager
            batch={pageIndex + 1}
            hasPrev={pageIndex > 0}
            hasNext={nextCursor !== null}
            onPrev={goPrev}
            onNext={goNext}
            disabled={auditQuery.isFetching}
          />
        }
      />
    );
  }

  if (logoutStatus !== 'idle') {
    return (
      <DeveloperLogoutScreen
        status={logoutStatus}
        message={logoutError}
        onRetry={retryLogout}
      />
    );
  }

  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          <DeveloperNav
            identity={identity}
            current="audit"
            onLogout={logout}
            loggingOut={false}
          />
          {meQuery.isPending || meQuery.isError || !canRead || auditProblem ? (
            <>
              {header}
              {content}
            </>
          ) : (
            content
          )}
        </main>
      </div>
    </div>
  );
}

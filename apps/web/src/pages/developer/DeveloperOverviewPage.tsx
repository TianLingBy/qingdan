import type { DeveloperOverview } from '@qingdan/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { adminAccountKeys } from '../../api/admin-accounts';
import { createDeveloperAuthApi } from '../../api/developer-auth';
import { developerOpsApi } from '../../api/developer-ops';
import { formatShanghaiDateTime } from '../../lib/date';
import { canReadDeveloperOverview } from '../../lib/developer-access';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  ErrorState,
  LoadingState,
  Mono,
  PageHeader,
  Status,
  type StatusKind,
} from '../../ui';
import { DeveloperLogoutScreen, DeveloperNav } from './DeveloperNav';
import { useDeveloperLogout } from './developer-session';
import {
  alertCodeLabel,
  alertLevelLabel,
  backupResultLabel,
  deploymentStatusLabel,
  overviewNoticeLabel,
  serviceStatusLabel,
} from './developer-ops-rules';

/**
 * #659 第五阶段 B：开发者运维工作台（/developer/overview，私有懒加载页面）。
 *
 * 只读 `GET /developer/overview`（developer_overview.read）：
 * - 先读独立开发者会话 `/developer/auth/me`，无 scope 时不请求工作台接口；
 * - 统计只展示服务端聚合与采样时点；摘要是否有效/新鲜（deployment.status）
 *   与服务总体状态（service.status/notices）分开显示，不把缺失当健康，
 *   也不把旧快照里的告警/备份当作当前故障；
 * - 401/403 清空旧展示并给出开发者登录/无权限提示，不请求其他无权接口，不碰员工会话。
 */

const SERVICE_KIND: Readonly<Record<DeveloperOverview['service']['status'], StatusKind>> = {
  ok: 'ok',
  degraded: 'warn',
  unknown: 'idle',
};

function deploymentKind(status: DeveloperOverview['deployment']['status']): StatusKind {
  if (status === 'ok') return 'ok';
  if (status === 'stale') return 'warn';
  return 'bad';
}

function alertKind(level: string): StatusKind {
  if (level === 'critical') return 'bad';
  if (level === 'warning') return 'warn';
  return 'idle';
}

function backupKind(result: string): StatusKind {
  return result === 'success' ? 'ok' : 'bad';
}

function timeOrUnknown(value: string | null): string {
  return value === null ? '未知' : formatShanghaiDateTime(value);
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
      desc: '当前开发者账号没有查看运维工作台的权限。',
      kind: 'forbidden',
    };
  }
  return null;
}

export function DeveloperOverviewPage() {
  const queryClient = useQueryClient();
  const authApi = createDeveloperAuthApi();
  const {
    status: logoutStatus,
    errorMessage: logoutError,
    logout,
    retryLogout,
  } = useDeveloperLogout();

  const meQuery = useQuery({
    queryKey: adminAccountKeys.me,
    queryFn: () => authApi.me(),
    enabled: logoutStatus === 'idle',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const identity = meQuery.isSuccess ? meQuery.data : null;
  const canRead = identity !== null && canReadDeveloperOverview(identity.scopes);
  const overviewKey = ['developer-ops', 'overview', identity?.id ?? 'none'] as const;

  const overviewQuery = useQuery({
    queryKey: overviewKey,
    queryFn: () => developerOpsApi.getOverview(),
    enabled: canRead && logoutStatus === 'idle',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const overview = overviewQuery.isSuccess && !overviewQuery.isError ? overviewQuery.data : null;
  const [manualPending, setManualPending] = useState(false);
  const [manualError, setManualError] = useState<unknown>(null);
  const manualSeqRef = useRef(0);

  useEffect(() => {
    manualSeqRef.current += 1;
    setManualPending(false);
    setManualError(null);
    return () => {
      manualSeqRef.current += 1;
    };
  }, [identity?.id]);

  /** 只有显式点击刷新/重试才由前台发送 manual 标记；初始加载与自动重取绝不带。 */
  const refreshOverview = async () => {
    if (manualPending) return;
    const seq = ++manualSeqRef.current;
    setManualPending(true);
    try {
      const data = await developerOpsApi.getOverview({ interaction: 'manual' });
      if (seq !== manualSeqRef.current) return;
      setManualError(null);
      queryClient.setQueryData(overviewKey, data);
    } catch (error) {
      if (seq !== manualSeqRef.current) return;
      setManualError(error);
    } finally {
      if (seq === manualSeqRef.current) setManualPending(false);
    }
  };

  const meProblem = meQuery.isError ? loginProblem(meQuery.error) : null;
  const overviewError = manualError ?? (overviewQuery.isError ? overviewQuery.error : null);
  const overviewProblem = overviewError !== null ? loginProblem(overviewError) : null;
  const overviewFetching = overviewQuery.isFetching || manualPending;

  const toLogin = () => {
    if (typeof window !== 'undefined') window.location.assign('/developer/login');
  };

  const retryMe = () => {
    void meQuery.refetch();
  };

  if (logoutStatus !== 'idle') {
    return (
      <DeveloperLogoutScreen
        status={logoutStatus}
        message={logoutError}
        onRetry={retryLogout}
      />
    );
  }

  const header = (
    <PageHeader
      title="运维工作台"
      subtitle="聚合运营统计、服务状态与部署摘要（只读）"
      footnote="统计来自本次真实数据库聚合；摘要状态只代表数据是否有效/新鲜，与服务总体状态分开判断。"
      actions={
        canRead
          ? [
              {
                label: overviewFetching ? '刷新中…' : '刷新',
                icon: 'refresh',
                variant: 'sm',
                disabled: overviewFetching,
                onClick: () => void refreshOverview(),
              },
            ]
          : []
      }
    />
  );

  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          <DeveloperNav
            identity={identity}
            current="overview"
            onLogout={logout}
            loggingOut={false}
          />
          {header}

          {meQuery.isPending ? (
            <Card dataState="loading">
              <LoadingState rows={4} />
            </Card>
          ) : meQuery.isError ? (
            <Card>
              <ErrorState
                title={meProblem?.title ?? '开发者身份读取失败'}
                desc={meProblem?.desc ?? '请稍后重试，或重新登录开发者后台。'}
                onRetry={meProblem?.kind === 'login' ? undefined : retryMe}
              />
              {meProblem?.kind === 'login' && (
                <div className="dev-ops__callout">
                  <Button variant="pri" onClick={toLogin}>去开发者登录</Button>
                </div>
              )}
            </Card>
          ) : !canRead ? (
            <Card>
              <ErrorState
                title="未获查看权限"
                desc="查看运维工作台需要 developer_overview.read 权限，请联系平台负责人授予。"
              />
            </Card>
          ) : overviewQuery.isPending ? (
            <Card dataState="loading">
              <LoadingState rows={6} />
            </Card>
          ) : overviewError !== null ? (
            <Card>
              <ErrorState
                title={overviewProblem?.title ?? '工作台加载失败'}
                desc={overviewProblem?.desc ?? '请稍后重试；不会把旧数据或缺失摘要当成健康状态。'}
                onRetry={overviewProblem?.kind === 'login' ? undefined : () => void refreshOverview()}
              />
              {overviewProblem?.kind === 'login' && (
                <div className="dev-ops__callout">
                  <Button variant="pri" onClick={toLogin}>去开发者登录</Button>
                </div>
              )}
            </Card>
          ) : overview ? (
            <OverviewContent overview={overview} />
          ) : (
            <Card>
              <ErrorState
                title="工作台数据不可用"
                desc="没有可展示的真实统计数据，请重试。"
                onRetry={() => void refreshOverview()}
              />
            </Card>
          )}
        </main>
      </div>
    </div>
  );
}

function OverviewContent({ overview }: { readonly overview: DeveloperOverview }) {
  const { statistics, service, deployment } = overview;
  const currentSnapshot = deployment.status === 'ok';
  const staleSnapshot = deployment.status === 'stale';
  const sortedBackups =
    deployment.backups === null
      ? null
      : [...deployment.backups].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return (
    <>
      <div className="dev-ops__kpis" role="region" aria-label="运营统计">
        <Card>
          <div className="dev-ops__kpi">
            <span className="dev-ops__kpi-label">客户总数</span>
            <strong className="dev-ops__kpi-value">{statistics.customersTotal}</strong>
          </div>
        </Card>
        <Card>
          <div className="dev-ops__kpi">
            <span className="dev-ops__kpi-label">启用客户</span>
            <strong className="dev-ops__kpi-value">{statistics.customersEnabled}</strong>
          </div>
        </Card>
        <Card>
          <div className="dev-ops__kpi">
            <span className="dev-ops__kpi-label">员工总数</span>
            <strong className="dev-ops__kpi-value">{statistics.employeesTotal}</strong>
          </div>
        </Card>
        <Card>
          <div className="dev-ops__kpi">
            <span className="dev-ops__kpi-label">在职员工</span>
            <strong className="dev-ops__kpi-value">{statistics.employeesActive}</strong>
          </div>
        </Card>
        <Card>
          <div className="dev-ops__kpi">
            <span className="dev-ops__kpi-label">最近 24 小时活跃在职员工</span>
            <strong className="dev-ops__kpi-value">{statistics.recentlyActiveEmployees24h}</strong>
          </div>
        </Card>
      </div>

      <div className="dev-ops__meta">
        <span>统计时点：{formatShanghaiDateTime(statistics.sampledAt)}</span>
        <span>生成时间：{formatShanghaiDateTime(overview.generatedAt)}</span>
        <span>最近 24 小时活跃仅统计启用户内真实会话访问，按租户+员工去重，不等于已登录或在线。</span>
      </div>

      <div className="dev-ops__grid">
        <Card>
          <CardHeader title="服务状态" hint="应用可达性与真实数据库采样" />
          <div className="dev-ops__rows">
            <div className="dev-ops__row">
              <span className="dev-ops__row-label">总体状态</span>
              <Status kind={SERVICE_KIND[service.status]}>{serviceStatusLabel(service.status)}</Status>
              <span className="dev-ops__muted">服务是否降级以服务提示为准</span>
            </div>
            <div className="dev-ops__row">
              <span className="dev-ops__row-label">应用</span>
              <Status kind="ok">可达</Status>
              <span className="dev-ops__muted">观察于 {formatShanghaiDateTime(service.application.observedAt)}</span>
            </div>
            <div className="dev-ops__row">
              <span className="dev-ops__row-label">数据库</span>
              <Status kind={service.database.status === 'ok' ? 'ok' : 'idle'}>
                {service.database.status === 'ok' ? '正常' : '未知'}
              </Status>
              <span className="dev-ops__muted">采样于 {timeOrUnknown(service.database.sampledAt)}</span>
            </div>
          </div>
          <div className="dev-ops__notices" aria-label="服务提示">
            {service.notices.length === 0 ? (
              <span className="dev-ops__muted">无服务降级提示</span>
            ) : (
              service.notices.map((notice) => (
                <span key={notice} className="dev-ops__notice">
                  {overviewNoticeLabel(notice)}
                  <span className="dev-ops__muted"><Mono>{notice}</Mono></span>
                </span>
              ))
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="部署摘要" hint="摘要文件是否有效/新鲜，与总体服务状态分开" />
          <div className="dev-ops__rows">
            <div className="dev-ops__row">
              <span className="dev-ops__row-label">摘要状态</span>
              <Status kind={deploymentKind(deployment.status)}>{deploymentStatusLabel(deployment.status)}</Status>
              <span className="dev-ops__muted">
                {currentSnapshot
                  ? '数据有效且未过时'
                  : staleSnapshot
                    ? '快照已过时，仅作历史核对'
                    : '摘要不可用，不能视为健康'}
              </span>
            </div>
            <div className="dev-ops__row">
              <span className="dev-ops__row-label">采集时间</span>
              <span>{timeOrUnknown(deployment.capturedAt)}</span>
            </div>
          </div>

          {!currentSnapshot && (
            <div className="dev-ops__callout">
              <Alert kind="warn">
                {staleSnapshot
                  ? '摘要已过时：以下为旧快照内容，不代表当前告警、备份或发布状态。'
                  : `摘要${deploymentStatusLabel(deployment.status)}：版本、备份与告警均未知，不能视为健康。`}
              </Alert>
            </div>
          )}

          {deployment.notices.length > 0 && (
            <div className="dev-ops__notices" aria-label="摘要提示">
              {deployment.notices.map((notice) => (
                <span key={notice} className="dev-ops__notice">
                  {overviewNoticeLabel(notice)}
                  <span className="dev-ops__muted"><Mono>{notice}</Mono></span>
                </span>
              ))}
            </div>
          )}

          <div className="dev-ops__section">
            <h4>发布版本</h4>
            {deployment.releases === null ? (
              <p className="dev-ops__muted">未知：摘要不可用，无法确认发布版本。</p>
            ) : deployment.releases.length === 0 ? (
              <p className="dev-ops__muted">暂无发布记录。</p>
            ) : (
              <ul className="dev-ops__list">
                {deployment.releases.map((release) => (
                  <li key={`${release.version}-${release.releasedAt}`} className="dev-ops__list-item">
                    <b>{release.version}</b>
                    <Mono>{release.commit}</Mono>
                    <span className="dev-ops__muted">{formatShanghaiDateTime(release.releasedAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="dev-ops__section">
            <h4>备份</h4>
            {sortedBackups === null ? (
              <p className="dev-ops__muted">未知：摘要不可用，无法确认备份状态。</p>
            ) : sortedBackups.length === 0 ? (
              <p className="dev-ops__muted">无备份记录（不能视为备份成功）。</p>
            ) : (
              <ul className="dev-ops__list">
                {sortedBackups.map((backup, index) => (
                  <li
                    key={`${backup.at}-${index}`}
                    className={currentSnapshot ? 'dev-ops__list-item' : 'dev-ops__list-item is-stale'}
                  >
                    <span>{formatShanghaiDateTime(backup.at)}</span>
                    <Status kind={backupKind(backup.result)}>{backupResultLabel(backup.result)}</Status>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="dev-ops__section">
            <h4>{currentSnapshot ? '当前告警' : '快照告警（旧数据，非当前故障）'}</h4>
            {deployment.alerts === null ? (
              <p className="dev-ops__muted">未知：摘要不可用，无法确认告警状态。</p>
            ) : deployment.alerts.length === 0 ? (
              <p className="dev-ops__muted">{currentSnapshot ? '当前无告警。' : '旧快照未记录告警（不代表当前无告警）。'}</p>
            ) : (
              <ul className="dev-ops__list">
                {deployment.alerts.map((alert, index) => (
                  <li
                    key={`${alert.code}-${index}`}
                    className={currentSnapshot ? 'dev-ops__list-item' : 'dev-ops__list-item is-stale'}
                  >
                    <Status kind={alertKind(alert.level)}>{alertLevelLabel(alert.level)}</Status>
                    <span>{alertCodeLabel(alert.code)}</span>
                    <span className="dev-ops__muted"><Mono>{alert.code}</Mono></span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      </div>
    </>
  );
}

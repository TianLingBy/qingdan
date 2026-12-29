// #659 第四阶段：运维工作台只读聚合与真实服务状态。
//
// 边界：
// - 独立 developer_overview.read，允许/拒绝只在后台；事务内复核真实管理员会话与授权；
// - 统计只用既有 app.tenant_id 事务上下文 + RLS，按租户做一个聚合查询（不按员工 N+1、
//   不把员工明细拉进内存、不限定首页）；只回总量与统计时点，不回传业务行或标识；
// - 服务状态来自本次真实 DB 查询与时间采样，摘要异常不影响统计，缺数据显式未知/过期。
import {
  AppError,
  DeveloperOverviewSchema,
  type DeveloperOverview,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import type { Database, SqlClient } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import { readDeploymentSummary } from './ops-summary.js';

export interface OverviewSession {
  readonly id: string;
  readonly sessionId: string;
}

type ServiceStatus = DeveloperOverview['service']['status'];
type ServiceNotice = DeveloperOverview['service']['notices'][number];

/**
 * 摘要是否新鲜（deployment.status）与服务总体状态分开：
 * - 非 ok 摘要保留既有文件级 degraded 与对应 notice，不用旧快照里的告警/失败冒充当前异常；
 * - 新鲜摘要本身只代表数据有效；若存在 warning/critical 告警、最新一次备份失败或没有任何备份，
 *   服务降级并以稳定有限枚举表达原因（去重、固定顺序）；历史失败后最新成功、仅 info 不误报。
 */
function deriveServiceState(deployment: DeveloperOverview['deployment']): {
  readonly status: ServiceStatus;
  readonly notices: ServiceNotice[];
} {
  if (deployment.status !== 'ok') {
    return { status: 'degraded', notices: [...deployment.notices] };
  }
  const notices: ServiceNotice[] = [];
  const alerts = deployment.alerts ?? [];
  if (alerts.some((alert) => alert.level === 'critical')) {
    notices.push('DEPLOYMENT_ALERT_CRITICAL');
  }
  if (alerts.some((alert) => alert.level === 'warning')) {
    notices.push('DEPLOYMENT_ALERT_WARNING');
  }
  const backups = deployment.backups ?? [];
  if (backups.length === 0) {
    // 空备份不等于备份成功，也不能当作“最新备份失败”；显式标未知原因。
    notices.push('DEPLOYMENT_BACKUP_UNKNOWN');
  } else {
    let latestAt = Number.NEGATIVE_INFINITY;
    for (const backup of backups) {
      const at = Date.parse(backup.at);
      if (at > latestAt) latestAt = at;
    }
    // 按真实 at 时间取最新，不依赖数组顺序；同一最新时间有失败则从严重。
    const latestFailed = backups.some(
      (backup) => Date.parse(backup.at) === latestAt && backup.result === 'failed',
    );
    if (latestFailed) notices.push('DEPLOYMENT_LATEST_BACKUP_FAILED');
  }
  const deduplicated = [...new Set(notices)];
  return {
    status: deduplicated.length > 0 ? 'degraded' : 'ok',
    notices: deduplicated,
  };
}

interface TenantRow {
  id: string;
  status: '启用' | '停用';
}

interface TenantAggregateRow {
  total_employees: number;
  active_employees: number;
  recent_active_employees: number;
}

async function recheckOverviewActor(tx: SqlClient, session: OverviewSession): Promise<void> {
  const {
    rows: [row],
  } = await tx.query<{ can_read: boolean }>(
    `SELECT a.can_read_developer_overview AS can_read
       FROM admin_session s
       JOIN admin_account a ON a.id = s.account_id
      WHERE s.id = $1
        AND s.account_id = $2
        AND s.revoked_at IS NULL
        AND s.expires_at > clock_timestamp()
        AND a.status = 'active'
      FOR SHARE OF s, a`,
    [session.sessionId, session.id],
  );
  if (!row) throw new AppError('UNAUTHENTICATED');
  if (!row.can_read) throw new AppError('FORBIDDEN', '未授予运维工作台读取权限');
}

/** 工作台只读聚合入口（handler 已 requireAdminScope，本服务事务内再复核会话与权限）。 */
export async function getDeveloperOverview(
  db: Database,
  request: FastifyRequest,
  session: OverviewSession,
): Promise<DeveloperOverview> {
  const stats = await db.transaction(async (tx) => {
    await recheckOverviewActor(tx, session);
    // 真实 DB 查询与统计时点：statistics / service.database / application 共用同一采样时刻。
    const {
      rows: [clock],
    } = await tx.query<{ sampled_at: Date | string }>(
      'SELECT clock_timestamp() AS sampled_at',
    );
    const sampledRaw = clock!.sampled_at;
    const sampledDate = sampledRaw instanceof Date ? sampledRaw : new Date(String(sampledRaw));
    const sampledAt = sampledDate.toISOString();

    const tenants = await tx.query<TenantRow>('SELECT id, status FROM tenant ORDER BY id');
    let customersEnabled = 0;
    let employeesTotal = 0;
    let employeesActive = 0;
    let recentlyActiveEmployees24h = 0;

    for (const tenant of tenants.rows) {
      if (tenant.status === '启用') customersEnabled += 1;
      // 既有事务内租户上下文 + FORCE RLS：逐户做一次聚合查询，只返回三个计数。
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.id]);
      const {
        rows: [agg],
      } = await tx.query<TenantAggregateRow>(
        `SELECT
           (SELECT count(*)::int FROM employee WHERE tenant_id = $1::uuid) AS total_employees,
           (SELECT count(*)::int FROM employee WHERE tenant_id = $1::uuid AND status = '在职')
             AS active_employees,
           CASE WHEN $3::boolean THEN
             (SELECT count(DISTINCT s.employee_id)::int
                FROM session s
                JOIN employee e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
               WHERE s.tenant_id = $1::uuid
                 AND e.status = '在职'
                 AND s.last_seen_at IS NOT NULL
                 AND s.last_seen_at > $2::timestamptz - interval '24 hours'
                 AND s.last_seen_at <= $2::timestamptz)
           ELSE 0 END AS recent_active_employees`,
        [tenant.id, sampledRaw, tenant.status === '启用'],
      );
      employeesTotal += agg?.total_employees ?? 0;
      employeesActive += agg?.active_employees ?? 0;
      recentlyActiveEmployees24h += agg?.recent_active_employees ?? 0;
    }

    await auditDeveloper(tx, {
      actorId: session.id,
      sessionId: session.sessionId,
      requestId: requestIdFor(request),
      source: request.auditSource,
      action: 'developer_overview.workbench.read',
      objectType: 'overview',
      changes: {
        customersTotal: tenants.rows.length,
        customersEnabled,
        employeesTotal,
        employeesActive,
        recentlyActiveEmployees24h,
      },
    });

    return {
      sampledDate,
      sampledAt,
      customersTotal: tenants.rows.length,
      customersEnabled,
      employeesTotal,
      employeesActive,
      recentlyActiveEmployees24h,
    };
  });

  const deployment = await readDeploymentSummary(stats.sampledDate);
  const service = deriveServiceState(deployment);
  const parsed = DeveloperOverviewSchema.safeParse({
    generatedAt: stats.sampledAt,
    statistics: {
      customersTotal: stats.customersTotal,
      customersEnabled: stats.customersEnabled,
      employeesTotal: stats.employeesTotal,
      employeesActive: stats.employeesActive,
      recentlyActiveEmployees24h: stats.recentlyActiveEmployees24h,
      sampledAt: stats.sampledAt,
    },
    service: {
      application: { status: 'reachable', observedAt: stats.sampledAt },
      database: { status: 'ok', sampledAt: stats.sampledAt },
      status: service.status,
      notices: service.notices,
    },
    deployment,
  });
  if (!parsed.success) throw new AppError('INTERNAL_ERROR');
  return parsed.data;
}

import { z } from 'zod';
import { defineRoute, type RouteDef } from './registry.js';

/**
 * #659 第四阶段：运维工作台只读聚合、服务状态与受限部署摘要。
 *
 * - 独立 developer-only 域 `developer_overview.read`，不进员工预设、不混入可委派七项；
 * - 统计只回必要聚合与统计时点，不回传业务行/租户或员工标识/姓名/手机号；
 * - 部署摘要来自固定路径小 JSON 或隔离测试注入读取器，schema 严格有限：
 *   只允许采集时间、有限条数的版本/发布时间/短 SHA、备份时间与结果、有限枚举告警；
 *   禁止任意消息、路径、URL、原始日志、个人/业务数据；
 * - 缺失/错误/超限/过时/未来数据显式未知或过期，不能冒充当前状态，也不能影响统计。
 */
export const OPS_SUMMARY_ALERT_CODES = [
  'backup_failed',
  'backup_stale',
  'deployment_unhealthy',
  'certificate_expiring',
  'disk_pressure',
] as const;
export type OpsSummaryAlertCode = (typeof OPS_SUMMARY_ALERT_CODES)[number];

export const OPS_SUMMARY_ALERT_LEVELS = ['info', 'warning', 'critical'] as const;
export type OpsSummaryAlertLevel = (typeof OPS_SUMMARY_ALERT_LEVELS)[number];

export const OPS_SUMMARY_NOTICES = [
  'DEPLOYMENT_SUMMARY_MISSING',
  'DEPLOYMENT_SUMMARY_INVALID',
  'DEPLOYMENT_SUMMARY_OVERSIZED',
  'DEPLOYMENT_SUMMARY_UNREADABLE',
  'DEPLOYMENT_SUMMARY_STALE',
  'DEPLOYMENT_SUMMARY_FUTURE',
  'DEPLOYMENT_ALERT_WARNING',
  'DEPLOYMENT_ALERT_CRITICAL',
  'DEPLOYMENT_LATEST_BACKUP_FAILED',
  'DEPLOYMENT_BACKUP_UNKNOWN',
] as const;
export type OpsSummaryNotice = (typeof OPS_SUMMARY_NOTICES)[number];

const OpsSummaryNoticeSchema = z.enum(OPS_SUMMARY_NOTICES);
const OpsSummaryAlertCodeSchema = z.enum(OPS_SUMMARY_ALERT_CODES);
const OpsSummaryAlertLevelSchema = z.enum(OPS_SUMMARY_ALERT_LEVELS);

export const OpsSummaryReleaseSchema = z
  .object({
    version: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/),
    releasedAt: z.string().datetime(),
    commit: z.string().regex(/^[0-9a-f]{7,12}$/),
  })
  .strict();
export type OpsSummaryRelease = z.infer<typeof OpsSummaryReleaseSchema>;

export const OpsSummaryBackupSchema = z
  .object({
    at: z.string().datetime(),
    result: z.enum(['success', 'failed']),
  })
  .strict();
export type OpsSummaryBackup = z.infer<typeof OpsSummaryBackupSchema>;

export const OpsSummaryAlertSchema = z
  .object({
    code: OpsSummaryAlertCodeSchema,
    level: OpsSummaryAlertLevelSchema,
  })
  .strict();
export type OpsSummaryAlert = z.infer<typeof OpsSummaryAlertSchema>;

/** 部署维护的固定路径摘要 JSON 严格 schema（最多各 10 条，无任意字段）。 */
export const OpsSummaryFileSchema = z
  .object({
    capturedAt: z.string().datetime(),
    releases: z.array(OpsSummaryReleaseSchema).max(10),
    backups: z.array(OpsSummaryBackupSchema).max(10),
    alerts: z.array(OpsSummaryAlertSchema).max(10),
  })
  .strict();
export type OpsSummaryFile = z.infer<typeof OpsSummaryFileSchema>;

export const DeveloperOverviewStatisticsSchema = z
  .object({
    customersTotal: z.number().int().nonnegative(),
    customersEnabled: z.number().int().nonnegative(),
    employeesTotal: z.number().int().nonnegative(),
    employeesActive: z.number().int().nonnegative(),
    recentlyActiveEmployees24h: z.number().int().nonnegative(),
    sampledAt: z.string().datetime(),
  })
  .strict();
export type DeveloperOverviewStatistics = z.infer<typeof DeveloperOverviewStatisticsSchema>;

export const DeveloperOverviewServiceSchema = z
  .object({
    application: z
      .object({
        status: z.literal('reachable'),
        observedAt: z.string().datetime(),
      })
      .strict(),
    database: z
      .object({
        status: z.enum(['ok', 'unknown']),
        sampledAt: z.string().datetime().nullable(),
      })
      .strict(),
    status: z.enum(['ok', 'degraded', 'unknown']),
    notices: z.array(OpsSummaryNoticeSchema),
  })
  .strict();
export type DeveloperOverviewService = z.infer<typeof DeveloperOverviewServiceSchema>;

export const DeveloperOverviewDeploymentSchema = z
  .object({
    status: z.enum(['ok', 'stale', 'missing', 'invalid', 'oversized', 'unreadable']),
    capturedAt: z.string().datetime().nullable(),
    releases: z.array(OpsSummaryReleaseSchema).max(10).nullable(),
    backups: z.array(OpsSummaryBackupSchema).max(10).nullable(),
    alerts: z.array(OpsSummaryAlertSchema).max(10).nullable(),
    notices: z.array(OpsSummaryNoticeSchema),
  })
  .strict();
export type DeveloperOverviewDeployment = z.infer<typeof DeveloperOverviewDeploymentSchema>;

export const DeveloperOverviewSchema = z
  .object({
    generatedAt: z.string().datetime(),
    statistics: DeveloperOverviewStatisticsSchema,
    service: DeveloperOverviewServiceSchema,
    deployment: DeveloperOverviewDeploymentSchema,
  })
  .strict();
export type DeveloperOverview = z.infer<typeof DeveloperOverviewSchema>;

export const DeveloperOverviewEmptyQuerySchema = z.object({}).strict();

const developerOverviewRoute = {
  module: 'developer' as const,
  domain: 'developer_overview' as const,
  // 工作台属敏感读；AI 一律禁止（D52① / D108）。
  ai: { policy: 'forbid' as const },
};

export const DEVELOPER_OVERVIEW_ROUTES: readonly RouteDef[] = [
  defineRoute({
    ...developerOverviewRoute,
    operationId: 'developer_overview.workbench.read',
    method: 'GET',
    path: '/api/v1/developer/overview',
    action: 'read',
    summary: '运维工作台只读聚合：客户/员工总量、最近 24h 真实访问在职员工数、服务状态与受限部署摘要',
    audit: { kind: 'sensitive-read' },
    request: { query: DeveloperOverviewEmptyQuerySchema },
    response: { status: 200, schema: DeveloperOverviewSchema },
  }),
];

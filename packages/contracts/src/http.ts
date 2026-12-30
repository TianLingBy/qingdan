import type { AUDIT_SOURCES } from './audit.js';
import { z } from 'zod';

/**
 * HTTP 头契约（D54 §9-4 冻结：`X-Client` 映射审计 `source`；reason 走 `X-Reason` 头，
 * 与 body 解耦，写接口与 AI 调用都必须带）。
 */
export const HEADERS = {
  requestId: 'X-Request-Id',
  client: 'X-Client',
  reason: 'X-Reason',
  idempotencyKey: 'Idempotency-Key',
  ifMatch: 'If-Match',
  etag: 'ETag',
  developerTotp: 'X-Developer-TOTP',
} as const;

/**
 * 敏感运维写操作二次动态码头契约（#659）：
 * - 与认证步骤复用同一个 6 位字符串 schema；
 * - 只有显式在路由 `request.headers` 声明的操作才要求该头，不按“所有 developer 写”自动扩散；
 * - 放在 HTTP 头契约文件中，避免 admin-accounts/developer-mfa 之间形成循环依赖。
 */
export const DeveloperTotpCodeSchema = z
  .string()
  .regex(/^\d{6}$/, '动态码必须是 6 位数字');
export const DeveloperTotpHeaderSchema = DeveloperTotpCodeSchema;
export const DEVELOPER_TOTP_HEADER = HEADERS.developerTotp;
export const DEVELOPER_STEP_UP_HEADER_SCHEMA = DeveloperTotpHeaderSchema;
export const DEVELOPER_STEP_UP_HEADER_DESCRIPTION =
  '敏感写操作二次确认：当前运维账号 6 位动态码';
export const DEVELOPER_STEP_UP_REQUEST_HEADERS = {
  [DEVELOPER_TOTP_HEADER]: {
    schema: DeveloperTotpHeaderSchema,
    required: true as const,
    description: DEVELOPER_STEP_UP_HEADER_DESCRIPTION,
  },
} as const;

export type AuditSource = (typeof AUDIT_SOURCES)[number];

const CLIENT_TO_SOURCE: Record<string, AuditSource> = {
  web: 'web',
  cli: 'cli',
  api: 'api',
  mcp: 'mcp',
  job: 'job',
};

/** 未带或未知的 `X-Client` 一律记 `api`（机器直连），不猜来源。 */
export function auditSourceFromClient(client: string | undefined): AuditSource {
  if (!client) return 'api';
  return CLIENT_TO_SOURCE[client.toLowerCase()] ?? 'api';
}

/** 危险动作 + AI 写操作的 reason 校验口径（D51 / D52.1）。 */
export function reasonRequiredFor(kind: 'write' | 'sensitive-read' | 'read' | 'none', actorType: string): boolean {
  if (kind === 'write') return actorType === 'ai' ? true : false;
  return false;
}

// #659 4C 运维认证可信来源失败节流：
//   - 只使用 Fastify 已按 trustProxy 规则解析好的 request.ip，不读取或自行解析任何转发头；
//   - 来源 IP 经服务端既有密钥（loginCodePepper）做域分离 HMAC-SHA256 后进入固定窗口桶，
//     原始 IP、手机号、密码、动态码与恢复码不写入新表/事件/审计或日志；
//   - 每个来源只有一行桶（10 分钟固定窗口，阈值 30 次失败），过期桶由下一次失败记录清理；
//   - gate 与 fail 必须在同一事务内调用：gate 持有的同源 advisory 事务锁一直延续到提交/回滚，
//     与 fail 串行，生产并发下不会越过阈值；被阻断的请求不增加失败计数，窗口到期自动恢复；
//   - 不改既有账号 5 次失败 / 15 分钟锁定、挑战 5 次失效与员工侧独立认证。
import { createHmac } from 'node:crypto';
import { AppError } from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import type { AppConfig } from '../../platform/config.js';
import type { SqlClient } from '../../platform/db/client.js';

/** 来源维度统一阈值：同一可信来源 10 分钟内最多累计 30 次认证失败，第 31 次起 429。 */
export const AUTH_SOURCE_FAILURE_LIMIT = 30;
export const AUTH_SOURCE_WINDOW_SECONDS = 10 * 60;

export type AuthSourceConfig = Pick<AppConfig, 'loginCodePepper'>;

export interface AuthSourceGateResult {
  readonly blocked: boolean;
  readonly failureCount: number;
  readonly retryAfterSeconds: number;
}

export interface AuthSourceFailureResult {
  readonly failureCount: number;
  readonly retryAfterSeconds: number;
}

function parseJsonValue<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value as T;
}

/** 仅对 Fastify 处理后的 request.ip 做不可逆来源摘要；绝不读取 X-Forwarded-For 等原始头。 */
export function authSourceHash(
  config: AuthSourceConfig,
  request: Pick<FastifyRequest, 'ip'>,
): string {
  const ip = typeof request.ip === 'string' && request.ip.length > 0 ? request.ip : 'unknown';
  return createHmac('sha256', config.loginCodePepper)
    .update(`developer-auth-source:v1\u0000${ip}`, 'utf8')
    .digest('hex');
}

/** 事务内入口闸门：必须与后续 recordAuthSourceFailure 同事务，失败回滚时不残留半截计数。 */
export async function gateAuthSource(
  client: SqlClient,
  input: { readonly config: AuthSourceConfig; readonly request: Pick<FastifyRequest, 'ip'> },
): Promise<AuthSourceGateResult> {
  const sourceHash = authSourceHash(input.config, input.request);
  const result = await client.query<{ result: unknown }>(
    'SELECT public.developer_auth_source_gate($1::text, $2::integer, $3::integer) AS result',
    [sourceHash, AUTH_SOURCE_FAILURE_LIMIT, AUTH_SOURCE_WINDOW_SECONDS],
  );
  const raw = parseJsonValue<{
    blocked?: boolean;
    failureCount?: number;
    retryAfterSeconds?: number;
  }>(result.rows[0]?.result);
  if (!raw) throw new AppError('INTERNAL_ERROR', '来源限流状态不可用');
  return {
    blocked: raw.blocked === true,
    failureCount: Number(raw.failureCount ?? 0),
    retryAfterSeconds: Math.max(0, Number(raw.retryAfterSeconds ?? 0)),
  };
}

/** 记录一次认证失败；同事务已由 gateAuthSource 持有来源 advisory 锁。 */
export async function recordAuthSourceFailure(
  client: SqlClient,
  input: { readonly config: AuthSourceConfig; readonly request: Pick<FastifyRequest, 'ip'> },
): Promise<AuthSourceFailureResult> {
  const sourceHash = authSourceHash(input.config, input.request);
  const result = await client.query<{ result: unknown }>(
    'SELECT public.developer_auth_source_fail($1::text, $2::integer) AS result',
    [sourceHash, AUTH_SOURCE_WINDOW_SECONDS],
  );
  const raw = parseJsonValue<{ failureCount?: number; retryAfterSeconds?: number }>(
    result.rows[0]?.result,
  );
  if (!raw) throw new AppError('INTERNAL_ERROR', '来源限流状态不可用');
  return {
    failureCount: Number(raw.failureCount ?? 0),
    retryAfterSeconds: Math.max(0, Number(raw.retryAfterSeconds ?? 0)),
  };
}

export function authSourceRateLimitedError(retryAfterSeconds?: number): AppError {
  if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)) {
    return new AppError('RATE_LIMITED', '尝试次数过多，请稍后再试', {
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)),
    });
  }
  return new AppError('RATE_LIMITED', '尝试次数过多，请稍后再试');
}

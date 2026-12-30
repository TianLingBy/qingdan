// #659 公网运维敏感写二次确认（阶段 4B）：
//   - 仅 1B 契约 request.headers 显式声明 X-Developer-TOTP 的 11 个运维写操作需要本次动态码；
//   - 生产或显式 MFA 配置下缺失/格式错误/错误码/复用时间步一律拒绝，非生产未配置 MFA 保留兼容；
//   - 账号级 15 分钟锁定、失败计数、错误审计与业务数据写入分离：失败计数/失败审计先提交再抛错，
//     成功确认只消费当前时间步（不签发可转授票据），随后业务仍独立做 scope、If-Match 与事务复核；
//   - 同一时间步经 claimTotpStep 原子消费，登录验证、恢复码换批与敏感写之间不可复用；
//   - 未知未分类 developer 写操作不允许静默放行；请求头原文与动态码不进入审计/错误/日志。
import {
  AppError,
  DEVELOPER_TOTP_HEADER,
  DeveloperTotpHeaderSchema,
  ROUTES,
  routesOfModule,
  type RouteDef,
} from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { markFailureAuditRecorded } from '../../platform/audit/writer.js';
import type { AppConfig } from '../../platform/config.js';
import type { Database } from '../../platform/db/client.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { auditDeveloper } from './accounts.js';
import { requiresVerifiedDeveloperSession } from './auth.js';
import { verifyStep } from './mfa-factors.js';
import {
  authSourceRateLimitedError,
  gateAuthSource,
  recordAuthSourceFailure,
} from './mfa-rate-limit.js';
import {
  claimTotpStep,
  getMfaState,
  recordMfaAccountFailure,
  touchSession,
} from './mfa-state.js';

const AUTH = 'api_integration.admin_auth';
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** 1B 契约显式声明 X-Developer-TOTP 的精确 11 个运维敏感写操作。 */
export const DEVELOPER_STEP_UP_REQUIRED_OPERATIONS = [
  'api_integration.admin_account.create',
  'api_integration.admin_account.update',
  'developer_access.account.permissions.update',
  'developer_customer_accounts.employee.create',
  'developer_customer_accounts.employee.rename',
  'developer_customer_accounts.employee.status',
  'developer_employee_password.employee.issue',
  'developer_employee_password.grant.update',
  'developer_tenants.customer.create',
  'developer_tenants.customer.rename',
  'developer_tenants.customer.status',
] as const;

const REQUIRED_STEP_UP_SET: ReadonlySet<string> = new Set(
  DEVELOPER_STEP_UP_REQUIRED_OPERATIONS,
);

/** 认证过程、退出与 D111 只读上下文切换：不要求敏感写二次确认。 */
export const DEVELOPER_STEP_UP_EXEMPT_OPERATIONS = [
  `${AUTH}.code`,
  `${AUTH}.login`,
  `${AUTH}.logout`,
  `${AUTH}.logout_all`,
  `${AUTH}.mfa_ack`,
  `${AUTH}.mfa_cancel`,
  `${AUTH}.mfa_recover`,
  `${AUTH}.mfa_regenerate`,
  `${AUTH}.mfa_setup`,
  `${AUTH}.mfa_verify`,
  `${AUTH}.password_change`,
  `${AUTH}.password_login`,
  'developer_business.clear',
  'developer_business.company',
  'developer_business.tenant',
] as const;

const EXEMPT_SET: ReadonlySet<string> = new Set(DEVELOPER_STEP_UP_EXEMPT_OPERATIONS);

const STEP_UP_OBJECT_TYPES: Readonly<Record<string, string>> = {
  'api_integration.admin_account.create': 'admin_account',
  'api_integration.admin_account.update': 'admin_account',
  'developer_access.account.permissions.update': 'admin_account',
  'developer_customer_accounts.employee.create': 'employee',
  'developer_customer_accounts.employee.rename': 'employee',
  'developer_customer_accounts.employee.status': 'employee',
  'developer_employee_password.employee.issue': 'employee',
  'developer_employee_password.grant.update': 'admin_account',
  'developer_tenants.customer.create': 'tenant',
  'developer_tenants.customer.rename': 'tenant',
  'developer_tenants.customer.status': 'tenant',
};

export interface DeveloperWriteClassification {
  readonly stepUp: readonly string[];
  readonly exempt: readonly string[];
  readonly unknown: readonly string[];
}

function isDeveloperWriteRoute(route: RouteDef): boolean {
  return WRITE_METHODS.has(route.method.toUpperCase()) || route.audit.kind === 'write';
}

/**
 * 按契约权威分类所有 developer 写入口：request.headers 声明 X-Developer-TOTP 的进 stepUp，
 * 明确认证/退出/D111 上下文进 exempt，其余写入口进 unknown（必须阻断，不允许静默放行）。
 */
export function classifyDeveloperWriteOperations(
  routes: readonly RouteDef[] = routesOfModule(ROUTES, 'developer'),
): DeveloperWriteClassification {
  const stepUp: string[] = [];
  const exempt: string[] = [];
  const unknown: string[] = [];
  for (const route of routes) {
    if (!isDeveloperWriteRoute(route)) continue;
    const declared = Boolean(
      route.request?.headers &&
        Object.prototype.hasOwnProperty.call(route.request.headers, DEVELOPER_TOTP_HEADER),
    );
    if (declared) {
      stepUp.push(route.operationId);
    } else if (EXEMPT_SET.has(route.operationId)) {
      exempt.push(route.operationId);
    } else {
      unknown.push(route.operationId);
    }
  }
  return {
    stepUp: stepUp.sort(),
    exempt: exempt.sort(),
    unknown: unknown.sort(),
  };
}

export function assertDeveloperStepUpRegistry(
  routes: readonly RouteDef[] = routesOfModule(ROUTES, 'developer'),
): void {
  const classification = classifyDeveloperWriteOperations(routes);
  const problems: string[] = [];
  if (classification.unknown.length > 0) {
    problems.push(`未分类开发者写操作禁止放行：${classification.unknown.join(', ')}`);
  }
  const required = [...DEVELOPER_STEP_UP_REQUIRED_OPERATIONS].sort();
  if (
    classification.stepUp.length !== required.length ||
    classification.stepUp.some((operationId, index) => operationId !== required[index])
  ) {
    problems.push(
      `敏感写二次确认操作集合与契约声明不一致：实际 [${classification.stepUp.join(', ')}]`,
    );
  }
  for (const operationId of classification.stepUp) {
    const route = routes.find((entry) => entry.operationId === operationId);
    if (!route || route.publicAccess || route.audit.kind !== 'write') {
      problems.push(`敏感写二次确认操作必须为受保护写路由：${operationId}`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join('；'));
}

function stepUpFailureObjectId(request: FastifyRequest): string | undefined {
  const params = request.params as Record<string, unknown> | undefined;
  for (const key of ['tenantId', 'employeeId', 'id']) {
    const value = params?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

async function auditStepUpFailure(
  tx: Parameters<typeof auditDeveloper>[0],
  ctx: DeveloperStepUpContext,
  session: NonNullable<FastifyRequest['adminSession']>,
  errorCode: 'UNAUTHENTICATED' | 'RATE_LIMITED' | 'VALIDATION_FAILED',
): Promise<void> {
  await auditDeveloper(tx, {
    actorId: session.id,
    sessionId: session.sessionId,
    requestId: requestIdFor(ctx.request),
    action: ctx.operationId,
    objectType: STEP_UP_OBJECT_TYPES[ctx.operationId] ?? 'admin_account',
    objectId: stepUpFailureObjectId(ctx.request),
    result: 'fail',
    errorCode,
    source: ctx.request.auditSource,
  });
}

export interface DeveloperStepUpContext {
  readonly database: Database | null;
  readonly config: Pick<
    AppConfig,
    | 'nodeEnv'
    | 'developerMfaKeyRing'
    | 'developerMfaKeyFile'
    | 'developerMfaKeyStatus'
    | 'loginCodePepper'
  >;
  readonly request: FastifyRequest;
  readonly operationId: string;
}

async function auditFailureOnlyAndThrow(
  ctx: DeveloperStepUpContext,
  session: NonNullable<FastifyRequest['adminSession']>,
  errorCode: 'UNAUTHENTICATED' | 'RATE_LIMITED' | 'VALIDATION_FAILED',
  appError: AppError,
): Promise<never> {
  const database = ctx.database;
  if (!database) throw appError;
  await database.transaction(async (tx) => {
    await auditStepUpFailure(tx, ctx, session, errorCode);
  });
  markFailureAuditRecorded(ctx.request);
  throw appError;
}

async function auditSourceFailureAndThrow(
  ctx: DeveloperStepUpContext,
  session: NonNullable<FastifyRequest['adminSession']>,
  errorCode: 'UNAUTHENTICATED' | 'VALIDATION_FAILED',
  appError: AppError,
): Promise<never> {
  const database = ctx.database;
  if (!database) throw appError;
  let blocked = false;
  let retryAfterSeconds = 0;
  await database.transaction(async (tx) => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      blocked = true;
      retryAfterSeconds = source.retryAfterSeconds;
      await auditStepUpFailure(tx, ctx, session, 'RATE_LIMITED');
      return;
    }
    await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
    await auditStepUpFailure(tx, ctx, session, errorCode);
  });
  markFailureAuditRecorded(ctx.request);
  if (blocked) throw authSourceRateLimitedError(retryAfterSeconds);
  throw appError;
}

/**
 * 开发者路由 preHandler 二次确认入口：
 *   - 非目标操作/非 strict 模式直接放行；
 *   - 目标操作校验 6 位头与账号当前有效会话/状态/绑定版本/密钥版本/锁定/时钟；
 *   - 失败先提交账号失败计数与失败审计再拒绝；成功原子消费时间步，不签发任何可转授票据。
 */
export async function enforceDeveloperStepUp(ctx: DeveloperStepUpContext): Promise<void> {
  const operationId = ctx.operationId;
  if (!REQUIRED_STEP_UP_SET.has(operationId)) {
    if (EXEMPT_SET.has(operationId)) return;
    const policy = ctx.request.routeOptions?.config as
      | { auditKind?: unknown }
      | undefined;
    if (
      WRITE_METHODS.has(ctx.request.method.toUpperCase()) ||
      policy?.auditKind === 'write'
    ) {
      throw new AppError('FORBIDDEN', '未分类开发者写操作禁止执行');
    }
    return;
  }
  if (!requiresVerifiedDeveloperSession(ctx.config)) return;
  const session = ctx.request.adminSession;
  if (!session) throw new AppError('UNAUTHENTICATED', '开发者账号或凭证无效');
  if (!ctx.database) throw new AppError('NOT_IMPLEMENTED', '数据库未配置');
  const keyRing = ctx.config.developerMfaKeyRing;
  if (!keyRing) {
    await auditFailureOnlyAndThrow(
      ctx,
      session,
      'UNAUTHENTICATED',
      new AppError('UNAUTHENTICATED', '开发者账号或凭证无效'),
    );
    return;
  }
  const rawTotp = ctx.request.headers[DEVELOPER_TOTP_HEADER.toLowerCase()];
  const parsedTotp = DeveloperTotpHeaderSchema.safeParse(rawTotp);
  if (!parsedTotp.success) {
    await auditSourceFailureAndThrow(
      ctx,
      session,
      'VALIDATION_FAILED',
      new AppError('VALIDATION_FAILED', '动态码格式错误'),
    );
    return;
  }
  const totpCode = parsedTotp.data;
  const database = ctx.database;
  const ring = keyRing!;

  type TxResult =
    | { readonly kind: 'ok' }
    | {
        readonly kind: 'failure';
        readonly errorCode: 'UNAUTHENTICATED' | 'RATE_LIMITED';
        readonly retryAfterSeconds?: number;
      };

  const result = await database.transaction(async (tx): Promise<TxResult> => {
    const source = await gateAuthSource(tx, { config: ctx.config, request: ctx.request });
    if (source.blocked) {
      await auditStepUpFailure(tx, ctx, session, 'RATE_LIMITED');
      return {
        kind: 'failure',
        errorCode: 'RATE_LIMITED',
        retryAfterSeconds: source.retryAfterSeconds,
      };
    }
    const account = await tx.query<{ id: string }>(
      "SELECT id FROM admin_account WHERE id = $1 AND status = 'active' FOR UPDATE",
      [session.id],
    );
    if (!account.rows[0]) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const touched = await touchSession(tx, {
      sessionId: session.sessionId,
      accountId: session.id,
      touch: false,
    });
    if (!touched.valid || touched.credentialVersion === undefined) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const state = await getMfaState(tx, session.id);
    if (
      !state ||
      state.totpEnabledAt === null ||
      state.totpSuspendedAt !== null ||
      state.totpSecretCiphertext === null ||
      state.totpBindingVersion === null ||
      state.totpKeyVersion === null ||
      state.credentialVersion !== touched.credentialVersion
    ) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const ciphertext = state.totpSecretCiphertext;
    const bindingVersion = state.totpBindingVersion;
    const keyVersion = state.totpKeyVersion;
    let keyVersions: number[];
    try {
      keyVersions = ring.keyVersions;
    } catch {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    if (!keyVersions.includes(keyVersion)) {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    if (state.lockedUntil !== null) {
      const lockedUntil = Date.parse(state.lockedUntil);
      if (Number.isFinite(lockedUntil) && lockedUntil > Date.now()) {
        await auditStepUpFailure(tx, ctx, session, 'RATE_LIMITED');
        return { kind: 'failure', errorCode: 'RATE_LIMITED' };
      }
    }
    let secret: string;
    try {
      secret = ring.decryptSecret(ciphertext, {
        accountId: session.id,
        version: bindingVersion,
      });
    } catch {
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const nowMs = Date.now();
    if (!Number.isFinite(nowMs) || nowMs <= 0) {
      throw new AppError('INTERNAL_ERROR', '服务器时间不可用');
    }
    const step = verifyStep(secret, totpCode, nowMs);
    if (step === null) {
      await recordMfaAccountFailure(tx, session.id);
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    const claimed = await claimTotpStep(tx, {
      accountId: session.id,
      expectedCredentialVersion: state.credentialVersion,
      step,
    });
    if (!claimed) {
      await recordMfaAccountFailure(tx, session.id);
      await recordAuthSourceFailure(tx, { config: ctx.config, request: ctx.request });
      await auditStepUpFailure(tx, ctx, session, 'UNAUTHENTICATED');
      return { kind: 'failure', errorCode: 'UNAUTHENTICATED' };
    }
    return { kind: 'ok' };
  });

  if (result.kind === 'failure') {
    markFailureAuditRecorded(ctx.request);
    if (result.errorCode === 'RATE_LIMITED') {
      throw authSourceRateLimitedError(result.retryAfterSeconds);
    }
    throw new AppError('UNAUTHENTICATED', '动态码无效');
  }
}

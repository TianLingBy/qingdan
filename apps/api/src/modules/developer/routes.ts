import {
  AdminAccountCreateInputSchema, AdminAccountStatusInputSchema, AppError,
  DEVELOPER_BUSINESS_ROUTES,
  DeveloperCustomerDirectoryQuerySchema, DeveloperCustomerEmployeeListQuerySchema,
  DeveloperCustomerEmployeeStatusInputSchema, DeveloperTenantStatusInputSchema,
  DeveloperCustomerNameInputSchema,
  DeveloperAccountPermissionsUpdateInputSchema,
  DeveloperEmployeeLoginRecordsQuerySchema,
  DeveloperEmployeeLoginStatusQuerySchema,
  DeveloperEmployeePasswordGrantInputSchema,
  DeveloperEmployeePasswordIssueInputSchema,
  DeveloperOverviewEmptyQuerySchema,
  DeveloperAuditQuerySchema,
  PageQuerySchema, ROUTES, etagOf, routesOfModule,
} from '@qingdan/contracts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { mountRoutes, type RouteHandlerContext } from '../../platform/http/route-mount.js';
import type { SmsSender } from '../../platform/sms/tencent.js';
import { auditDeveloper, createAdminAccount, listAdminAccounts, setAdminAccountStatus } from './accounts.js';
import { getAdminMe, loginAdmin, logoutAdmin, requireAdminScope, sendAdminCode } from './auth.js';
import {
  changeDeveloperPassword,
  developerPasswordLogin,
  developerPasswordLoginOptions,
} from './password-auth.js';
import { developerBusinessRead } from './business-read.js';
import { createCustomerAccount } from './customer-create.js';
import { renameCustomer, renameCustomerEmployee } from './customer-rename.js';
import { setCustomerEmployeeStatus } from './customer-employee-status.js';
import { CustomerEmployeeCreateInputSchema, createCustomerEmployee } from './customer-employee-create.js';
import { listCustomerEmployeeOptions } from './customer-employee-options.js';
import { listTenantDirectory, listTenantEmployees } from './customer-directory.js';
import { setTenantStatus, summarizeTenant } from './tenant-status.js';
import { readAccountPermissions, updateAccountPermissions } from './access.js';
import { listEmployeeLoginRecords, listEmployeeLoginStatuses } from './employee-login.js';
import {
  issueTemporaryEmployeePassword,
  setEmployeePasswordIssueGrant,
} from './employee-password.js';
import { getDeveloperOverview } from './overview.js';
import { listDeveloperAuditEvents } from './audit.js';
import {
  ackDeveloperMfa,
  cancelDeveloperMfa,
  getDeveloperMfaSecurityEvents,
  logoutAllDeveloperMfa,
  recoverDeveloperMfa,
  regenerateDeveloperMfa,
  setupDeveloperMfa,
  verifyDeveloperMfa,
} from './mfa-auth.js';
import {
  assertDeveloperStepUpRegistry,
  enforceDeveloperStepUp,
} from './mfa-step-up.js';

function validate<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '请求参数不合法', { issues: result.error.issues });
  return result.data;
}

function expectedVersion(raw?: string): number {
  if (!raw?.trim()) throw new AppError('PRECONDITION_REQUIRED');
  const match = /^"(\d+)"$/.exec(raw.trim());
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new AppError('VERSION_CONFLICT', 'If-Match 必须是强 ETag');
  return Number(match[1]);
}

// 保留原型的 phone 字段名，但不让明文手机号离开服务端。
function dto({ phoneMasked, ...account }: Awaited<ReturnType<typeof createAdminAccount>>) {
  return { ...account, phone: phoneMasked };
}

async function directory(ctx: RouteHandlerContext, action: 'read' | 'create' | 'update') {
  const db = ctx.app.database;
  if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者名册数据库未配置');
  const { id, sessionId } = await requireAdminScope(db, ctx.request, `api_integration.${action}`);
  return { db, actor: { accountId: id, sessionId, requestId: requestIdFor(ctx.request), source: ctx.request.auditSource } };
}

/**
 * 客户账号目录只认独立域，不借名册 read，也不从员工 principal 派生。
 * 授权解析走真实开发者会话（auth 插件已把 adminSession 挂到 request）。
 */
async function customerDirectory(ctx: RouteHandlerContext) {
  const db = ctx.app.database;
  if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
  const session = await requireAdminScope(db, ctx.request, 'developer_customer_accounts.read');
  return { db, session };
}

function auditCustomerRead(
  ctx: RouteHandlerContext,
  session: { id: string; sessionId: string },
  action: string,
  objectType: string,
  objectId: string | null,
  count: number,
) {
  const database = ctx.app.database!;
  // 成功审计沿用现有平台审计：记录开发者本人、目标（若有必要）与 requestId；
  // 不记录完整手机、搜索词或凭据。
  return database.transaction((tx) =>
    auditDeveloper(tx, {
      actorId: session.id,
      sessionId: session.sessionId,
      requestId: requestIdFor(ctx.request),
      source: ctx.request.auditSource,
      action,
      objectType,
      objectId: objectId ?? undefined,
      changes: { count },
    }),
  );
}

const NO_STORE_DEVELOPER_OPERATIONS = new Set([
  'developer_employee_login.status.list',
  'developer_employee_login.record.list',
  'developer_employee_password.grant.update',
  'developer_employee_password.employee.issue',
  'developer_overview.workbench.read',
  'developer_audit.event.list',
  'api_integration.admin_auth.password_login',
  'api_integration.admin_auth.password_change',
  'api_integration.admin_auth.mfa_setup',
  'api_integration.admin_auth.mfa_verify',
  'api_integration.admin_auth.mfa_recover',
  'api_integration.admin_auth.mfa_ack',
  'api_integration.admin_auth.mfa_cancel',
  'api_integration.admin_auth.mfa_regenerate',
  'api_integration.admin_auth.logout_all',
  'api_integration.admin_auth.security_events',
]);

export function registerDeveloperRoutes(app: FastifyInstance, options: {config: AppConfig; smsSender: SmsSender}): void {
  const database = app.database;
  const { config, smsSender } = options;
  const developerRoutes = routesOfModule(ROUTES, 'developer');
  assertDeveloperStepUpRegistry(developerRoutes);
  app.addHook('preHandler', async (request) => {
    const policy = request.routeOptions?.config as
      | { module?: string; operationId?: string }
      | undefined;
    if (policy?.module !== 'developer' || typeof policy.operationId !== 'string') return;
    await enforceDeveloperStepUp({
      database,
      config,
      request,
      operationId: policy.operationId,
    });
  });
  // 敏感读响应统一禁缓存（含同请求的 4xx/5xx 错误响应）；只作用于本阶段新增两条只读端点。
  app.addHook('onSend', async (request, reply, payload) => {
    const operationId = (
      request.routeOptions?.config as { operationId?: string } | undefined
    )?.operationId;
    if (operationId && NO_STORE_DEVELOPER_OPERATIONS.has(operationId)) {
      reply.header('Cache-Control', 'no-store');
      reply.header('Vary', 'Cookie');
    }
    return payload;
  });
  mountRoutes(app, {
    routes: developerRoutes,
    failureObjectTypes: {
      'api_integration.admin_auth.code': 'admin_login_code',
      'api_integration.admin_auth.login': 'admin_session',
      'api_integration.admin_auth.password_login': 'admin_session',
      'api_integration.admin_auth.password_change': 'admin_session',
      'api_integration.admin_auth.logout': 'admin_session',
      'api_integration.admin_auth.mfa_setup': 'admin_session',
      'api_integration.admin_auth.mfa_verify': 'admin_session',
      'api_integration.admin_auth.mfa_recover': 'admin_session',
      'api_integration.admin_auth.mfa_ack': 'admin_session',
      'api_integration.admin_auth.mfa_cancel': 'admin_session',
      'api_integration.admin_auth.mfa_regenerate': 'admin_session',
      'api_integration.admin_auth.logout_all': 'admin_session',
      'api_integration.admin_auth.security_events': 'admin_account',
      'api_integration.admin_account.list': 'admin_account',
      'api_integration.admin_account.create': 'admin_account',
      'api_integration.admin_account.update': 'admin_account',
      'developer_customer_accounts.directory.read': 'tenant',
      'developer_customer_accounts.employee.list': 'employee',
      'developer_customer_accounts.employee.status': 'employee',
      'developer_customer_accounts.employee.create': 'employee',
      'developer_customer_accounts.employee.options': 'tenant',
      'developer_tenants.customer.create': 'tenant',
      'developer_tenants.customer.status': 'tenant',
      'developer_tenants.customer.rename': 'tenant',
      'developer_customer_accounts.employee.rename': 'employee',
      'developer_access.account.permissions.read': 'admin_account',
      'developer_access.account.permissions.update': 'admin_account',
      'developer_employee_login.status.list': 'tenant',
      'developer_employee_login.record.list': 'employee',
      'developer_employee_password.grant.update': 'admin_account',
      'developer_employee_password.employee.issue': 'employee',
      'developer_overview.workbench.read': 'overview',
      'developer_audit.event.list': 'audit_log',
    },
    handlers: {
      // #605 / #612：11 条业务只读 / 选户端点共用一个入口，避免逐条复制权限与校验。
      ...Object.fromEntries(
        DEVELOPER_BUSINESS_ROUTES.map((route) => [route.operationId, developerBusinessRead]),
      ),
      'api_integration.admin_auth.code': ({ request, reply }) => sendAdminCode({ database, config, smsSender, request, reply }),
      'api_integration.admin_auth.login': ({ request, reply }) => loginAdmin({ database, config, request, reply }),
      'api_integration.admin_auth.password_options': () => developerPasswordLoginOptions(config),
      'api_integration.admin_auth.password_login': ({ request, reply }) =>
        developerPasswordLogin({ database, config, request, reply }),
      'api_integration.admin_auth.password_change': ({ request, reply }) =>
        changeDeveloperPassword({ database, config, request, reply }),
      'api_integration.admin_auth.me': ({ request }) => getAdminMe({ database, request }),
      'api_integration.admin_auth.logout': ({ request, reply }) => logoutAdmin({ database, config, request, reply }),
      'api_integration.admin_auth.mfa_setup': ({ request, reply }) =>
        setupDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.mfa_verify': ({ request, reply }) =>
        verifyDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.mfa_recover': ({ request, reply }) =>
        recoverDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.mfa_ack': ({ request, reply }) =>
        ackDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.mfa_cancel': ({ request, reply }) =>
        cancelDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.mfa_regenerate': ({ request, reply }) =>
        regenerateDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.logout_all': ({ request, reply }) =>
        logoutAllDeveloperMfa({ database, config, request, reply }),
      'api_integration.admin_auth.security_events': ({ request, reply }) =>
        getDeveloperMfaSecurityEvents({ database, config, request, reply }),
      'api_integration.admin_account.list': async (ctx) => {
        const { db, actor } = await directory(ctx, 'read');
        const query = validate(PageQuerySchema, ctx.request.query);
        const { items, nextCursor } = await listAdminAccounts(db, actor, query);
        return { items: items.map(dto), nextCursor };
      },
      'api_integration.admin_account.create': async (ctx) => {
        const { db, actor } = await directory(ctx, 'create');
        const row = await createAdminAccount(db, actor, validate(AdminAccountCreateInputSchema, ctx.request.body));
        ctx.reply.code(201).header('ETag', etagOf(row.version));
        return dto(row);
      },
      'api_integration.admin_account.update': async (ctx) => {
        const { db, actor } = await directory(ctx, 'update');
        const { id } = validate(z.object({ id: z.string().uuid() }), ctx.request.params);
        const version = expectedVersion(ctx.request.headers['if-match']);
        const { status } = validate(AdminAccountStatusInputSchema, ctx.request.body);
        const row = await setAdminAccountStatus(db, actor, id, status, version);
        ctx.reply.header('ETag', etagOf(row.version));
        return dto(row);
      },
      'developer_access.account.permissions.read': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者名册数据库未配置');
        const session = await requireAdminScope(db, ctx.request, 'developer_access.read');
        const { id } = validate(z.object({ id: z.string().uuid() }), ctx.request.params);
        const row = await readAccountPermissions(db, ctx.request, session, id);
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_access.account.permissions.update': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者名册数据库未配置');
        const session = await requireAdminScope(db, ctx.request, 'developer_access.update');
        const { id } = validate(z.object({ id: z.string().uuid() }), ctx.request.params);
        const version = expectedVersion(ctx.request.headers['if-match']);
        const body = validate(DeveloperAccountPermissionsUpdateInputSchema, ctx.request.body);
        const row = await updateAccountPermissions(
          ctx.app.tenantWriteDatabase,
          ctx.request,
          session,
          id,
          version,
          body,
        );
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_employee_login.status.list': async (ctx) => {
        ctx.reply.header('Cache-Control', 'no-store');
        ctx.reply.header('Vary', 'Cookie');
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId } = validate(
          z.object({ tenantId: z.string().uuid() }),
          ctx.request.params,
        );
        const query = validate(
          DeveloperEmployeeLoginStatusQuerySchema,
          ctx.request.query,
        );
        return listEmployeeLoginStatuses(db, ctx.request, tenantId, query);
      },
      'developer_employee_login.record.list': async (ctx) => {
        ctx.reply.header('Cache-Control', 'no-store');
        ctx.reply.header('Vary', 'Cookie');
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId, employeeId } = validate(
          z.object({ tenantId: z.string().uuid(), employeeId: z.string().uuid() }),
          ctx.request.params,
        );
        const query = validate(
          DeveloperEmployeeLoginRecordsQuerySchema,
          ctx.request.query,
        );
        return listEmployeeLoginRecords(db, ctx.request, tenantId, employeeId, query);
      },
      'developer_employee_password.grant.update': async (ctx) => {
        ctx.reply.header('Cache-Control', 'no-store');
        ctx.reply.header('Vary', 'Cookie');
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者名册数据库未配置');
        const session = await requireAdminScope(db, ctx.request, 'developer_employee_password.update');
        await requireAdminScope(db, ctx.request, 'developer_access.update');
        const { id } = validate(z.object({ id: z.string().uuid() }), ctx.request.params);
        const version = expectedVersion(ctx.request.headers['if-match']);
        const body = validate(DeveloperEmployeePasswordGrantInputSchema, ctx.request.body);
        const row = await setEmployeePasswordIssueGrant(
          ctx.app.tenantWriteDatabase,
          ctx.request,
          session,
          id,
          version,
          body.granted,
        );
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_employee_password.employee.issue': async (ctx) => {
        ctx.reply.header('Cache-Control', 'no-store');
        ctx.reply.header('Vary', 'Cookie');
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const session = await requireAdminScope(db, ctx.request, 'developer_employee_password.update');
        await requireAdminScope(db, ctx.request, 'developer_customer_accounts.read');
        const { tenantId, employeeId } = validate(
          z.object({ tenantId: z.string().uuid(), employeeId: z.string().uuid() }),
          ctx.request.params,
        );
        const version = expectedVersion(ctx.request.headers['if-match']);
        const body = validate(DeveloperEmployeePasswordIssueInputSchema, ctx.request.body);
        const row = await issueTemporaryEmployeePassword(db, ctx.request, {
          session,
          passwordLoginEnabled: config.employeePasswordLoginEnabled,
          tenantId,
          employeeId,
          expectedVersion: version,
          body: { confirm: body.confirm },
        });
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_overview.workbench.read': async (ctx) => {
        ctx.reply.header('Cache-Control', 'no-store');
        ctx.reply.header('Vary', 'Cookie');
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者名册数据库未配置');
        const session = await requireAdminScope(db, ctx.request, 'developer_overview.read');
        validate(DeveloperOverviewEmptyQuerySchema, ctx.request.query);
        return getDeveloperOverview(db, ctx.request, session);
      },
      'developer_audit.event.list': async (ctx) => {
        ctx.reply.header('Cache-Control', 'no-store');
        ctx.reply.header('Vary', 'Cookie');
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者名册数据库未配置');
        const session = await requireAdminScope(db, ctx.request, 'developer_audit.read');
        const query = validate(DeveloperAuditQuerySchema, ctx.request.query);
        return listDeveloperAuditEvents(db, ctx.request, session, query);
      },
      'developer_customer_accounts.directory.read': async (ctx) => {
        const { db, session } = await customerDirectory(ctx);
        const query = validate(DeveloperCustomerDirectoryQuerySchema, ctx.request.query);
        const page = await listTenantDirectory(db, query);
        await auditCustomerRead(ctx, session, 'developer_customer_accounts.directory.read', 'tenant', null, page.items.length);
        return page;
      },
      'developer_customer_accounts.employee.list': async (ctx) => {
        const { db, session } = await customerDirectory(ctx);
        const { tenantId } = validate(z.object({ tenantId: z.string().uuid() }), ctx.request.params);
        const query = validate(DeveloperCustomerEmployeeListQuerySchema, ctx.request.query);
        const page = await listTenantEmployees(db, tenantId, query);
        await auditCustomerRead(ctx, session, 'developer_customer_accounts.employee.list', 'employee', tenantId, page.items.length);
        return page;
      },
      'developer_customer_accounts.employee.status': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId, employeeId } = validate(
          z.object({ tenantId: z.string().uuid(), employeeId: z.string().uuid() }),
          ctx.request.params,
        );
        const version = expectedVersion(ctx.request.headers['if-match']);
        const { status } = validate(DeveloperCustomerEmployeeStatusInputSchema, ctx.request.body);
        const row = await setCustomerEmployeeStatus(db, ctx.request, { tenantId, employeeId, version }, { status });
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_customer_accounts.employee.options': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId } = validate(z.object({ tenantId: z.string().uuid() }), ctx.request.params);
        const { session, options } = await listCustomerEmployeeOptions(db, ctx.request, tenantId);
        await auditCustomerRead(
          ctx,
          session,
          'developer_customer_accounts.employee.options',
          'tenant',
          tenantId,
          options.companies.length + options.positions.length,
        );
        return options;
      },
      'developer_customer_accounts.employee.create': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId } = validate(z.object({ tenantId: z.string().uuid() }), ctx.request.params);
        const body = validate(CustomerEmployeeCreateInputSchema, ctx.request.body);
        const row = await createCustomerEmployee(db, ctx.request, tenantId, body);
        // 新记录返回真实版本与强 ETag，但创建本身不要求 If-Match。
        ctx.reply.code(201).header('ETag', etagOf(row.version));
        return row;
      },
      'developer_tenants.customer.create': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const row = await createCustomerAccount(
          db,
          ctx.app.tenantWriteDatabase,
          ctx.request,
          ctx.request.body as never,
        );
        ctx.reply.code(201).header('ETag', etagOf(row.version));
        return row;
      },
      'developer_customer_accounts.tenant.summary': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId } = validate(z.object({ tenantId: z.string().uuid() }), ctx.request.params);
        return summarizeTenant(db, ctx.request, tenantId);
      },
      'developer_tenants.customer.status': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId } = validate(z.object({ tenantId: z.string().uuid() }), ctx.request.params);
        const version = expectedVersion(ctx.request.headers['if-match']);
        const { status } = validate(DeveloperTenantStatusInputSchema, ctx.request.body);
        const row = await setTenantStatus(db, ctx.app.tenantWriteDatabase, ctx.request, tenantId, version, { status });
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_tenants.customer.rename': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId } = validate(z.object({ tenantId: z.string().uuid() }), ctx.request.params);
        const version = expectedVersion(ctx.request.headers['if-match']);
        const body = validate(DeveloperCustomerNameInputSchema, ctx.request.body);
        const row = await renameCustomer(db, ctx.app.tenantWriteDatabase, ctx.request, tenantId, version, body);
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
      'developer_customer_accounts.employee.rename': async (ctx) => {
        const db = ctx.app.database;
        if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者客户账号数据库未配置');
        const { tenantId, employeeId } = validate(
          z.object({ tenantId: z.string().uuid(), employeeId: z.string().uuid() }),
          ctx.request.params,
        );
        const version = expectedVersion(ctx.request.headers['if-match']);
        const body = validate(DeveloperCustomerNameInputSchema, ctx.request.body);
        const row = await renameCustomerEmployee(
          db,
          ctx.app.tenantWriteDatabase,
          ctx.request,
          tenantId,
          employeeId,
          version,
          body,
        );
        ctx.reply.header('ETag', etagOf(row.version));
        return row;
      },
    },
  });
}

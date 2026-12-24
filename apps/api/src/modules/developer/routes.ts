import {
  AdminAccountCreateInputSchema, AdminAccountStatusInputSchema, AppError,
  DEVELOPER_BUSINESS_ROUTES,
  DeveloperCustomerDirectoryQuerySchema, DeveloperCustomerEmployeeListQuerySchema,
  DeveloperCustomerEmployeeStatusInputSchema, DeveloperTenantStatusInputSchema,
  DeveloperCustomerNameInputSchema,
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

export function registerDeveloperRoutes(app: FastifyInstance, options: {config: AppConfig; smsSender: SmsSender}): void {
  const database = app.database;
  const { config, smsSender } = options;
  mountRoutes(app, {
    routes: routesOfModule(ROUTES, 'developer'),
    failureObjectTypes: {
      'api_integration.admin_auth.code': 'admin_login_code',
      'api_integration.admin_auth.login': 'admin_session',
      'api_integration.admin_auth.password_login': 'admin_session',
      'api_integration.admin_auth.password_change': 'admin_session',
      'api_integration.admin_auth.logout': 'admin_session',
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

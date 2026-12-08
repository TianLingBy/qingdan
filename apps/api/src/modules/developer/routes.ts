import {
  AdminAccountCreateInputSchema, AdminAccountStatusInputSchema, AppError, PageQuerySchema,
  ROUTES, etagOf, routesOfModule,
} from '@qingdan/contracts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config.js';
import { requestIdFor } from '../../platform/http/request-id.js';
import { mountRoutes, type RouteHandlerContext } from '../../platform/http/route-mount.js';
import type { SmsSender } from '../../platform/sms/tencent.js';
import { createAdminAccount, listAdminAccounts, setAdminAccountStatus } from './accounts.js';
import { getAdminMe, loginAdmin, logoutAdmin, requireAdminScope, sendAdminCode } from './auth.js';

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

export function registerDeveloperRoutes(app: FastifyInstance, options: {config: AppConfig; smsSender: SmsSender}): void {
  const database = app.database;
  const { config, smsSender } = options;
  mountRoutes(app, {
    routes: routesOfModule(ROUTES, 'developer'),
    failureObjectTypes: {
      'api_integration.admin_auth.code': 'admin_login_code',
      'api_integration.admin_auth.login': 'admin_session',
      'api_integration.admin_auth.logout': 'admin_session',
      'api_integration.admin_account.list': 'admin_account',
      'api_integration.admin_account.create': 'admin_account',
      'api_integration.admin_account.update': 'admin_account',
    },
    handlers: {
      'api_integration.admin_auth.code': ({ request, reply }) => sendAdminCode({ database, config, smsSender, request, reply }),
      'api_integration.admin_auth.login': ({ request, reply }) => loginAdmin({ database, config, request, reply }),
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
    },
  });
}

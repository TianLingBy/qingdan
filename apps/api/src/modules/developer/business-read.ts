// #605 / #612：唯一开发者主账号的业务只读 HTTP 入口。
//
// 边界（别在这里顺手扩大）：
// - 只认 `request.adminSession`（开发者的独立 Cookie，auth 插件已验），不碰员工 principal，
//   也不复用任何既有员工 scope/grant；
// - 只走 `app.tenantWriteDatabase`（qingdan_tenant_writer），未配置直接 501，绝不回退主连接；
// - 唯一 SQL 入口 `developer_read_dispatch(...)`：它自己按会话重新验权，并在同一事务里写
//   成功/失败审计，所以拒绝 envelope 必须在事务**提交后**再抛错，否则把审计回滚掉；
// - 请求 / 响应一律用契约里的 Zod 解析；多一个 query/body 字段、响应多一个字段都拒绝；
// - 数据库/契约错误只回统一 500，不把 SQL 或 schema 的细节带给客户端。
import { AppError } from '@qingdan/contracts';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { markFailureAuditRecorded } from '../../platform/audit/writer.js';
import type { RouteHandler } from '../../platform/http/route-mount.js';
import { requestIdFor } from '../../platform/http/request-id.js';

const OPERATION_PREFIX = 'developer_business.';
const DEFAULT_LIMIT = 50;

/**
 * 固定 SQL helper `developer_business_read` 仍按老的连字符 op 投影（内部参数保持）。
 * 对外 operationId 已改成仓库既有的点分命名，让 x-mcp-tool 只含 [a-z0-9_]；
 * 这里是两套名字的唯一映射点，HTTP 路径与 SQL 都不变。
 */
const SQL_BUSINESS_OP: Readonly<Record<string, string>> = {
  'developer_business.sales.list': 'sales-list',
  'developer_business.sales.detail': 'sales-detail',
  'developer_business.purchase.list': 'purchase-list',
  'developer_business.purchase.detail': 'purchase-detail',
  'developer_business.batches.list': 'batches-list',
  'developer_business.batches.detail': 'batches-detail',
};

/** `developer_read_dispatch` 的唯一合法输出；多字段、未知 code 都按内部错误处理。 */
const EnvelopeSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.unknown() }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(['FORBIDDEN', 'NOT_FOUND']) }).strict(),
]);

const EmptyInputSchema = z.object({}).strict();
const IdParamsSchema = z.object({ id: z.string().uuid() }).strict();
const UuidSchema = z.string().uuid();

/**
 * 契约 schema 已经 `.strict()`；这里再收紧一次，避免以后有人把某个 schema 改成默认
 * 「静默丢弃未知字段」的 ZodObject 时，入口跟着放宽。
 */
function strictSchema(schema: z.ZodTypeAny | undefined): z.ZodTypeAny {
  const base = schema ?? EmptyInputSchema;
  const candidate = base as z.ZodTypeAny & { strict?: () => z.ZodTypeAny };
  return typeof candidate.strict === 'function' ? candidate.strict() : base;
}

function parseInput(
  schema: z.ZodTypeAny | undefined,
  raw: unknown,
  field: string,
): Record<string, unknown> {
  const parsed = strictSchema(schema).safeParse(raw ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', `${field}不合法`);
  return parsed.data as Record<string, unknown>;
}

/** 显式要 csv / html 等非 JSON 表示时不返回业务数据。缺失或 `*\\/*` 视为可接受。 */
function acceptsJson(accept: string): boolean {
  const ranges = accept
    .split(',')
    .map((part) => part.split(';')[0]?.trim().toLowerCase() ?? '')
    .filter(Boolean);
  if (ranges.length === 0) return true;
  return ranges.every(
    (range) =>
      range === '*/*' ||
      range === 'application/*' ||
      range === 'application/json' ||
      range.endsWith('+json'),
  );
}

function assertRequestAllowed(request: FastifyRequest, routeMethod: string): void {
  // Fastify 默认给每条 GET 自动补 HEAD；它绝不是契约批准的方法。
  if (request.method !== routeMethod) throw new AppError('NOT_FOUND', '路由不存在');
  const accept = request.headers.accept;
  if (typeof accept === 'string' && accept.trim() !== '' && !acceptsJson(accept)) {
    throw new AppError('VALIDATION_FAILED', '仅支持 JSON 响应');
  }
}

function uuidOrNull(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (!UuidSchema.safeParse(value).success) throw new AppError('VALIDATION_FAILED', `${field}不合法`);
  return value as string;
}

/**
 * 11 条开发者业务路由共用的 handler。
 *
 * op 由契约 operationId 去掉 `developer_business.` 前缀得到；选户/选公司/清除与六类读取
 * 都由同一个 SQL 入口完成，HTTP 层不自己拼业务查询，也不自己写审计。
 */
export const developerBusinessRead: RouteHandler = async (ctx) => {
  const { request, reply, route } = ctx;
  reply.header('Cache-Control', 'no-store');
  reply.header('Vary', 'Cookie');

  assertRequestAllowed(request, route.method);

  const session = request.adminSession;
  if (!session) throw new AppError('UNAUTHENTICATED');

  const db = ctx.app.tenantWriteDatabase;
  if (!db) throw new AppError('NOT_IMPLEMENTED', '开发者业务只读数据库未配置');

  const op =
    SQL_BUSINESS_OP[route.operationId] ??
    (route.operationId.startsWith(OPERATION_PREFIX)
      ? route.operationId.slice(OPERATION_PREFIX.length)
      : '');
  if (!op) throw new AppError('INTERNAL_ERROR');

  // GET 只收 query、POST 只收 body；另一侧按「空对象 + strict」解析，任何多余参数都拒绝。
  const body = parseInput(route.request?.body, request.body, '请求体');
  const query = parseInput(route.request?.query, request.query, '查询参数');
  const input = { ...query, ...body };

  const isDetail = op.endsWith('-detail');
  const isList = op.endsWith('-list');
  const params = isDetail ? parseInput(IdParamsSchema, request.params, '路径参数') : {};

  const tenantId = uuidOrNull(input.tenantId, 'tenantId');
  const companyId = uuidOrNull(input.companyId, 'companyId');
  const selectionId = uuidOrNull(input.selectionId, 'selectionId');
  const id = isDetail ? uuidOrNull(params.id, 'id') : null;
  const after = uuidOrNull(input.after, 'after');
  const limit =
    isList && input.limit === undefined ? DEFAULT_LIMIT : isList ? Number(input.limit) : null;

  // 事务内解析响应：输出与契约不符时抛错，让事务回滚（失败审计另由路由层补）。
  const outcome = await db.transaction(async (tx) => {
    const { rows } = await tx.query<{ envelope: unknown }>(
      `SELECT public.developer_read_dispatch(
         $1::uuid, $2::uuid, $3::text, $4::uuid, $5::uuid, $6::uuid,
         $7::uuid, $8::uuid, $9::int, $10::text, $11::text
       ) AS envelope`,
      [
        session.id,
        session.sessionId,
        op,
        tenantId,
        companyId,
        selectionId,
        id,
        after,
        limit,
        requestIdFor(request),
        request.auditSource,
      ],
    );
    const envelope = EnvelopeSchema.safeParse(rows[0]?.envelope);
    if (!envelope.success) throw new AppError('INTERNAL_ERROR');
    if (!envelope.data.ok) return envelope.data;

    const schema = route.response?.schema;
    if (!schema) throw new AppError('INTERNAL_ERROR');
    const data = strictSchema(schema).safeParse(envelope.data.data);
    if (!data.success) throw new AppError('INTERNAL_ERROR');
    return { ok: true as const, data: data.data };
  });

  // SQL 已提交拒绝审计（envelope 路径不抛错），这里只负责把它翻成统一错误；
  // 标记后路由层不再补一条 fail，避免同一次拒绝落两条。
  if (!outcome.ok) {
    markFailureAuditRecorded(request);
    throw new AppError(
      outcome.code,
      outcome.code === 'FORBIDDEN' ? '无权读取该业务数据' : '资源不存在',
    );
  }
  return outcome.data;
};

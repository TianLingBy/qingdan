import type { FastifyRequest, FastifyServerOptions } from 'fastify';

/**
 * 开发者业务只读端点（#605/#612）的入站日志脱敏。
 *
 * Fastify 默认把 `req.url` 原样写进 "incoming request"，其中带 selectionId、keyword
 * 等用户输入，被拒的请求也会先落一条日志。这里只保留方法与已知端点形状（详情 id 与
 * 未匹配子路径都折叠），其它模块的 URL 保持原样（含查询串），不改变现有日志口径。
 */
const BUSINESS_PREFIX = '/api/v1/developer/business';

const BUSINESS_ENDPOINTS: Readonly<Record<string, string>> = {
  tenants: 'GET',
  tenant: 'POST',
  companies: 'GET',
  company: 'POST',
  clear: 'POST',
  sales: 'GET',
  purchase: 'GET',
  batches: 'GET',
};

const DETAIL_ENDPOINTS = new Set(['sales', 'purchase', 'batches']);

/** 未匹配的路由、错误方法、超出已知形状的路径统一折叠，绝不回填用户输入。 */
const UNMATCHED = `${BUSINESS_PREFIX}/:unmatched`;

function businessLogPath(method: string, path: string): string {
  const match = /^\/([a-z]+)(?:\/([^/]+))?$/.exec(path.slice(BUSINESS_PREFIX.length));
  if (!match) return UNMATCHED;
  const [, name = '', id] = match;
  if (BUSINESS_ENDPOINTS[name] !== method) return UNMATCHED;
  if (id === undefined) return `${BUSINESS_PREFIX}/${name}`;
  return DETAIL_ENDPOINTS.has(name) ? `${BUSINESS_PREFIX}/${name}/:id` : UNMATCHED;
}

/** 只处理开发者业务前缀；其它 URL 原样返回。 */
export function loggableRequestUrl(method: string, url: string): string {
  const queryAt = url.indexOf('?');
  const path = queryAt < 0 ? url : url.slice(0, queryAt);
  if (path !== BUSINESS_PREFIX && !path.startsWith(`${BUSINESS_PREFIX}/`)) return url;
  return businessLogPath(method.toUpperCase(), path);
}

/** 字段与 Fastify 5 默认 req serializer 对齐，只替换 url。 */
function requestLogFields(request: FastifyRequest) {
  return {
    method: request.method,
    url: loggableRequestUrl(request.method, request.url),
    version: request.headers['accept-version'] as string | undefined,
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}

type LoggerOptions = NonNullable<FastifyServerOptions['logger']>;

/**
 * 把脱敏 serializer 合并进 logger 选项：`false` 保持关闭，传入的 stream / level 原样保留。
 * 显式传入的 `serializers.req` 会被替换——日志脱敏不能由调用方关掉。
 */
export function safeRequestLogger(logger: LoggerOptions): LoggerOptions {
  if (logger === false) return false;
  if (logger === true) return { serializers: { req: requestLogFields } };
  return { ...logger, serializers: { ...logger.serializers, req: requestLogFields } };
}

import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerModules } from './modules/index.js';
import { resolveAdminSession } from './modules/developer/auth.js';
import { registerAuthPlugin } from './platform/auth/plugin.js';
import { loadConfig, type AppConfig } from './platform/config.js';
import type { Database } from './platform/db/client.js';
import { assertSchemaReady } from './platform/db/schema-guard.js';
import { registerAuditContext } from './platform/http/audit-context.js';
import { registerErrorHandling } from './platform/http/errors.js';
import { registerSecurityHeaders } from './platform/http/headers.js';
import { safeRequestLogger } from './platform/http/request-log.js';
import { registerRequestId } from './platform/http/request-id.js';
import {
  createTencentSmsSender,
  unconfiguredSmsSender,
  type SmsSender,
} from './platform/sms/tencent.js';

/**
 * 组装 Fastify 实例（不监听端口，便于 `app.inject` 测试）。
 *
 * 可注入：config / 数据库 / 版本 / 日志 / requestId 生成器。生产由 `main.ts` 调；
 * 测试注入 `testConfig()` + 可选 PGlite 数据库。骨架阶段端点全是 501，没有数据库也能起。
 */

export const APP_VERSION = '0.0.0';

declare module 'fastify' {
  interface FastifyInstance {
    /** 注入的数据库句柄；未配置 `DATABASE_URL` 时为 null。 */
    database: Database | null;
    /** 可选整户专用写池（qingdan_tenant_writer）；null = 整户写不可用，不回退主连接。 */
    tenantWriteDatabase: Database | null;
  }
}

export interface BuildAppOptions {
  readonly config?: AppConfig;
  readonly database?: Database | null;
  readonly tenantWriteDatabase?: Database | null;
  readonly version?: string;
  /** false 关闭日志；不传则按 config.nodeEnv / config.logLevel 决定。 */
  readonly logger?: FastifyServerOptions['logger'];
  /** 测试注入固定 request id。 */
  readonly requestIdFactory?: () => string;
  /** 测试注入假短信发送器；不传则按 config.sms 建腾讯云实现（未配置时为明确报错的占位）。 */
  readonly smsSender?: SmsSender;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const config = options.config ?? loadConfig();
  const logger = safeRequestLogger(
    options.logger ?? (config.nodeEnv === 'test' ? false : { level: config.logLevel }),
  );

  // 默认不信任代理头：`request.ip` 必须是真实连接地址，否则 ip_allowlist 可被 XFF 伪造绕过。
  // 显式给出可变 `string[]` 类型，避免 Fastify 的 readonly 数组重载推断出 http2 实例。
  const trustProxy: boolean | string[] = Array.isArray(config.trustProxy)
    ? ([...config.trustProxy] as string[])
    : (config.trustProxy as boolean);

  const app = Fastify({
    logger,
    bodyLimit: 1024 * 1024,
    trustProxy,
  });

  const database = options.database ?? null;
  app.decorate('database', database);
  app.decorate('tenantWriteDatabase', options.tenantWriteDatabase ?? null);

  // 有库才检查：骨架阶段允许无 DATABASE_URL 起服务。
  // 启动期就卡住「库落后于代码」，别让用户在业务路径上撞 500。
  if (database) {
    app.addHook('onReady', async () => {
      await assertSchemaReady(database);
    });
  }

  registerRequestId(app, options.requestIdFactory ? { factory: options.requestIdFactory } : {});
  registerAuditContext(app);
  registerAuthPlugin(app, {
    config,
    resolveAdminSession: (database, request, authConfig) =>
      resolveAdminSession(database, request, authConfig),
  });
  registerSecurityHeaders(app);
  registerErrorHandling(app);
  const smsSender: SmsSender =
    options.smsSender ??
    (config.sms ? createTencentSmsSender(config.sms) : unconfiguredSmsSender);
  registerModules(app, {
    version: options.version ?? APP_VERSION,
    config,
    smsSender,
  });

  return app;
}

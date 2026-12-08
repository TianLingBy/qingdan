import { buildApp } from './app.js';
import {
  startAdminLoginCodeRetention,
  type AdminLoginCodeRetention,
} from './modules/developer/retention.js';
import { assertPaymentModeOnStartup } from './modules/payment/services/payment-mode.js';
import { ConfigError, loadConfig } from './platform/config.js';
import { createPgDatabase } from './platform/db/client.js';

/**
 * 进程入口：读配置 → 建数据库（可选）→ buildApp → listen → 优雅退出。
 *
 * 配置错误直接 fail-fast（退出码 1），不做「缺配置也能起」的兜底。
 */

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
    // 支付模式自检（#561）：生产环境漏配 QINGDAN_PAYMENT_MODE 时默认 mock，
    // 而 mock 确认端点匿名可写收款；必须在 listen 之前失败，不能等运维点支付才发现。
    assertPaymentModeOnStartup();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[api] 启动失败：${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const pg = config.databaseUrl ? createPgDatabase(config.databaseUrl) : undefined;
  const writer = config.developerTenantWriteDatabaseUrl
    ? createPgDatabase(config.developerTenantWriteDatabaseUrl)
    : undefined;
  if (!pg) {
    console.warn('[api] 未配置 DATABASE_URL：骨架端点可访问，但业务与迁移不可用');
  }
  if (!writer) console.warn('[api] 未配置 DEVELOPER_TENANT_WRITE_DATABASE_URL：整户写不可用');

  const app = buildApp({ config, database: pg?.database ?? null, tenantWriteDatabase: writer?.database ?? null });
  // 定时清理只在有数据库且启动成功后建立；没有数据库不建定时器。
  let retention: AdminLoginCodeRetention | null = null;
  const close = async (signal: string): Promise<void> => {
    app.log.info({ signal }, '收到退出信号，优雅关闭');
    // 先停止新任务并等在途清理结束，再关应用与数据库。
    await retention?.stop();
    await app.close();
    await pg?.database.close();
    await writer?.database.close();
  };

  process.once('SIGINT', () => void close('SIGINT'));
  process.once('SIGTERM', () => void close('SIGTERM'));

  try {
    await app.listen({ port: config.port, host: config.host });
    if (pg) retention = startAdminLoginCodeRetention({ database: pg.database, log: app.log });
  } catch (error) {
    app.log.error(error, 'API 启动失败');
    await pg?.database.close();
    await writer?.database.close();
    process.exitCode = 1;
  }
}

await main();

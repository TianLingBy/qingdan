import type { Database, SqlClient } from '../../platform/db/client.js';

/**
 * 删除满 24 小时（含恰好 24 小时）的开发者短信验证码记录，返回删除行数。
 *
 * 截止时间由数据库时钟在函数内比较 created_at 得出，本入口不接受任何参数：
 * 调用方（小时调度）无法提前、延后或选择删除哪些记录。重复运行无副作用。
 * 只覆盖 admin_login_code；不改 admin_session、员工 login_code 与管理员名册。
 */
export async function purgeAdminLoginCodes(db: SqlClient): Promise<number> {
  const { rows } = await db.query<{ purged: number }>('SELECT admin_login_code_purge() AS purged');
  return rows[0]!.purged;
}

const HOUR_MS = 60 * 60 * 1000;
const RETENTION_LOG_MESSAGE = '开发者验证码记录清理完成';
const RETENTION_LOG_FAILURE = '开发者验证码记录清理失败，下一周期重试';

/** 只依赖 Fastify 日志的两条方法，便于测试注入。 */
export interface RetentionLog {
  info(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface AdminLoginCodeRetentionOptions {
  database: Database;
  log: RetentionLog;
  /** 默认 1 小时；测试用假时钟推进。 */
  intervalMs?: number;
  /** 默认 B1 的清理入口；测试注入可控实现。 */
  purge?: (db: Database) => Promise<number>;
}

export interface AdminLoginCodeRetention {
  /** 停止新任务；若有执行中的清理，等它结束。定时器已 unref，不拖住进程退出。 */
  stop(): Promise<void>;
}

/**
 * 真实进程的小时调度：启动时先补清一次，之后每小时一次。
 * 无数据库或启动失败时不调用本函数（见 main.ts），因此不会建定时器。
 * 同一进程不重入：上一次未结束时跳过本周期；失败只记录不含手机号/IP/验证码的错误并在下一周期重试。
 */
export function startAdminLoginCodeRetention({
  database,
  log,
  intervalMs = HOUR_MS,
  purge = purgeAdminLoginCodes,
}: AdminLoginCodeRetentionOptions): AdminLoginCodeRetention {
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  const run = (trigger: 'startup' | 'interval'): void => {
    if (stopped || inFlight) return;
    inFlight = (async () => {
      try {
        const purged = await purge(database);
        log.info({ purged, trigger }, RETENTION_LOG_MESSAGE);
      } catch {
        // 只写固定失败文案与触发阶段；不写外部 error.code/message/stack（可能夹带号码/IP/验证码/连接串）。
        log.error({ trigger }, RETENTION_LOG_FAILURE);
      } finally {
        inFlight = null;
      }
    })();
  };
  run('startup');
  const timer = setInterval(() => run('interval'), intervalMs);
  timer.unref();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}

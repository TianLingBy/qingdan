import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../platform/db/client.js';
import { startAdminLoginCodeRetention } from './retention.js';

/** 假时钟 + 可控清理函数：验证真实入口的小时调度行为（不是只测工具函数）。 */
describe('admin_login_code 清理调度', () => {
  const database = {} as Database;
  let log: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T00:00:00Z'));
    log = { info: vi.fn(), error: vi.fn() };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('启动成功即补清一次，未满 1 小时不误跑，到点再执行', async () => {
    const purge = vi.fn().mockResolvedValue(3);
    const retention = startAdminLoginCodeRetention({ database, log, purge });
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith(database);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.info).toHaveBeenCalledWith({ purged: 3, trigger: 'startup' }, expect.any(String));

    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    expect(purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(purge).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(purge).toHaveBeenCalledTimes(3);
    expect(log.info).toHaveBeenCalledWith({ purged: 3, trigger: 'interval' }, expect.any(String));
    await retention.stop();
  });

  it('失败只记录固定文案与触发阶段：自定义大写码及异常里的合成号码/IP/验证码/连接串均不得出现，并在下一周期重试成功', async () => {
    const leaky = Object.assign(
      new Error('连接 postgres://app:secret@10.1.2.3:5432/qingdan_developer_ci 手机号 13900000300 验证码 654321'),
      { code: 'LEAK13900000300X' },
    );
    const purge = vi.fn().mockRejectedValueOnce(leaky).mockResolvedValue(1);
    const retention = startAdminLoginCodeRetention({ database, log, purge });
    expect(purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith({ trigger: 'startup' }, expect.any(String));
    const payload = JSON.stringify(log.error.mock.calls[0]);
    for (const forbidden of ['LEAK13900000300X', '13900000300', '10.1.2.3', '654321', 'postgres://', 'secret']) {
      expect(payload).not.toContain(forbidden);
    }
    expect(log.info).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(purge).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith({ purged: 1, trigger: 'interval' }, expect.any(String));
    await retention.stop();
  });

  it('PG 错误码也不透传（避免用外部码值当白名单）', async () => {
    const purge = vi.fn().mockRejectedValue(Object.assign(new Error('statement timeout 手机号 13900000301'), { code: '57P01' }));
    const retention = startAdminLoginCodeRetention({ database, log, purge });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledWith({ trigger: 'startup' }, expect.any(String));
    expect(JSON.stringify(log.error.mock.calls[0])).not.toContain('57P01');
    expect(JSON.stringify(log.error.mock.calls[0])).not.toContain('13900000301');
    await retention.stop();
  });

  it('在途清理未结束时不重入，结束后下一周期继续', async () => {
    let release!: (n: number) => void;
    const purge = vi
      .fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => (release = resolve)))
      .mockResolvedValue(0);
    const retention = startAdminLoginCodeRetention({ database, log, purge });
    expect(purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(purge).toHaveBeenCalledTimes(1); // 在途，跳过本周期
    release(5);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.info).toHaveBeenCalledWith({ purged: 5, trigger: 'startup' }, expect.any(String));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(purge).toHaveBeenCalledTimes(2);
    await retention.stop();
  });

  it('关闭后不再调度，且关闭会等在途清理结束（不拖住进程）', async () => {
    let release!: (n: number) => void;
    let finished = false;
    const purge = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            release = (n) => {
              finished = true;
              resolve(n);
            };
          }),
      )
      .mockResolvedValue(0);
    const retention = startAdminLoginCodeRetention({ database, log, purge });
    let stopped = false;
    const stopping = retention.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false); // 在途未结束，关闭等待
    release(4);
    await stopping;
    expect(finished).toBe(true);
    expect(vi.getTimerCount()).toBe(0); // 定时器已清除，不阻碍进程退出
    await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('真实入口接线：listen 成功后启动调度，关闭顺序为停调度 → 关应用 → 关数据库', () => {
    const source = readFileSync(new URL('../../main.ts', import.meta.url), 'utf8');
    const listen = source.indexOf('await app.listen(');
    const start = source.indexOf('startAdminLoginCodeRetention(');
    expect(listen).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(listen); // 启动失败不建定时器
    expect(source).toContain('if (pg)');
    const stop = source.indexOf('retention?.stop()');
    const closeApp = source.indexOf('await app.close()');
    const closeDb = source.indexOf('database.close()');
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(closeApp);
    expect(closeApp).toBeLessThan(closeDb);
    const retentionSource = readFileSync(new URL('./retention.ts', import.meta.url), 'utf8');
    expect(retentionSource).toContain('timer.unref()');
  });
});

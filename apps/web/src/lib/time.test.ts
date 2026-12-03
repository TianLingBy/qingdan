import { describe, expect, it } from 'vitest';
import { formatLocalDateTime } from './time';

describe('formatLocalDateTime', () => {
  it('画的是本地墙钟时间，不是 UTC 串切片', () => {
    const iso = '2026-11-18T02:30:05.000Z';
    const at = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    const expected = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;

    expect(formatLocalDateTime(iso)).toBe(expected);
    expect(formatLocalDateTime(iso)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('跨日边界按本地时区走（不再把 UTC 的 23:30 当成当天）', () => {
    // 东八区：UTC 2026-11-17T20:00Z 是本地 11-18 04:00；西五区：本地 11-17 15:00。
    // 两种时区下都必须等于 `new Date(iso)` 的本地字段，不能等于 iso 的字面前 10 位。
    const iso = '2026-11-17T20:00:00.000Z';
    const at = new Date(iso);
    expect(formatLocalDateTime(iso).slice(0, 10)).toBe(
      `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`,
    );
  });

  it('解析不了就原样返回，不画 NaN', () => {
    expect(formatLocalDateTime('not-a-date')).toBe('not-a-date');
  });
});

import { describe, expect, it } from 'vitest';
import {
  formatShanghaiDate,
  formatShanghaiDateTime,
  formatShanghaiDateTimeMinute,
  todayShanghaiDate,
} from './date';

describe('Asia/Shanghai 日期时间格式化（F8）', () => {
  it('将 UTC ISO 正确转换到东八区日期与时间（含跨零点与午夜 00 点）', () => {
    expect(formatShanghaiDateTime('2026-11-10T09:30:00.000Z')).toBe('2026-11-10 17:30:00');
    expect(formatShanghaiDateTimeMinute('2026-11-10T09:30:00.000Z')).toBe('2026-11-10 17:30');
    expect(formatShanghaiDateTimeMinute('2026-11-10T16:00:00.000Z')).toBe('2026-11-11 00:00');
    expect(formatShanghaiDateTime('2026-11-10T16:00:00.000Z')).toBe('2026-11-11 00:00:00');
    expect(formatShanghaiDateTime('2026-11-10T23:30:00.000Z')).toBe('2026-11-11 07:30:00');

    expect(formatShanghaiDate('2026-11-10T16:00:00.000Z')).toBe('2026-11-11');
    expect(formatShanghaiDate('2026-11-10T23:30:00.000Z')).toBe('2026-11-11');
    expect(todayShanghaiDate(new Date('2026-11-10T23:30:00.000Z'))).toBe('2026-11-11');
  });

  it('非法时间字符串原样兜底返回，不输出 Invalid Date', () => {
    expect(formatShanghaiDateTime('not-a-date')).toBe('not-a-date');
    expect(formatShanghaiDate('not-a-date')).toBe('not-a-date');
  });
});

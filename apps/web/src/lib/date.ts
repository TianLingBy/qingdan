/**
 * 东八区（Asia/Shanghai）日期与时间格式化工具。
 *
 * 服务端统一返回 UTC ISO 字符串，前端禁止直接 `.slice(0, 10)` / `.slice(0, 19)`
 * 或 `new Date().toISOString().slice(0, 10)`，否则会把 UTC 当本地时间展示（早 8 小时）。
 */

const shanghaiDateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const shanghaiDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function partsMap(
  formatter: Intl.DateTimeFormat,
  date: Date,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

/** 将 UTC ISO 或 Date 格式化为东八区 `YYYY-MM-DD HH:mm:ss`。 */
export function formatShanghaiDateTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
  const parts = partsMap(shanghaiDateTimeFormatter, date);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** 将 UTC ISO 或 Date 格式化为东八区 `YYYY-MM-DD HH:mm`（不带秒的详情时间）。 */
export function formatShanghaiDateTimeMinute(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
  const parts = partsMap(shanghaiDateTimeFormatter, date);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** 将 UTC ISO 或 Date 格式化为东八区 `MM-DD HH:mm`（稿子表格的紧凑时间列）。 */
export function formatShanghaiMonthDayTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
  const parts = partsMap(shanghaiDateTimeFormatter, date);
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** 将 UTC ISO 或 Date 格式化为东八区 `YYYY-MM-DD`。 */
export function formatShanghaiDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
  const parts = partsMap(shanghaiDateFormatter, date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** 返回东八区今日日期 `YYYY-MM-DD`。 */
export function todayShanghaiDate(now: Date = new Date()): string {
  return formatShanghaiDate(now);
}

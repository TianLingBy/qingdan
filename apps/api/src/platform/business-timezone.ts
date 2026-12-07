export function businessTimezone(): string {
  return process.env.APP_TIMEZONE?.trim() || 'Asia/Shanghai';
}

/**
 * 后端给的是 UTC ISO 串，页面要画**本地时间**。
 *
 * 为什么单独收一个工具：这个坑已经踩过两次 ——
 * `iso.slice(0, 19).replace('T', ' ')` 画出来的是 UTC（东八区比实际早 8 小时），
 * 审计日志（#554）与公司管理的「更新时间」都中过。与其每页各写一遍，不如口径收在这里。
 *
 * 只做格式化，不做时区换算以外的事：调用方给 ISO，拿到的就是本地墙钟时间。
 */
export function formatLocalDateTime(iso: string): string {
  const at = new Date(iso);
  // 解析不了就原样返回：宁可露出一个可疑的串，也不要给页面画 `NaN-NaN-NaN`。
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

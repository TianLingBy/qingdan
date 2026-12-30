/**
 * #659 6C：运维会话活动标记（与后端 D/auth.ts 的 shouldKeepAliveDeveloperSession 对应）。
 *
 * 只有页面处理函数明确知道本次请求由前台真实用户点击/提交触发时，才向单次请求传入
 * `interaction: 'manual'`：除敏感写与手动恢复码换批外，D111 手动选户/选公司/清除也可传；
 * 初始加载、自动重读、轮询、后台/聚焦恢复、visibility/pageshow/广播触发的 D111 自动重读、
 * /me、安全提醒、未验证登录与退出都不传，从而绝不带该头。两类 D111 请求（手动与自动）
 * 以及全部读取/认证/退出请求均绝不带 `X-Developer-TOTP`。
 */
export const DEVELOPER_INTERACTION_HEADER = 'X-Developer-Interaction';
export const DEVELOPER_INTERACTION_MANUAL = 'manual';

export type DeveloperInteraction = 'manual';

export interface DeveloperInteractionOptions {
  /** 仅本次调用由前台用户主动触发时传 'manual'。 */
  readonly interaction?: DeveloperInteraction;
}

export function developerInteractionHeaders(
  interaction?: DeveloperInteraction,
): Record<string, string> {
  return interaction === DEVELOPER_INTERACTION_MANUAL
    ? { [DEVELOPER_INTERACTION_HEADER]: DEVELOPER_INTERACTION_MANUAL }
    : {};
}

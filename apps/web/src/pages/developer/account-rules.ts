import type { AdminAccount, AdminAccountCreateInput } from '../../api/admin-accounts';
import { PHONE_PATTERN, normalizePhoneInput } from '../auth/auth-api';

/** 新建账号表单的校验规则（纯函数，页面与测试共用）。 */

export const NAME_MAX_LENGTH = 20;

export interface AccountFormInput {
  readonly name: string;
  readonly phone: string;
}

export interface AccountFormErrors {
  name?: string;
  phone?: string;
}

/** 规整输入：姓名去首尾空白，手机号沿用登录页的规整（去空格 / 横线等）。 */
export function normalizeAccountForm(input: AccountFormInput): AdminAccountCreateInput {
  return { name: input.name.trim(), phone: normalizePhoneInput(input.phone) };
}

export function validateAccountForm(
  input: AccountFormInput,
  existing: readonly Pick<AdminAccount, 'phone'>[] = [],
): AccountFormErrors {
  const { name, phone } = normalizeAccountForm(input);
  const errors: AccountFormErrors = {};

  if (name.length === 0) errors.name = '请填写姓名';
  else if (name.length > NAME_MAX_LENGTH) errors.name = `姓名最多 ${NAME_MAX_LENGTH} 个字`;

  if (phone.length === 0) errors.phone = '请填写手机号';
  else if (!PHONE_PATTERN.test(phone)) errors.phone = '手机号应为 11 位数字';
  // 列表接口回的是脱敏手机号（138****0001），无法与输入直接比对；
  // 只有拿到未脱敏号码（测试 / 历史数据）时才在前端提示，真实重复由后端 409 兜底。
  else if (existing.some((row) => !row.phone.includes('*') && row.phone === phone)) errors.phone = '该手机号已有账号';
  return errors;
}

export function hasErrors(errors: AccountFormErrors): boolean {
  return Object.keys(errors).length > 0;
}

/** 列表里手机号打码：138****0001。 */
export function maskPhone(phone: string): string {
  return phone.length === 11 ? `${phone.slice(0, 3)}****${phone.slice(7)}` : phone;
}

import { describe, expect, it } from 'vitest';
import { createMockAdminAccountsApi } from '../../api/admin-accounts.mock';
import { ApiError } from '../../api/client';
import { hasErrors, maskPhone, normalizeAccountForm, validateAccountForm } from './account-rules';

describe('validateAccountForm', () => {
  it('合法输入没有错误', () => {
    expect(validateAccountForm({ name: '张三', phone: '13800000002' })).toEqual({});
  });

  it('姓名为空或超长都报错', () => {
    expect(validateAccountForm({ name: '   ', phone: '13800000002' }).name).toBe('请填写姓名');
    expect(validateAccountForm({ name: '字'.repeat(21), phone: '13800000002' }).name).toMatch(/最多 20/);
  });

  it('手机号为空、位数不对、重复都报错', () => {
    expect(validateAccountForm({ name: '张三', phone: '' }).phone).toBe('请填写手机号');
    expect(validateAccountForm({ name: '张三', phone: '1380000' }).phone).toMatch(/11 位/);
    expect(
      validateAccountForm({ name: '张三', phone: '138 0000 0001' }, [{ phone: '13800000001' }]).phone,
    ).toBe('该手机号已有账号');
  });

  it('规整输入：姓名去空白，手机号去 +86 和空格', () => {
    expect(normalizeAccountForm({ name: ' 李四 ', phone: '+86 138-0000-0003' })).toEqual({
      name: '李四',
      phone: '13800000003',
    });
  });

  it('hasErrors / maskPhone', () => {
    expect(hasErrors({})).toBe(false);
    expect(hasErrors({ name: 'x' })).toBe(true);
    expect(maskPhone('13800000001')).toBe('138****0001');
  });
});

describe('admin-accounts mock', () => {
  it('新建、停用，版本号递增', async () => {
    const api = createMockAdminAccountsApi([]);
    const created = await api.create({ name: '张三', phone: '13800000002' });
    expect(created.status).toBe('active');
    const disabled = await api.setStatus(created.id, 'disabled', created.version);
    expect(disabled).toMatchObject({ status: 'disabled', version: created.version + 1 });
    expect((await api.list()).items).toHaveLength(1);
  });

  it('手机号重复、版本号过期都回 409', async () => {
    const api = createMockAdminAccountsApi([]);
    const created = await api.create({ name: '张三', phone: '13800000002' });
    await expect(api.create({ name: '李四', phone: '13800000002' })).rejects.toMatchObject({ status: 409 });
    await api.setStatus(created.id, 'disabled', created.version);
    const stale = api.setStatus(created.id, 'active', created.version);
    await expect(stale).rejects.toBeInstanceOf(ApiError);
    await expect(stale).rejects.toMatchObject({ status: 409 });
  });
});

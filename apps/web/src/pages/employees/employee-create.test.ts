import { QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { createQueryClient } from '../../api/query';
import {
  EMPTY_EMPLOYEE_CREATE_DRAFT,
  describeCandidateLoadError,
  describeEmployeeCreateError,
  employeeCreateCandidateQueryKey,
  employeeCreatePayload,
  employeeCreateSuccessNotice,
  reconcileEmployeeCreateDraft,
  selectableCompanyCandidates,
  selectablePositionCandidates,
  validateEmployeeCreateDraft,
  type EmployeeCreateDraft,
} from './employee-create';
import { EmployeeCreateModal } from './EmployeeCreateModal';

/** 全是合成数据：UUID 占位、手机号为契约允许的 100 号段，不涉及任何真实账号。 */
const C1 = '00000000-0000-4000-8000-000000000101';
const C2 = '00000000-0000-4000-8000-000000000102';
const C3 = '00000000-0000-4000-8000-000000000103';
const C4 = '00000000-0000-4000-8000-000000000104';
const P1 = '00000000-0000-4000-8000-000000000201';
const P2 = '00000000-0000-4000-8000-000000000202';
const P3 = '00000000-0000-4000-8000-000000000203';

const VALID_DRAFT: EmployeeCreateDraft = {
  name: ' 合成新人 ',
  phone: '10000000001',
  companyIds: [C1],
  positionIds: [P1],
};

function apiError(status: number, code: string, message: string, details?: unknown): ApiError {
  return new ApiError({ status, code, message, details });
}

describe('新增员工：草稿校验严格对齐 EmployeeCreateInputSchema', () => {
  it('合法草稿没有字段错误（姓名/手机号首尾空白按提交值处理）', () => {
    expect(validateEmployeeCreateDraft(VALID_DRAFT)).toEqual({});
  });

  it.each([
    ['空姓名', { name: '' }],
    ['纯空白姓名', { name: '   ' }],
    ['超过 64 字姓名', { name: '合'.repeat(65) }],
  ] as const)('%s 报姓名错误', (_label, patch) => {
    expect(validateEmployeeCreateDraft({ ...VALID_DRAFT, ...patch }).name).toBeTruthy();
  });

  it.each([
    ['空手机号', ''],
    ['10 位手机号', '1000000000'],
    ['12 位手机号', '100000000001'],
    ['不以 1 开头', '20000000001'],
    ['含非数字', '1000000000a'],
    ['含空格', '100 0000000'],
  ])('%s 报手机号错误', (_label, phone) => {
    expect(validateEmployeeCreateDraft({ ...VALID_DRAFT, phone }).phone).toContain('手机号');
  });

  it('未选公司 / 未选岗位分别报字段错误', () => {
    expect(validateEmployeeCreateDraft({ ...VALID_DRAFT, companyIds: [] }).companyIds).toBeTruthy();
    expect(validateEmployeeCreateDraft({ ...VALID_DRAFT, positionIds: [] }).positionIds).toBeTruthy();
  });

  it('空草稿四项都报错，不会只提示第一项', () => {
    const errors = validateEmployeeCreateDraft(EMPTY_EMPLOYEE_CREATE_DRAFT);
    expect(errors.name).toBeTruthy();
    expect(errors.phone).toBeTruthy();
    expect(errors.companyIds).toBeTruthy();
    expect(errors.positionIds).toBeTruthy();
  });
});

describe('新增员工：请求体只包含契约四字段', () => {
  it('payload 去首尾空白、复制数组，且不含 isOwner / id / employeeNo / 明文之外的字段', () => {
    const payload = employeeCreatePayload(VALID_DRAFT);
    expect(Object.keys(payload).sort()).toEqual(['companyIds', 'name', 'phone', 'positionIds']);
    expect(payload).toEqual({
      name: '合成新人',
      phone: '10000000001',
      companyIds: [C1],
      positionIds: [P1],
    });
    expect(payload.companyIds).not.toBe(VALID_DRAFT.companyIds);
    expect(payload.positionIds).not.toBe(VALID_DRAFT.positionIds);
    expect(payload).not.toHaveProperty('isOwner');
    expect(payload).not.toHaveProperty('employeeNo');
  });
});

describe('新增员工：候选刷新后失效选择必须清理并提示重选', () => {
  const company = (id: string) => ({ id, name: `公司${id.slice(-1)}`, code: id.slice(-1), status: '启用' });
  const position = (id: string) => ({ id, name: `岗位${id.slice(-1)}`, status: '启用' });

  it('岗位停用被最新候选淘汰：移除岗位、保留姓名/手机号/仍有效的公司，并提示重选', () => {
    const result = reconcileEmployeeCreateDraft(VALID_DRAFT, [company(C1)], [position(P2)]);
    expect(result.changed).toBe(true);
    expect(result.draft).toEqual({
      name: VALID_DRAFT.name,
      phone: VALID_DRAFT.phone,
      companyIds: [C1],
      positionIds: [],
    });
    expect(result.fieldErrors.positionIds).toContain('重新选择');
    expect(result.fieldErrors.companyIds).toBeUndefined();
  });

  it('公司失效同样移除并提示；其他有效字段（含仍有效岗位）保留', () => {
    const result = reconcileEmployeeCreateDraft(VALID_DRAFT, [company(C2)], [position(P1)]);
    expect(result.changed).toBe(true);
    expect(result.draft.companyIds).toEqual([]);
    expect(result.draft.positionIds).toEqual([P1]);
    expect(result.draft.name).toBe(VALID_DRAFT.name);
    expect(result.draft.phone).toBe(VALID_DRAFT.phone);
    expect(result.fieldErrors.companyIds).toContain('重新选择');
  });

  it('公司、岗位都失效时同时清理并分别提示', () => {
    const result = reconcileEmployeeCreateDraft(VALID_DRAFT, [company(C2)], [position(P2)]);
    expect(result.draft.companyIds).toEqual([]);
    expect(result.draft.positionIds).toEqual([]);
    expect(result.fieldErrors.companyIds).toContain('重新选择');
    expect(result.fieldErrors.positionIds).toContain('重新选择');
  });

  it('当前选择仍在最新候选中：不改草稿、不误报重选', () => {
    const result = reconcileEmployeeCreateDraft(VALID_DRAFT, [company(C1)], [position(P1)]);
    expect(result.changed).toBe(false);
    expect(result.fieldErrors).toEqual({});
    expect(result.draft).toBe(VALID_DRAFT);
  });

  it('从未选择过公司/岗位时不主动报重选（交给正常必填校验）', () => {
    const result = reconcileEmployeeCreateDraft(
      { ...EMPTY_EMPLOYEE_CREATE_DRAFT, name: '只填了姓名' },
      [company(C1)],
      [position(P1)],
    );
    expect(result.changed).toBe(false);
    expect(result.fieldErrors).toEqual({});
  });
});

describe('新增员工：候选缓存按当前租户和员工隔离', () => {
  it('queryKey 同时区分租户、员工与候选类型', () => {
    expect(employeeCreateCandidateQueryKey({ tenantId: 't1', employeeId: 'e1' }, 'companies')).toEqual([
      'employee-create',
      't1',
      'e1',
      'companies',
    ]);
    expect(
      employeeCreateCandidateQueryKey({ tenantId: 't1', employeeId: 'e1' }, 'positions'),
    ).not.toEqual(
      employeeCreateCandidateQueryKey({ tenantId: 't1', employeeId: 'e1' }, 'companies'),
    );
    expect(
      employeeCreateCandidateQueryKey({ tenantId: 't2', employeeId: 'e1' }, 'companies'),
    ).not.toEqual(
      employeeCreateCandidateQueryKey({ tenantId: 't1', employeeId: 'e1' }, 'companies'),
    );
    expect(
      employeeCreateCandidateQueryKey({ tenantId: 't1', employeeId: 'e2' }, 'companies'),
    ).not.toEqual(
      employeeCreateCandidateQueryKey({ tenantId: 't1', employeeId: 'e1' }, 'companies'),
    );
  });

  it('旧身份/旧固定键的缓存候选不会出现在新身份弹窗里', () => {
    const client = createQueryClient();
    // 模拟修复前固定 queryKey 下遗留的候选缓存：新身份绝不能直接显示它们。
    client.setQueryData(['employee-create', 'companies'], [
      { id: C1, name: '旧租户公司', code: '0001', status: '启用' },
    ]);
    client.setQueryData(['employee-create', 'positions'], [
      { id: P1, name: '旧租户岗位', status: '启用' },
    ]);
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(EmployeeCreateModal, {
          tenantId: 't-new',
          employeeId: 'e-new',
          authorizedCompanyIds: [C1],
          onClose: () => {},
          onCreated: () => {},
        }),
      ),
    );
    expect(html).not.toContain('旧租户公司');
    expect(html).not.toContain('旧租户岗位');
    expect(html).toContain('公司读取中');
    expect(html).toContain('岗位读取中');
  });
});

describe('新增员工：候选只保留授权且启用的后端数据', () => {
  it('公司候选按 me.companyIds 过滤，排除停用/重复/坏数据，保留后续页里的有效项', () => {
    const candidates = [
      { id: C1, name: '华南分公司', code: '0001', status: '启用' },
      { id: C2, name: '华东分公司', code: '0002' },
      { id: C3, name: '越权公司', code: '0003', status: '启用' },
      { id: C4, name: '停用公司', code: '0004', status: '停用' },
      { id: C1, name: '重复公司', code: '0001', status: '启用' },
      { id: '', name: '坏数据', code: '0005', status: '启用' },
    ];
    const selected = selectableCompanyCandidates(candidates, [C1, C2]);
    expect(selected.map((item) => item.id)).toEqual([C1, C2]);
    expect(selected.map((item) => item.name)).toEqual(['华南分公司', '华东分公司']);
  });

  it('岗位候选只保留启用项并去重，后续页启用项可入选、停用项不入选', () => {
    const candidates = [
      { id: P1, name: '销售', status: '启用' },
      { id: P2, name: '仓管', status: '启用' },
      { id: P3, name: '旧岗位', status: '停用' },
      { id: P2, name: '仓管重复', status: '启用' },
      { id: '', name: '坏数据', status: '启用' },
    ];
    const selected = selectablePositionCandidates(candidates);
    expect(selected.map((item) => item.id)).toEqual([P1, P2]);
    expect(selected.map((item) => item.name)).toEqual(['销售', '仓管']);
  });
});

describe('新增员工：错误提示保留草稿且不误报成功', () => {
  it('同租户手机号冲突（422 PHONE_TAKEN）给字段级纠正提示，不回显完整手机号', () => {
    const result = describeEmployeeCreateError(
      apiError(422, 'VALIDATION_FAILED', '该手机号在本企业已被占用', {
        field: 'phone',
        reason: 'PHONE_TAKEN',
      }),
    );
    expect(result.phoneError).toContain('更换手机号');
    expect(result.message).toContain('手机号');
    expect(result.message).not.toContain('10000000001');
    expect(result.message).not.toContain('密码');
  });

  it('跨租户手机号占用（403 PHONE_OCCUPIED_OTHER_TENANT）也给手机号可纠正提示', () => {
    const result = describeEmployeeCreateError(
      apiError(403, 'FORBIDDEN', '该手机号已被其他企业使用', {
        field: 'phone',
        reason: 'PHONE_OCCUPIED_OTHER_TENANT',
      }),
    );
    expect(result.phoneError).toContain('其他企业');
    expect(result.message).toContain('其他企业');
  });

  it('401 / 403 / 404 / 422 / 网络 / 未知错误都有明确且保留草稿的提示', () => {
    const cases: readonly [unknown, RegExp][] = [
      [apiError(401, 'UNAUTHENTICATED', '未登录'), /登录/],
      [apiError(403, 'FORBIDDEN', '缺少 employee.create 权限'), /权限/],
      [apiError(404, 'NOT_FOUND', '公司不存在'), /失效|刷新候选/],
      [apiError(422, 'VALIDATION_FAILED', '创建员工入参不合法'), /校验|不合法/],
      [apiError(0, 'NETWORK_ERROR', '网络请求失败'), /保留|重试/],
      [new Error('未知故障'), /保留|重试/],
    ];
    for (const [error, expected] of cases) {
      const result = describeEmployeeCreateError(error);
      expect(result.message).toMatch(expected);
      expect(result.phoneError).toBeNull();
    }
  });

  it.each([
    'Cookie 认证的非安全请求必须携带同源 Origin 或 Referer',
    'Cookie 认证的非安全请求来源与本站不同源',
  ])('新增员工遇到来源校验 403（%s）：提示来源与正式 HTTPS 入口，保留填写内容，不误报 employee.create', (message) => {
    const result = describeEmployeeCreateError(apiError(403, 'FORBIDDEN', message));
    expect(result.message).toContain('请求来源未通过校验');
    expect(result.message).toContain('使用正式 HTTPS 入口');
    expect(result.message).toContain('联系维护人员');
    expect(result.message).toContain('当前填写内容已保留');
    expect(result.message).not.toContain(message);
    expect(result.message).not.toContain('employee.create');
    expect(result.message).not.toContain('老板');
    expect(result.message).not.toMatch(/https?:\/\//);
    expect(result.message).not.toMatch(/1[0-9]{10}/);
    expect(result.message).not.toMatch(/token|password|secret/i);
    expect(result.phoneError).toBeNull();
  });

  it('候选读取失败的提示区分 403 缺权限与普通失败', () => {
    const forbidden = describeCandidateLoadError(
      'company',
      apiError(403, 'FORBIDDEN', '缺少 company.read 权限'),
    );
    expect(forbidden).toContain('company.read');
    expect(forbidden).toContain('暂时不能提交');

    const failed = describeCandidateLoadError('position', apiError(500, 'INTERNAL_ERROR', '服务暂不可用'));
    expect(failed).toContain('岗位候选读取失败');
    expect(failed).toContain('暂时不能提交');
  });

  it('候选读取若收到来源校验 403，也复用来源提示而非误报缺读取权限', () => {
    const message = 'Cookie 认证的非安全请求来源与本站不同源';
    const text = describeCandidateLoadError('position', apiError(403, 'FORBIDDEN', message));
    expect(text).toContain('请求来源未通过校验');
    expect(text).toContain('使用正式 HTTPS 入口');
    expect(text).toContain('联系维护人员');
    expect(text).toContain('暂时不能提交');
    expect(text).not.toContain('permission.read');
    expect(text).not.toContain(message);
  });

  it('成功文案只念工号和姓名，不冒充已设置密码', () => {
    const notice = employeeCreateSuccessNotice({ name: '合成新人', employeeNo: '100009' });
    expect(notice).toContain('100009');
    expect(notice).toContain('合成新人');
    expect(notice).not.toContain('密码已设置');
    expect(notice).not.toContain('密码');
    expect(notice).not.toContain('10000000001');
  });
});

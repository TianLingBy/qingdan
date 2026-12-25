import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmployee,
  fetchCompanyCandidates,
  fetchPositionCandidates,
  normalizeStrongEtag,
  readPermissionOverrides,
  updatePermissionOverrides,
} from './platform';

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('platform API · 个人权限覆盖读端点（#566）', () => {
  it('GET /employees/{employeeId}/permissions 返回 items，并按需读取 ETag', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        { items: [{ domain: 'audit', action: 'read', granted: true }] },
        200,
        { ETag: '"3"' },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await readPermissionOverrides('emp-2');

    expect(result.items).toEqual([{ domain: 'audit', action: 'read', granted: true }]);
    expect(result.etag).toBe('"3"');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]?.[0]).toBe('/api/v1/employees/emp-2/permissions');
    expect(calls[0]?.[1]?.method).toBe('GET');
  });

  it('无覆盖时返回 items: []，不是错误也不伪造空对象', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ items: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await readPermissionOverrides('emp-2');

    expect(result.items).toEqual([]);
    expect(result.etag).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['weak', 'W/"3"'],
    ['no-quotes', '3'],
    ['letters', '"abc"'],
    ['inner-space', '" 3 "'],
    ['decimal', '"3.0"'],
  ])('GET ETag 无效（%s）按不可用处理为 null', async (_label, headerValue) => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ items: [{ domain: 'audit', action: 'read', granted: true }] }, 200, {
        ETag: headerValue,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await readPermissionOverrides('emp-2');

    expect(result.items).toEqual([{ domain: 'audit', action: 'read', granted: true }]);
    expect(result.etag).toBeNull();
  });
});

describe('platform API · 强 ETag 统一判定', () => {
  it.each([
    ['valid', '"3"', '"3"'],
    ['valid-multi', '"123"', '"123"'],
    ['missing', null, null],
    ['empty', '', null],
    ['whitespace', '   ', null],
    ['weak', 'W/"3"', null],
    ['no-quotes', '3', null],
    ['letters', '"abc"', null],
    ['negative', '"-1"', null],
    ['inner-space', '" 3 "', null],
  ])('normalizeStrongEtag(%s)', (_label, input, expected) => {
    expect(normalizeStrongEtag(input)).toBe(expected);
  });
});

describe('platform API · 新增员工（POST /employees）', () => {
  const C1 = '00000000-0000-4000-8000-000000000101';
  const P1 = '00000000-0000-4000-8000-000000000201';

  it('只发送 name / phone / companyIds / positionIds，且不带 If-Match', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          id: '00000000-0000-4000-8000-000000000301',
          employeeNo: '100009',
          name: '合成新人',
          status: '在职',
          isOwner: false,
          phoneMasked: '100****0001',
          companies: [],
          version: 1,
        },
        201,
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const payload = {
      name: ' 合成新人 ',
      phone: ' 10000000001 ',
      companyIds: [C1],
      positionIds: [P1],
      // 即使调用方误塞了契约外字段，API 层也必须只发四字段。
      isOwner: true,
      employeeNo: '999999',
    };
    const created = await createEmployee(
      payload as unknown as Parameters<typeof createEmployee>[0],
    );

    expect(created.employeeNo).toBe('100009');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe('/api/v1/employees');
    expect(calls[0]?.[1]?.method).toBe('POST');
    const headers = new Headers(calls[0]?.[1]?.headers);
    expect(headers.get('If-Match')).toBeNull();
    const body = JSON.parse(String(calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['companyIds', 'name', 'phone', 'positionIds']);
    expect(body).toEqual({
      name: '合成新人',
      phone: '10000000001',
      companyIds: [C1],
      positionIds: [P1],
    });
  });
});

describe('platform API · 员工创建候选分页读取', () => {
  const C1 = '00000000-0000-4000-8000-000000000101';
  const C2 = '00000000-0000-4000-8000-000000000102';
  const P1 = '00000000-0000-4000-8000-000000000201';
  const P2 = '00000000-0000-4000-8000-000000000202';

  it('公司候选遍历全部 nextCursor 页并合并', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('cursor=co-2')
        ? jsonResponse({ items: [{ id: C2, name: '华东分公司', code: '0002' }], nextCursor: null })
        : jsonResponse({ items: [{ id: C1, name: '华南分公司', code: '0001' }], nextCursor: 'co-2' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const items = await fetchCompanyCandidates();

    expect(items.map((item) => item.id)).toEqual([C1, C2]);
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toEqual([
      '/api/v1/companies?limit=100',
      '/api/v1/companies?limit=100&cursor=co-2',
    ]);
  });

  it('岗位候选遍历全部 nextCursor 页并合并', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('cursor=pos-2')
        ? jsonResponse({ items: [{ id: P2, name: '仓管', status: '启用' }], nextCursor: null })
        : jsonResponse({ items: [{ id: P1, name: '销售', status: '启用' }], nextCursor: 'pos-2' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const items = await fetchPositionCandidates();

    expect(items.map((item) => item.id)).toEqual([P1, P2]);
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toEqual([
      '/api/v1/positions?limit=100',
      '/api/v1/positions?limit=100&cursor=pos-2',
    ]);
  });

  it('候选读取失败时向上抛错，不伪装成空列表', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: 'FORBIDDEN', message: '缺少 company.read 权限' }, 403),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchCompanyCandidates()).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it('分页游标重复时报错，避免无限循环或静默截断', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ items: [{ id: C1, name: '华南分公司', code: '0001' }], nextCursor: 'loop' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchCompanyCandidates()).rejects.toThrow(/游标/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('platform API · 保存个人权限覆盖', () => {
  it('保存成功返回新 ETag，并继续兼容 onSuccess 回调与 If-Match', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(null, { status: 204, headers: { ETag: '"7"' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    let callbackEtag: string | null | undefined;

    const result = await updatePermissionOverrides(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      {
        dryRun: false,
        etag: '"6"',
        onSuccess: (etag) => {
          callbackEtag = etag;
        },
      },
    );

    expect(result).toEqual({ etag: '"7"' });
    expect(callbackEtag).toBe('"7"');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]?.[0]).toBe('/api/v1/employees/emp-2/permissions');
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(new Headers(calls[0]?.[1]?.headers).get('If-Match')).toBe('"6"');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({
      overrides: [{ domain: 'audit', action: 'read', granted: true }],
    });
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['weak', 'W/"7"'],
    ['no-quotes', '7'],
    ['letters', '"abc"'],
  ])('保存响应 ETag 无效（%s）按不可用处理：result 与 onSuccess 均为 null', async (_label, headerValue) => {
    const fetchMock = vi.fn(async () =>
      new Response(null, { status: 204, headers: { ETag: headerValue } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    let callbackEtag: string | null | undefined;

    const result = await updatePermissionOverrides(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { onSuccess: (etag) => { callbackEtag = etag; } },
    );

    expect(result).toEqual({ etag: null });
    expect(callbackEtag).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['weak', 'W/"6"'],
    ['no-quotes', '6'],
    ['letters', '"abc"'],
  ])('无效 If-Match（%s）按不可用处理：不发送 If-Match', async (_label, invalidEtag) => {
    const fetchMock = vi.fn(async () =>
      new Response(null, { status: 204, headers: { ETag: '"7"' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await updatePermissionOverrides(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: invalidEtag },
    );

    expect(result).toEqual({ etag: '"7"' });
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(new Headers(calls[0]?.[1]?.headers).get('If-Match')).toBeNull();
  });

  it('dryRun=true 仍返回 DryRunResult 且带 dryRun 查询参数（预览语义不退化）', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ dryRun: true, valid: false, changes: [], errors: [{ code: 'DENIED', message: '越权' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await updatePermissionOverrides(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { dryRun: true, etag: '"6"' },
    );

    expect(result).toMatchObject({ dryRun: true, valid: false });
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]?.[0]).toBe('/api/v1/employees/emp-2/permissions?dryRun=true');
    expect(new Headers(calls[0]?.[1]?.headers).get('If-Match')).toBe('"6"');
  });
});

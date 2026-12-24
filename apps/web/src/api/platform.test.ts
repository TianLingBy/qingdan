import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeStrongEtag, readPermissionOverrides, updatePermissionOverrides } from './platform';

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

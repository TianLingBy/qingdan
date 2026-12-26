import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmployeeSummary, MeResult, PermissionOverrideEntry, PositionSummary } from '../../api/platform';
import { ApiError } from '../../api/client';
import {
  PermissionOverridePanel,
  PermissionOverrideReader,
  describeDryRunResult,
  describeOverrideSaveError,
  describeOverridesReadError,
  formatOverrideEntries,
  saveOverridesAndReload,
} from './PermissionOverridePanel';
import { ACTION_WORDS, DOMAIN_WORDS } from './domain-words';

/**
 * 守卫「预览把服务端拒绝当通过」这个 bug（2026-12-05 审计发现）。
 *
 * 后端 dryRun 不抛错：越权 / 版本冲突会收进 **200 + {valid:false, errors}**。
 * 旧实现声明 Promise<void> 把 body 丢了，`submit(true)` 只要不抛异常就报「预览通过」。
 * 这里直接锁决策函数 `describeDryRunResult`：valid:false 必须是 error 且带上原因。
 */

const employee = {
  id: 'emp-2',
  employeeNo: '100002',
  name: '合成员工甲',
  status: '在职',
  isOwner: false,
  phoneMasked: '139****0002',
  companies: [],
} as unknown as EmployeeSummary;

const me = {
  employeeId: 'emp-1',
  scope: [{ domain: 'permission', actions: ['read', 'update'] }],
} as unknown as MeResult;

const positions: readonly PositionSummary[] = [];

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('describeDryRunResult（预览结论必须看 valid）', () => {
  it('valid:false 一律判 error，并把 errors 里的原因带出来', () => {
    const got = describeDryRunResult({
      dryRun: true,
      valid: false,
      changes: [],
      errors: [{ code: 'SELF_ESCALATION_DENIED', message: '不能给自己加超出自身权限的动作' }],
    });
    expect(got.kind).toBe('error');
    expect(got.text).toContain('预览未通过');
    expect(got.text).toContain('不能给自己加');
    // 绝不能出现"通过"字样（除"未通过"本身）
    expect(got.text.replace('未通过', '')).not.toContain('通过');
  });

  it('valid:false 但 errors 为空时也要判 error（不能默认通过）', () => {
    const got = describeDryRunResult({ dryRun: true, valid: false, changes: [], errors: [] });
    expect(got.kind).toBe('error');
    expect(got.text).toContain('预览未通过');
  });

  it('只有 valid:true 才是通过，并报可提交条数', () => {
    const got = describeDryRunResult({
      dryRun: true,
      valid: true,
      changes: [{ domain: 'sales', action: 'read', granted: true }],
      errors: [],
    });
    expect(got.kind).toBe('ok');
    expect(got.text).toContain('预览通过');
    expect(got.text).toContain('1 项');
  });
});

describe('个人覆盖明细展示（服务端已落库）', () => {
  it('无覆盖显示「暂无覆盖」，不是空白', () => {
    expect(formatOverrideEntries([])).toBe('暂无覆盖');
  });

  it('有覆盖时显示加/减与域名动作中文标签', () => {
    const text = formatOverrideEntries([
      { domain: 'audit', action: 'read', granted: true },
      { domain: 'inventory_qty', action: 'read', granted: false },
    ]);
    expect(text).toContain('操作日志·查 加');
    expect(text).toContain('库存数量·查 减');
  });
});

describe('读取 / 保存失败提示（401/403/404/409/422/网络必须分得清）', () => {
  const error = (status: number, code: string, message: string, details?: unknown) =>
    new ApiError({ status, code, message, details });

  it('读取失败：401 / 403 / 404 / 网络各有明确提示', () => {
    const unauthorized = describeOverridesReadError(error(401, 'UNAUTHENTICATED', '未登录'));
    expect(unauthorized).toContain('401');
    expect(unauthorized).toContain('登录');

    const forbidden = describeOverridesReadError(error(403, 'FORBIDDEN', '缺权限'));
    expect(forbidden).toContain('403');
    expect(forbidden).toContain('permission.read');

    const missing = describeOverridesReadError(error(404, 'NOT_FOUND', '不存在'));
    expect(missing).toContain('404');
    expect(missing).toContain('租户');

    const network = describeOverridesReadError(error(0, 'NETWORK_ERROR', '网络请求失败'));
    expect(network).toContain('网络');

    expect(describeOverridesReadError(new Error('boom'))).toContain('请稍后重试');
  });

  it('保存失败：401 / 403 / 404 / 409 / 422 / 网络都不假成功', () => {
    expect(describeOverrideSaveError(error(401, 'UNAUTHENTICATED', '未登录'))).toContain('401');
    expect(
      describeOverrideSaveError(
        error(403, 'FORBIDDEN', '拒绝', { reason: 'TARGET_IS_OWNER' }),
      ),
    ).toContain('老板');
    expect(describeOverrideSaveError(error(404, 'NOT_FOUND', '不存在'))).toContain('404');
    expect(describeOverrideSaveError(error(409, 'VERSION_CONFLICT', '版本冲突'))).toContain('409');
    expect(describeOverrideSaveError(error(422, 'VALIDATION_FAILED', '内容不合法'))).toContain('422');
    expect(describeOverrideSaveError(error(0, 'NETWORK_ERROR', '网络请求失败'))).toContain('网络');
  });
});

describe('个人权限预览 / 保存：来源校验失败按来源提示复用，不冒充权限不足', () => {
  const error = (status: number, code: string, message: string, details?: unknown) =>
    new ApiError({ status, code, message, details });
  const sourceMessages = [
    'Cookie 认证的非安全请求必须携带同源 Origin 或 Referer',
    'Cookie 认证的非安全请求来源与本站不同源',
  ] as const;

  it.each(sourceMessages)('保存失败提示（%s）准确可操作且不回显原文', (message) => {
    const text = describeOverrideSaveError(error(403, 'FORBIDDEN', message));
    expect(text).toContain('请求来源未通过校验');
    expect(text).toContain('使用正式 HTTPS 入口');
    expect(text).toContain('联系维护人员');
    expect(text).not.toContain(message);
    expect(text).not.toContain('permission.read');
    expect(text).not.toContain('permission.update');
    expect(text).not.toContain('老板');
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/1[0-9]{10}/);
    expect(text).not.toMatch(/token|password|secret/i);
  });

  it.each(sourceMessages)('保存请求收到来源 403（%s）：只发一次原 PATCH（原 If-Match / 请求体），不自动重试也不重读', async (message) => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'FORBIDDEN', message }, 403));
    vi.stubGlobal('fetch', fetchMock);
    const payload: PermissionOverrideEntry[] = [{ domain: 'audit', action: 'read', granted: true }];

    const outcome = await saveOverridesAndReload('emp-2', payload, { etag: '"8"' });

    expect(outcome.status).toBe('error');
    expect(outcome.message.kind).toBe('error');
    expect(outcome.message.text).toContain('请求来源未通过校验');
    expect(outcome.message.text).toContain('HTTPS');
    expect(outcome.message.text).toContain('联系维护人员');
    expect(outcome.message.text).not.toContain(message);
    expect(outcome.message.text).not.toContain('老板');
    expect(outcome.reloaded).toBeNull();
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe('/api/v1/employees/emp-2/permissions');
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(new Headers(calls[0]?.[1]?.headers).get('If-Match')).toBe('"8"');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ overrides: payload });
  });

  it('读取若收到来源 403 也复用来源提示，而非误报 permission.read', () => {
    const message = sourceMessages[0];
    const text = describeOverridesReadError(error(403, 'FORBIDDEN', message));
    expect(text).toContain('请求来源未通过校验');
    expect(text).not.toContain('permission.read');
    expect(text).not.toContain(message);
  });
});

describe('PermissionOverrideReader：延迟返回切换员工必须丢弃旧数据', () => {
  it('读取当前员工覆盖并回调加载中 / 成功 / 结束', async () => {
    const calls: { employeeId: string; signal: AbortSignal | undefined }[] = [];
    const reader = new PermissionOverrideReader(async (employeeId, options) => {
      calls.push({ employeeId, signal: options?.signal });
      return { items: [{ domain: 'audit', action: 'read', granted: true }], etag: '"2"' };
    });
    const events: string[] = [];
    const result = await reader.load('emp-2', {
      onStart: () => events.push('start'),
      onSuccess: (snapshot) => events.push(`ok:${snapshot.items.length}:${snapshot.etag}`),
      onFinish: () => events.push('finish'),
    });

    expect(calls[0]?.employeeId).toBe('emp-2');
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(events).toEqual(['start', 'ok:1:"2"', 'finish']);
    expect(result.stale).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('先发 emp-A 后切 emp-B：B 先返回、A 晚到不得覆盖 B', async () => {
    const pending = new Map<string, ReturnType<typeof deferred<{ items: readonly PermissionOverrideEntry[]; etag: string | null }>>>();
    const signals = new Map<string, AbortSignal | undefined>();
    const reader = new PermissionOverrideReader((employeeId, options) => {
      signals.set(employeeId, options?.signal);
      const d = deferred<{ items: readonly PermissionOverrideEntry[]; etag: string | null }>();
      pending.set(employeeId, d);
      return d.promise;
    });

    const applied: string[] = [];
    const finished: string[] = [];
    const loadA = reader.load('emp-A', {
      onSuccess: (s) => applied.push(`A:${s.items.length}`),
      onFinish: () => finished.push('A'),
    });
    const loadB = reader.load('emp-B', {
      onSuccess: (s) => applied.push(`B:${s.items.length}`),
      onFinish: () => finished.push('B'),
    });

    expect(signals.get('emp-A')?.aborted).toBe(true);
    pending.get('emp-B')!.resolve({
      items: [
        { domain: 'audit', action: 'read', granted: true },
        { domain: 'sales', action: 'read', granted: false },
      ],
      etag: '"20"',
    });
    const resultB = await loadB;

    // 旧请求 emp-A 晚到：即便 resolve 了也必须被判 stale，不能回调。
    pending.get('emp-A')!.resolve({
      items: [{ domain: 'audit', action: 'read', granted: false }],
      etag: '"10"',
    });
    const resultA = await loadA;

    expect(resultB.stale).toBe(false);
    expect(resultA.stale).toBe(true);
    expect(resultA.ok).toBe(false);
    expect(applied).toEqual(['B:2']);
    expect(finished).toEqual(['B']);
  });

  it('旧请求晚到失败也不覆盖新员工（不弹旧错误）', async () => {
    const pending = new Map<string, ReturnType<typeof deferred<{ items: readonly PermissionOverrideEntry[]; etag: string | null }>>>();
    const reader = new PermissionOverrideReader((employeeId) => {
      const d = deferred<{ items: readonly PermissionOverrideEntry[]; etag: string | null }>();
      pending.set(employeeId, d);
      return d.promise;
    });

    const errors: string[] = [];
    const loadA = reader.load('emp-A', { onError: (t) => errors.push(`A:${t}`) });
    const loadB = reader.load('emp-B', { onSuccess: () => undefined });
    pending.get('emp-B')!.resolve({ items: [], etag: null });
    await loadB;
    pending.get('emp-A')!.reject(new ApiError({ status: 403, code: 'FORBIDDEN', message: '拒绝' }));
    const resultA = await loadA;

    expect(resultA.stale).toBe(true);
    expect(errors).toEqual([]);
  });

  it('读取 401/403/404 经 Reader 回调为明确提示', async () => {
    for (const [status, keyword] of [
      [401, '登录'],
      [403, 'permission.read'],
      [404, '租户'],
    ] as const) {
      const reader = new PermissionOverrideReader(async () => {
        throw new ApiError({ status, code: 'ERR', message: '失败' });
      });
      let text = '';
      const result = await reader.load('emp-2', { onError: (t) => { text = t; } });
      expect(result.ok).toBe(false);
      expect(text).toContain(keyword);
    }
  });
});

describe('saveOverridesAndReload：保存成功后从服务端读回', () => {
  it('PATCH 成功（带新 ETag）后 GET 重读，返回服务端 items 而不是本地 payload', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { ETag: '"9"' } }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        items: [
          { domain: 'audit', action: 'read', granted: true },
          { domain: 'sales', action: 'read', granted: false },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const payload: PermissionOverrideEntry[] = [{ domain: 'audit', action: 'read', granted: true }];
    const outcome = await saveOverridesAndReload('emp-2', payload, { etag: '"8"' });

    expect(outcome.status).toBe('ok');
    expect(outcome.message.kind).toBe('ok');
    expect(outcome.message.text).toContain('已保存 1 项');
    expect(outcome.etag).toBe('"9"');
    expect(outcome.reloaded?.items).toEqual([
      { domain: 'audit', action: 'read', granted: true },
      { domain: 'sales', action: 'read', granted: false },
    ]);

    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(new Headers(calls[0]?.[1]?.headers).get('If-Match')).toBe('"8"');
    expect(calls[1]?.[0]).toBe('/api/v1/employees/emp-2/permissions');
    expect(calls[1]?.[1]?.method).toBe('GET');
  });

  it('保存成功但重读失败：区分已写入与未能确认，清草稿/禁止沿用旧版本（不返回旧/新 ETag 可继续写）', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: '"9"' } }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'NETWORK_ERROR', message: '读取失败' }, 500));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload('emp-2', [
      { domain: 'audit', action: 'read', granted: true },
    ]);

    expect(outcome.status).toBe('saved-unverified');
    expect(outcome.message.kind).toBe('error');
    expect(outcome.message.text).toContain('已保存');
    expect(outcome.message.text).toContain('写入已成功');
    expect(outcome.message.text).toContain('未能确认');
    expect(outcome.message.text).toContain('重新读取服务端最新覆盖失败');
    expect(outcome.message.text).toContain('清除待提交草稿');
    expect(outcome.etag).toBeNull();
    expect(outcome.reloaded).toBeNull();
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(calls[1]?.[1]?.method).toBe('GET');
  });

  it('只有 update 无 read：PATCH 成功后不发无权 GET，确认已保存但无读取权限并采用响应新 ETag', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: '"9"' } }));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"', canRead: false },
    );

    expect(outcome.status).toBe('ok');
    expect(outcome.message.kind).toBe('ok');
    expect(outcome.message.text).toContain('已保存 1 项覆盖');
    expect(outcome.message.text).toContain('缺少 permission.read');
    expect(outcome.message.text).toContain('无法读回当前覆盖');
    expect(outcome.reloaded).toBeNull();
    expect(outcome.etag).toBe('"9"');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(new Headers(calls[0]?.[1]?.headers).get('If-Match')).toBe('"8"');
  });

  it('If-Match 409 并发冲突：提示不丢、重读服务端最新值并更新 ETag', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: 'VERSION_CONFLICT', message: '版本冲突', details: { expected: '"8"' } }, 409),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { items: [{ domain: 'inventory_qty', action: 'read', granted: false }] },
        200,
        { ETag: '"10"' },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"' },
    );

    expect(outcome.status).toBe('conflict');
    expect(outcome.message.kind).toBe('error');
    expect(outcome.message.text).toContain('版本冲突');
    expect(outcome.message.text).toContain('409');
    expect(outcome.message.text).toContain('最新值');
    expect(outcome.etag).toBe('"10"');
    expect(outcome.reloaded?.items).toEqual([
      { domain: 'inventory_qty', action: 'read', granted: false },
    ]);

    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]?.method).toBe('PATCH');
    expect(calls[1]?.[1]?.method).toBe('GET');
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['weak', 'W/"10"'],
    ['no-quotes', '10'],
    ['letters', '"abc"'],
  ])('保存重读 GET 的无效 ETag（%s）按不可用处理：不采用无效头，回退到 PATCH 响应强版本', async (_label, headerValue) => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: '"9"' } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ items: [{ domain: 'audit', action: 'read', granted: true }] }, 200, {
        ETag: headerValue,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"' },
    );

    expect(outcome.status).toBe('ok');
    expect(outcome.etag).toBe('"9"');
    expect(outcome.reloaded?.items).toEqual([{ domain: 'audit', action: 'read', granted: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['empty', ''],
    ['weak', 'W/"9"'],
    ['letters', '"abc"'],
  ])('PATCH 响应 ETag 无效（%s）且重读无有效 ETag：结果 ETag 必须为 null（不可当成有效版本）', async (_label, headerValue) => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: headerValue } }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [] }, 200, { ETag: headerValue }));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"' },
    );

    expect(outcome.status).toBe('ok');
    expect(outcome.etag).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['weak', 'W/"9"'],
    ['no-quotes', '9'],
  ])('仅写无读且响应 ETag 无效（%s）：仍独立写成功、不发 GET，但结果 ETag 为 null', async (_label, headerValue) => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: headerValue } }));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"', canRead: false },
    );

    expect(outcome.status).toBe('ok');
    expect(outcome.etag).toBeNull();
    expect(outcome.reloaded).toBeNull();
    expect(outcome.message.text).toContain('已保存 1 项覆盖');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]?.method).toBe('PATCH');
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['weak', 'W/"11"'],
    ['no-quotes', '11'],
    ['letters', '"abc"'],
  ])('If-Match 409 且重读 ETag 无效（%s）：按无有效强版本处理，禁止重试', async (_label, headerValue) => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: 'VERSION_CONFLICT', message: '版本冲突' }, 409),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [] }, 200, { ETag: headerValue }));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"' },
    );

    expect(outcome.status).toBe('conflict');
    expect(outcome.etag).toBeNull();
    expect(outcome.message.text).toContain('未返回有效强版本 ETag');
    expect(outcome.message.text).toContain('禁止重试');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('If-Match 409 且重读没带 ETag：不得继续用无版本 ETag 重提（防静默覆盖）', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: 'VERSION_CONFLICT', message: '版本冲突' }, 409),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await saveOverridesAndReload(
      'emp-2',
      [{ domain: 'audit', action: 'read', granted: true }],
      { etag: '"8"' },
    );

    expect(outcome.status).toBe('conflict');
    expect(outcome.etag).toBeNull();
    expect(outcome.reloaded?.items).toEqual([]);
    expect(outcome.message.text).toContain('版本冲突');
    expect(outcome.message.text).toContain('未返回有效强版本 ETag');
    expect(outcome.message.text).toContain('禁止重试');
  });

  it('保存失败 401 / 403 / 404 / 422 / 网络：只发 PATCH、不重读、提示明确', async () => {
    const cases = [
      { status: 401, body: { code: 'UNAUTHENTICATED', message: '未登录' }, keyword: '401' },
      {
        status: 403,
        body: { code: 'FORBIDDEN', message: '拒绝', details: { reason: 'TARGET_IS_OWNER' } },
        keyword: '老板',
      },
      { status: 404, body: { code: 'NOT_FOUND', message: '不存在' }, keyword: '404' },
      { status: 422, body: { code: 'VALIDATION_FAILED', message: '不合法' }, keyword: '422' },
      { status: 0, body: null, keyword: '网络' },
    ] as const;

    for (const c of cases) {
      const fetchMock = vi.fn();
      if (c.status === 0) {
        fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      } else {
        fetchMock.mockResolvedValueOnce(jsonResponse(c.body, c.status));
      }
      vi.stubGlobal('fetch', fetchMock);

      const outcome = await saveOverridesAndReload('emp-2', [
        { domain: 'audit', action: 'read', granted: true },
      ]);
      expect(outcome.status).toBe('error');
      expect(outcome.message.kind).toBe('error');
      expect(outcome.message.text).toContain(c.keyword);
      expect(outcome.reloaded).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
});

describe('PermissionOverridePanel 渲染', () => {
  it('能渲染并出现权限相关文字、当前覆盖区与来源说明', () => {
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={employee}
        me={me}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('权限');
    expect(html).toContain('当前个人覆盖');
    expect(html).toContain('来源：服务端');
    expect(html).toContain('加载中');
  });

  it('老板的权限不给编辑入口（免配全权，覆盖不生效）', () => {
    // 关键：调用者本身就是老板（全量 scope）。旧代码 `blockedOwner = isOwner && !callerIsOwner`
    // 在老板视角下算出 false，面板会给出可点入口，但后端 is_owner 分支不读覆盖 → 假功能。
    const ownerMe = {
      employeeId: 'emp-1',
      scope: DOMAIN_WORDS.map((d) => ({ domain: d.key, actions: ACTION_WORDS.map((a) => a.key) })),
    } as unknown as MeResult;
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={{ ...employee, isOwner: true }}
        me={ownerMe}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('老板默认拥有全部权限');
    const disabledCount = (html.match(/disabled=""/g) ?? []).length;
    expect(disabledCount).toBeGreaterThanOrEqual(2);
  });

  it('自己也不能改自己的权限（服务端一律拒绝自我提权）', () => {
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={{ ...employee, id: me.employeeId }}
        me={me}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('不能修改自己的权限');
  });

  it('只有 permission.read 的只读身份：显示只读横幅、格子与提交按钮全部禁用', () => {
    const readOnlyMe = {
      employeeId: 'emp-1',
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['read'] },
      ],
    } as unknown as MeResult;
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={employee}
        me={readOnlyMe}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('只读：缺少 permission.update');
    expect(html).toContain('保存覆盖');
    // 25×11 个格子 + 预览/保存按钮都带 disabled
    const cells = html.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
    expect(cells.length).toBeGreaterThanOrEqual(DOMAIN_WORDS.length * ACTION_WORDS.length + 2);
    expect(html).toContain('缺少 permission.update，只读查看');
  });

  it('无 permission.read：SSR 初始态为加载中，不预先伪装成「暂无覆盖」', () => {
    const noReadMe = {
      employeeId: 'emp-1',
      scope: [
        { domain: 'employee', actions: ['read'] },
        { domain: 'permission', actions: ['update'] },
      ],
    } as unknown as MeResult;
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={employee}
        me={noReadMe}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('当前个人覆盖');
    expect(html).toContain('加载中');
    expect(html).not.toContain('暂无覆盖');
  });
});

import type { AuditLog } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../../api/query';
import { authKeys } from '../auth/auth-api';
import { AuditLogsPage, filterAuditLogs, formatAuditTime } from './AuditLogsPage';

/**
 * 操作日志页（#431 第八页，`ui/ListPage` 骨架）：四态 / 游标翻页 / 客户端筛选（关键字·结果·来源）。
 * 模式同 CompaniesPage.test.tsx —— renderToStaticMarkup + 预置 query 数据。
 */

function log(over: Partial<AuditLog> = {}): AuditLog {
  return {
    id: 'a1',
    time: '2026-11-09T10:00:00.000Z',
    tenantId: 't1',
    companyId: null,
    actorType: 'employee',
    actorId: 'e1',
    credentialId: null,
    source: 'web',
    action: 'platform.company.create',
    objectType: 'company',
    objectId: 'c1',
    changeSummary: null,
    result: 'success',
    errorCode: null,
    requestId: 'req1',
    ip: null,
    ua: null,
    reason: null,
    businessTxId: null,
    dryRun: false,
    ...over,
  };
}

function render(seed: (client: ReturnType<typeof createQueryClient>) => void): string {
  const client = createQueryClient();
  client.setQueryData(authKeys.me, {
    employeeId: 'e1',
    tenantId: 't1',
    displayName: '张明',
    companyIds: ['c1'],
    scope: [{ domain: 'audit', actions: ['read'] }],
  });
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AuditLogsPage />
    </QueryClientProvider>,
  );
}

function seedLogs(client: ReturnType<typeof createQueryClient>, items: AuditLog[], nextCursor: string | null) {
  client.setQueryData(['admin', 'audit-logs', null], { items, nextCursor });
}

describe('操作日志页（v3.0 四态 / 翻页，#431）', () => {
  it('首屏未取数：data-state=loading 且不含数据行', () => {
    const html = render(() => {});
    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain('platform.company.create');
  });

  it('空列表：data-state=empty，文案逐字照稿子 emptyFor(\'audit-logs\')', () => {
    const html = render((client) => seedLogs(client, [], null));
    expect(html).toContain('data-state="empty"');
    expect(html).toContain('还没有操作日志');
    expect(html).not.toContain('谁在什么时候从哪来');
  });

  it('有数据：data-state=filled，动作 / 来源 / 结果都画出来', () => {
    const html = render((client) => seedLogs(client, [log()], null));
    expect(html).toContain('data-state="filled"');
    expect(html).toContain('platform.company.create');
    expect(html).toContain('>Web<');
    expect(html).toContain('>成功<');
    expect(html).toContain('st ok');
  });

  it('失败记录走 bad 色档，文案是「被拒绝」', () => {
    const html = render((client) => seedLogs(client, [log({ result: 'fail' })], null));
    expect(html).toContain('>被拒绝<');
    expect(html).toContain('st bad');
  });

  it('页脚只留条数，不再挂解释性后缀', () => {
    const html = render((client) => seedLogs(client, [log()], null));
    expect(html).toContain('共 1 条');
    expect(html).not.toContain('只追加不修改');
  });

  it('游标翻页：「下一批」由 nextCursor 决定可点与否', () => {
    const withNext = render((client) => seedLogs(client, [log()], 'cursor-2'));
    const withoutNext = render((client) => seedLogs(client, [log()], null));
    expect(withNext).toContain('aria-label="下一批"');
    // 无 nextCursor 时禁用；有 nextCursor 时可点
    expect(/<button[^>]*aria-label="下一批"[^>]*disabled/.test(withoutNext)).toBe(true);
    expect(/<button[^>]*aria-label="下一批"[^>]*disabled/.test(withNext)).toBe(false);
    expect(withoutNext).toContain('第 1 批');
  });

  it('状态片计数覆盖当前这一批，范围写在 title 里（游标分页没有全量总数）', () => {
    const partial = render((client) => seedLogs(client, [log()], 'cursor-2'));
    const complete = render((client) => seedLogs(client, [log(), log({ id: 'a2', result: 'fail' })], null));
    expect(complete).toContain('成功<b>1</b>');
    expect(complete).toContain('被拒绝<b>1</b>');
    // 翻到中间批也照样有计数（口径是当前批），并注明不是全量。
    expect(partial).toContain('成功<b>1</b>');
    expect(partial).toContain('当前这一批');
  });

  it('不再显示冗长副说明，页头只留标题', () => {
    const html = render((client) => seedLogs(client, [log()], null));
    expect(html).toContain('操作日志');
    expect(html).not.toContain('本页会实时记录');
  });

  it('无 audit.read 时整块不渲染，显示无权限态', () => {
    const client = createQueryClient();
    client.setQueryData(authKeys.me, {
      employeeId: 'e1',
      tenantId: 't1',
      displayName: '张明',
      companyIds: ['c1'],
      scope: [],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AuditLogsPage />
      </QueryClientProvider>,
    );
    expect(html).toContain('没有查看权限');
    expect(html).toContain('audit.read');
    expect(html).not.toContain('platform.company.create');
  });
});

describe('formatAuditTime 本地时区', () => {
  it('把 UTC ISO 转成本地 YYYY-MM-DD HH:mm:ss', () => {
    const iso = '2026-11-09T10:00:00.000Z';
    const at = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    const expected = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
    expect(formatAuditTime(iso)).toBe(expected);
    expect(formatAuditTime(iso)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('解析不了就原样返回，不抛错', () => {
    expect(formatAuditTime('not-a-date')).toBe('not-a-date');
  });
});

describe('filterAuditLogs 客户端筛选（纯函数）', () => {
  const logs: AuditLog[] = [
    log({ id: 'a1', actorType: 'employee', actorId: 'e1', objectType: 'company', objectId: 'c1', source: 'web', result: 'success' }),
    log({ id: 'a2', actorType: 'ai', actorId: 'ai1', objectType: 'sales_order', objectId: null, source: 'api', result: 'fail', action: 'sales.ship' }),
  ];

  it('关键字命中操作人 / 动作 / 对象', () => {
    expect(filterAuditLogs(logs, { keyword: 'ai', result: 'all', source: 'all' }).map((l) => l.id)).toEqual(['a2']);
    expect(filterAuditLogs(logs, { keyword: 'ship', result: 'all', source: 'all' }).map((l) => l.id)).toEqual(['a2']);
  });

  it('结果筛选命中 success / fail', () => {
    expect(filterAuditLogs(logs, { keyword: '', result: 'success', source: 'all' }).map((l) => l.id)).toEqual(['a1']);
    expect(filterAuditLogs(logs, { keyword: '', result: 'fail', source: 'all' }).map((l) => l.id)).toEqual(['a2']);
  });

  it('来源筛选命中 web / api', () => {
    expect(filterAuditLogs(logs, { keyword: '', result: 'all', source: 'web' }).map((l) => l.id)).toEqual(['a1']);
    expect(filterAuditLogs(logs, { keyword: '', result: 'all', source: 'api' }).map((l) => l.id)).toEqual(['a2']);
  });

  it('空关键字不过滤', () => {
    expect(filterAuditLogs(logs, { keyword: '', result: 'all', source: 'all' }).map((l) => l.id)).toEqual(['a1', 'a2']);
  });

  it('大小写不敏感', () => {
    expect(filterAuditLogs(logs, { keyword: 'AI', result: 'all', source: 'all' }).map((l) => l.id)).toEqual(['a2']);
  });
});

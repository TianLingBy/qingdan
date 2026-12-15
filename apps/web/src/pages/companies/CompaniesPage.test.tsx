import type { AuditLog, Company, Position } from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../api/query';
import { companyDirectoryQueryKey } from '../../lib/company-directory';
import { ActiveCompanyProvider } from '../../layouts/company-switcher';
import { authKeys } from '../auth/auth-api';
import { ApiIntegrationPage } from '../api-integration/ApiIntegrationPage';
import { AuditLogsPage } from '../audit/AuditLogsPage';
import {
  CompaniesPage,
  describeRenameConflict,
  invalidateCompanyQueries,
  mergeConflictIntoDraft,
  messageForSession,
} from './CompaniesPage';
import { PermissionsPage } from '../permissions/PermissionsPage';

/**
 * #144 四页渲染测试（SSR 静态渲染 + 预置 query 数据，模式同 MasterdataPage.test.tsx）：
 * 真数据渲染、空态、关键口径文案。
 */

const COMPANY: Company = {
  id: 'c1',
  tenantId: 't1',
  code: '0002',
  name: '华南分公司',
  version: 1,
  createdAt: '2026-11-09T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
};

const POSITION: Position = {
  id: 'pos1',
  tenantId: 't1',
  name: '纯仓管',
  presetKey: 'warehouse',
  actions: [
    { domain: 'inventory_qty', actions: ['read', 'create'] },
    { domain: 'inventory_flow', actions: ['read'] },
  ],
  status: '启用',
  version: 2,
  createdAt: '2026-11-09T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
};

const AUDIT_LOG: AuditLog = {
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
};

function render(page: React.ReactElement, seed: (client: ReturnType<typeof createQueryClient>) => void) {
  const client = createQueryClient();
  seed(client);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

/**
 * 公司管理页读顶栏「当前公司」（要给它挂 `.st.ok 当前`），所以必须在
 * `ActiveCompanyProvider` 里渲染；本机 node 环境没有 sessionStorage，需要时用
 * `vi.stubGlobal` 造一个兜底（见「当前」那条）。
 */
function renderCompanies(
  seed: (client: ReturnType<typeof createQueryClient>) => void,
): string {
  const client = createQueryClient();
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActiveCompanyProvider>
        <CompaniesPage />
      </ActiveCompanyProvider>
    </QueryClientProvider>,
  );
}

describe('公司管理页（#144）', () => {
  it('三列表头逐字（公司码 / 名称 / 更新时间）+ 页脚家数', () => {
    const html = renderCompanies((client) => {
      client.setQueryData(['admin', 'companies'], { items: [COMPANY], nextCursor: null });
    });

    expect(html).toContain('公司管理');
    expect(html).toContain('公司码');
    expect(html).toContain('更新时间');
    expect(html).toContain('0002');
    expect(html).toContain('华南分公司');
    expect(html).toContain('共 1 家');
    expect(html).toContain('公司码不可修改（D16）');
    // 稿子的 `.card.list-card` 是表头粘性 / 首末列内边距的前提，不能只剩 `.card`
    expect(html).toContain('card list-card');
  });

  it('F8：更新时间按 Asia/Shanghai 格式化，不直接截取 UTC', () => {
    const html = renderCompanies((client) => {
      client.setQueryData(['admin', 'companies'], {
        items: [{ ...COMPANY, updatedAt: '2026-11-09T18:00:00.000Z' }],
        nextCursor: null,
      });
    });
    expect(html).toContain('2026-11-10 02:00:00');
  });

  it('「当前」徽标只挂在顶栏选中的那家（稿子 .st.ok）', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => (key === 'qingdan.activeCompanyId' ? COMPANY.id : null),
      setItem: () => {},
      removeItem: () => {},
    });
    try {
      const html = renderCompanies((client) => {
        client.setQueryData(['admin', 'companies'], { items: [COMPANY], nextCursor: null });
      });
      expect(html).toContain('<span class="st ok">当前</span>');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('「全部公司」时不挂「当前」', () => {
    const html = renderCompanies((client) => {
      client.setQueryData(['admin', 'companies'], { items: [COMPANY], nextCursor: null });
    });
    expect(html).not.toContain('当前');
  });

  it('空列表：稿子 EMPTY.companies 两句原话', () => {
    const html = renderCompanies((client) => {
      client.setQueryData(['admin', 'companies'], { items: [], nextCursor: null });
    });
    expect(html).toContain('还没有子公司');
    expect(html).toContain('登记子公司与公司码后，数据按公司隔离（D15）。');
  });

  it('首屏未取数：data-state=loading 且不含数据行（#396）', () => {
    const html = renderCompanies(() => {});
    expect(html).toContain('data-state="loading"');
    expect(html).not.toContain('r-row');
  });

  it('无 company.update 时「改名」置灰并写明缺哪个权限点', () => {
    const html = renderCompanies((client) => {
      client.setQueryData(['admin', 'companies'], { items: [COMPANY], nextCursor: null });
      client.setQueryData(authKeys.me, {
        employeeId: 'e1',
        tenantId: 't1',
        displayName: '仓管',
        companyIds: [COMPANY.id],
        scope: [{ domain: 'company', actions: ['read', 'create'] }],
      });
    });
    expect(html).toContain('改名');
    expect(html).toContain('需要 company.update 权限');
    expect(html).toContain('disabled');
  });

  it('F10：创建/改名后同步失效 companyDirectoryQueryKey 与 authKeys.me', async () => {
    const client = createQueryClient();
    const spy = vi.spyOn(client, 'invalidateQueries').mockResolvedValue();
    await invalidateCompanyQueries(client);

    expect(spy).toHaveBeenCalledWith({ queryKey: ['admin', 'companies'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: companyDirectoryQueryKey });
    expect(spy).toHaveBeenCalledWith({ queryKey: authKeys.me });
  });
});

describe('改名 409（#565）', () => {
  const SUBMITTED = { id: COMPANY.id, code: COMPANY.code, name: '用户刚敲的新名', version: 2 };

  it('合并最新版本时保留草稿里的名字，只换 id/code/version', () => {
    const merged = mergeConflictIntoDraft(SUBMITTED, { ...COMPANY, name: '别人改成的新名', version: 5 });
    expect(merged.name).toBe('用户刚敲的新名');
    expect(merged.version).toBe(5);
    expect(merged.code).toBe(COMPANY.code);
  });

  it('合并用的是「刷新返回这一刻」的草稿，不是请求时的快照（2026-12-04 验收回归）', () => {
    // 用户在等 refetch 期间又敲了字：草稿已经是「用户刚敲的新名（继续输入）」
    const typedWhileWaiting = { ...SUBMITTED, name: '用户刚敲的新名（继续输入）' };
    const merged = mergeConflictIntoDraft(typedWhileWaiting, {
      ...COMPANY,
      name: '别人改成的新名',
      version: 5,
    });
    expect(merged.name).toBe('用户刚敲的新名（继续输入）');
    expect(merged.name).not.toBe(SUBMITTED.name);
    expect(merged.version).toBe(5);
  });

  it('提示里念出服务端现名、版本和服务端返回的冲突信息', () => {
    const { text, detail } = describeRenameConflict(
      SUBMITTED.name,
      { ...COMPANY, name: '别人改成的新名', version: 5 },
      '公司名称已被修改（code=VERSION_CONFLICT）',
    );
    expect(text).toContain('别人改成的新名');
    expect(text).toContain('v5');
    expect(text).toContain('你输入的名字保留着');
    expect(detail).toContain('VERSION_CONFLICT');
  });

  it('服务端现名与用户提交的名字相同时不啰嗦，只说版本已接上', () => {
    const { text } = describeRenameConflict(SUBMITTED.name, {
      ...COMPANY,
      name: SUBMITTED.name,
      version: 5,
    });
    expect(text).toContain('v5');
    expect(text).not.toContain('你输入的名字保留着');
  });

  it('异步结果只对发起它的编辑会话有效：关了重开 / 换公司都不显示（2026-12-04 验收缺口）', () => {
    const message = { session: 1, kind: 'conflict' as const, text: 'A 的冲突提示', detail: null };
    // 同一会话 → 显示
    expect(messageForSession(message, 1)).toBe(message);
    // 关掉重开同一家公司 = 新会话号 → 不显示
    expect(messageForSession(message, 2)).toBeNull();
    // 已关闭（没有会话）→ 不显示
    expect(messageForSession(message, null)).toBeNull();
  });
});

describe('权限设置页（#144）', () => {
  it('渲染岗位矩阵：seg 岗位名 + 域/动作 + 11 动作表头', () => {
    const html = render(<PermissionsPage />, (client) => {
      client.setQueryData(['admin', 'positions'], { items: [POSITION], nextCursor: null });
    });
    expect(html).toContain('权限设置');
    expect(html).toContain('仓库岗');
    expect(html).toContain('域 / 动作');
    // 稿子矩阵表头是两行：动作词 + `<br>` + `span.mono` 的权限点 key（`design/v3.0/index.html:1789`）。
    expect(html).toContain('查<br/><span class="mono">read</span>');
    expect(html).toContain('导<br/><span class="mono">export</span>');
  });
});

describe('操作日志页（#144）', () => {
  it('渲染日志行与敏感读提示', () => {
    const html = render(<AuditLogsPage />, (client) => {
      client.setQueryData(authKeys.me, {
        employeeId: 'e1',
        tenantId: 't1',
        displayName: '张明',
        companyIds: ['c1'],
        scope: [{ domain: 'audit', actions: ['read'] }],
      });
      client.setQueryData(['admin', 'audit-logs', null], { items: [AUDIT_LOG], nextCursor: null });
    });
    expect(html).toContain('操作日志');
    // D54②：敏感读的提示按稿子并进副说明，不再单独挂一枚徽标
    expect(html).toContain('本页会实时记录你在工作台里的操作');
    expect(html).toContain('platform.company.create');
    expect(html).toContain('成功');
  });

  it('空列表提供明确空态', () => {
    const html = render(<AuditLogsPage />, (client) => {
      client.setQueryData(authKeys.me, {
        employeeId: 'e1',
        tenantId: 't1',
        displayName: '张明',
        companyIds: ['c1'],
        scope: [{ domain: 'audit', actions: ['read'] }],
      });
      client.setQueryData(['admin', 'audit-logs', null], { items: [], nextCursor: null });
    });
    expect(html).toContain('还没有操作日志');
  });
});

describe('API 与集成页（#144）', () => {
  it('渲染 Token 行与接口契约真源、一次性密钥口径', () => {
    const html = render(<ApiIntegrationPage />, (client) => {
      // 密钥列表是游标分页（`useInfiniteQuery`），缓存形状 `{pages, pageParams}`；
      // 2026-12-02 起从「一次 limit:100」改成可续批，种子数据要跟着换形状。
      client.setQueryData(['admin', 'api-tokens'], {
        pages: [
          {
            items: [
              {
                id: 'tok1',
                tenantId: 't1',
                employeeId: 'e1',
                name: 'AI 助手',
                scope: [{ domain: 'product', actions: ['read'] }],
                expiresAt: null,
                ipAllowlist: [],
                lastUsedAt: null,
                status: 'active',
                version: 1,
                createdBy: 'e1',
                revokedAt: null,
                createdAt: '2026-11-09T00:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
      client.setQueryData(['me'], {
        employeeId: 'e1',
        tenantId: 't1',
        displayName: '测试',
        companyIds: [],
        scope: [{ domain: 'product', actions: ['read', 'create'] }],
      });
    });
    expect(html).toContain('API 与集成');
    expect(html).toContain('AI 助手');
    expect(html).toContain('接口契约真源');
    expect(html).toContain('/api/v1/openapi.json');
    expect(html).toContain('只存');
  });
});

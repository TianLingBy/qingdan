import type {
  InventoryBatch,
  InventoryFlow,
  Stocktake,
} from '@qingdan/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../api/query';
import {
  displayStocktakeNo,
  formatStocktakeDifference,
  stocktakeKind,
  StocktakesPageView,
} from '../../components/stocktakes/StocktakesPageView';
import { ActiveCompanyProvider } from '../../layouts/company-switcher';
import { isImplementedPage } from '../../router/implemented';
import { authKeys } from '../auth/auth-api';
import { reversalsQueryKeys } from '../reversals/reversals-api';
import {
  flowDeltaText,
  flowDirection,
  flowMatchesKeyword,
  collectCursorPages,
  InventoryFlowsPage,
  InventoryFlowsPageView,
  inventoryFlowsCsv,
  sourceDocHref,
  sourceDocLabel,
} from './InventoryFlowsPage';
import {
  batchAgeDays,
  InventoryPage,
  quickFilterMatches,
  refetchInventoryQueries,
} from './InventoryPage';
import { inventoryQueryKeys } from './inventory-api';
import { displayBatchNo } from './inventory-ui';
import { StocktakesPage } from './StocktakesPage';

const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const BATCH_ID = '00000000-0000-4000-8000-000000000002';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000003';
const FLOW_ID = '00000000-0000-4000-8000-000000000004';
const STOCKTAKE_ID = '00000000-0000-4000-8000-000000000005';
const ALERT_BATCH_ID = BATCH_ID;

const BATCH: InventoryBatch = {
  id: BATCH_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  productId: PRODUCT_ID,
  batchNo: 'PB-0001-20261110-0001',
  lockedUnitCost: '18.75',
  inboundQty: '100',
  referencedQty: '10',
  remainingQty: '90',
  inTransitQty: '5',
  pendingExecutionQty: '3',
  availableQty: '82',
  custodianId: 'employee-1',
  version: 1,
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
};

const FLOW: InventoryFlow = {
  id: FLOW_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  batchId: BATCH_ID,
  delta: '-3',
  sourceDocType: 'E',
  sourceDocId: 'SALE-0007',
  handledBy: 'employee-2',
  occurredAt: '2026-11-10T09:30:00.000Z',
};

const INBOUND_FLOW: InventoryFlow = {
  ...FLOW,
  id: '00000000-0000-4000-8000-000000000006',
  delta: '5',
  sourceDocType: 'A',
  sourceDocId: 'PURCHASE-0003',
  handledBy: 'employee-3',
  occurredAt: '2026-11-10T10:00:00.000Z',
};

const STOCKTAKE: Stocktake = {
  id: STOCKTAKE_ID,
  tenantId: 't1',
  companyId: COMPANY_ID,
  stocktakeNo: 'I-0001-20261110-0001',
  batchId: BATCH_ID,
  bookQty: '82',
  actualQty: '80',
  diffQty: '-2',
  status: '待审批',
  applicantId: 'employee-2',
  approverId: null,
  rejectReason: null,
  remark: '现场复核',
  version: 1,
  createdAt: '2026-11-10T09:00:00.000Z',
  updatedAt: '2026-11-10T09:00:00.000Z',
};

const ALERT = {
  batchId: ALERT_BATCH_ID,
  productId: PRODUCT_ID,
  productName: '烘焙坚果礼盒',
  batchNo: 'PB-0001-20261110-0001',
  availableQty: '82',
  avgDailyOut: '12.5',
  daysLeft: 6,
};

const INVENTORY_PAGE_FILTERS = {
  keyword: undefined,
  page: 1,
  pageSize: 10,
  sort: 'createdAt' as const,
  order: 'desc' as const,
};

function render(
  page: React.ReactElement,
  seed: (client: ReturnType<typeof createQueryClient>) => void,
) {
  const client = createQueryClient();
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActiveCompanyProvider>{page}</ActiveCompanyProvider>
    </QueryClientProvider>,
  );
}

const ME = {
  employeeId: 'employee-1',
  tenantId: 't1',
  displayName: '仓管',
  companyIds: [COMPANY_ID],
  scope: [
    { domain: 'inventory_qty', actions: ['read'] },
    { domain: 'inventory_flow', actions: ['read'] },
    { domain: 'stocktake', actions: ['read', 'create', 'delete', 'approve'] },
  ],
};

/** 在 SSR 前把某个 queryKey 标成失败态，模拟 /inventory/alerts 请求报错（保留空缓存数据，保证乐观结果仍是 error）。 */
function seedQueryError(
  client: ReturnType<typeof createQueryClient>,
  queryKey: readonly unknown[],
) {
  client.setQueryData(queryKey, { items: [] });
  const query = client
    .getQueryCache()
    .find({ queryKey: queryKey as readonly string[] })!;
  query.setState({
    error: new Error('alerts failed'),
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 0,
    fetchFailureReason: null,
    status: 'error',
    fetchStatus: 'idle',
  });
}

describe('库存页面路由登记', () => {
  it('数量、流水、盘点三页均覆盖占位页', () => {
    expect(isImplementedPage('inventory')).toBe(true);
    expect(isImplementedPage('inventory-flows')).toBe(true);
    expect(isImplementedPage('stocktakes')).toBe(true);
  });
});

describe('库存数量页（#143）', () => {
  it('渲染真实批次数量、库龄与低库存预警，无看价权限时显示占位而不显示金额', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [ALERT],
      });
    });

    expect(html).toContain('库存数量');
    expect(html).toContain(BATCH.batchNo);
    expect(html).toContain('<b>P-0001</b>');
    expect(html).toContain('82');
    expect(html).toContain('库龄');
    expect(html).toContain('低于安全库存');
    expect(html).toContain('需要 inventory_qty.view_price 权限');
    expect(html).not.toContain('18.75');
  });

  it('批次列表使用页码模式并展示预警口径页脚', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain(
      '预警阈值按 /inventory/alerts 口径（D104，服务端实时判定）',
    );
    expect(html).toContain('点击行查看该批次流水');
    expect(html).toContain('10 条/页');
    expect(html).toContain('共 1 条');
  });

  it('表头、四个快速筛选项与库存构成图例按设计稿常驻', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain('公司 / 保管人');
    expect(html).toContain('构成');
    expect(html).toContain('低库存预警');
    expect(html).toContain('有在途');
    expect(html).toContain('有占用');
    // 稿子 chips 带计数（`design/v3.0/index.html:1684-1687`）：`标签<b>计数</b>`。
    // 计数只挂在 chips 上；警报列本身不允许紧跟 `<b>`（下一行）。
    expect(html).toContain('全部<b>1</b>');
    expect(html).not.toContain('低库存预警</span><b>');
    expect(html).toContain('data-fkey="inv|low"');
    expect(html).toContain('data-fkey="inv|transit"');
    expect(html).toContain('data-fkey="inv|hold"');
    expect(html).toContain('aria-label="库存构成图例"');
    expect(html).toContain('background:var(--ink-3)');
    expect(html).toContain('background:var(--transit)');
    expect(html).toContain('background:var(--warn)');
    expect(html).toContain('background:var(--ok)');
  });

  it('无 inventory_qty.export 时导出按钮禁用并写明权限', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain('导出 CSV');
    expect(html).toContain('disabled');
    expect(html).toContain('需要 inventory_qty.export 权限');
  });

  it('成本更正使用独立获准入口，无 update / approve 时禁用', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain('成本更正');
    expect(html).toContain(
      '需要 inventory_qty.update 或 inventory_qty.approve 权限',
    );
  });

  it('批次行直接指向带批次条件的库存流水，显示短批号并保留完整批号提示', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain(
      `data-href="/inventory-flows?batchId=${BATCH_ID}&amp;batchNo=P-0001"`,
    );
    expect(html).toContain(`title="${BATCH.batchNo}"`);
    expect(displayBatchNo(BATCH.batchNo)).toBe('P-0001');
    expect(displayBatchNo('CUSTOM-BATCH')).toBe('CUSTOM-BATCH');
  });

  it('快速筛选只改变当前页呈现，三个库存口径各自判定', () => {
    const alertIds = new Set([BATCH.id]);
    expect(quickFilterMatches(BATCH, 'all', alertIds)).toBe(true);
    expect(quickFilterMatches(BATCH, 'low', alertIds)).toBe(true);
    expect(quickFilterMatches(BATCH, 'transit', alertIds)).toBe(true);
    expect(quickFilterMatches(BATCH, 'hold', alertIds)).toBe(true);

    const empty = {
      ...BATCH,
      inTransitQty: '0',
      pendingExecutionQty: '0',
    };
    expect(quickFilterMatches(empty, 'low', new Set())).toBe(false);
    expect(quickFilterMatches(empty, 'transit', new Set())).toBe(false);
    expect(quickFilterMatches(empty, 'hold', new Set())).toBe(false);
  });

  it('四态行常驻 DOM，加载、空与错误只靠 tbody 属性切换', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('st-empty');
    expect(html).toContain('st-loading');
    expect(html).toContain('st-error');
    expect(html).toContain('没有符合条件的记录');
  });

  it('空批次列表仍保留完整表头与分页页脚', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain('批次号');
    expect(html).toContain('预警阈值按 /inventory/alerts 口径');
    expect(html).toContain('没有符合条件的记录');
  });

  it('库龄按 createdAt 计算，超过 45 天进入慢库龄样式', () => {
    expect(
      batchAgeDays(
        '2026-09-01T00:00:00.000Z',
        new Date('2026-11-25T00:00:00.000Z'),
      ),
    ).toBe(85);
  });

  it('分页响应不足一页时页码仍为 1 / 1', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 20,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), {
        items: [],
      });
    });

    expect(html).toContain(
      '<button type="button" class="on" aria-current="page">1</button>',
    );
  });

  it('预警查询 pending 时显示加载中，低库存计数与单元格不假装 0/充足', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      // 不 seed alerts(COMPANY_ID)：useQueries 处于 pending。
    });

    expect(html).toContain('预警加载中…');
    expect(html).toContain('低库存预警（加载中…）');
    expect(html).toContain('低库存预警<b title="预警未全部就绪，低库存计数未知">—</b>');
    expect(html).not.toContain('低库存预警<b>0</b>');
    expect(html).not.toContain('充足');
  });

  it('预警查询全部失败时显示失败与重试入口', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      seedQueryError(client, inventoryQueryKeys.alerts(COMPANY_ID));
    });

    expect(html).toContain('预警加载失败');
    expect(html).toContain('低库存预警（加载失败）');
    expect(html).toContain('<button type="button" class="btn sm">重试</button>');
    expect(html).not.toContain('预警加载中…');
    expect(html).not.toContain('充足');
  });

  it('多公司预警部分失败时显示部分失败，成功公司仍按真实结果展示', () => {
    const C2 = '00000000-0000-4000-8000-000000000099';
    const meTwoCompanies = { ...ME, companyIds: [COMPANY_ID, C2] };
    const c2Batch: InventoryBatch = {
      ...BATCH,
      id: '00000000-0000-4000-8000-000000000088',
      companyId: C2,
      batchNo: 'PB-0002-20261110-0009',
    };
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, meTwoCompanies);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH, c2Batch],
        total: 2,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), { items: [] });
      seedQueryError(client, inventoryQueryKeys.alerts(C2));
    });

    expect(html).toContain('部分公司预警加载失败');
    expect(html).toContain('低库存预警（部分失败）');
    expect(html).toContain('预警加载失败');
    expect(html).toContain('充足');
    expect(html).toContain('<button type="button" class="btn sm">重试</button>');
    expect(html).not.toContain('预警加载失败，低库存状态未知');
    expect(html).not.toContain('低库存预警<b>0</b>');
  });

  it('预警查询成功且为空时保持真实 0/无预警状态，不带失败或加载标记', () => {
    const html = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      client.setQueryData(inventoryQueryKeys.alerts(COMPANY_ID), { items: [] });
    });

    expect(html).toContain('充足');
    expect(html).toContain('低库存预警<b>0</b>');
    expect(html).not.toContain('预警加载中…');
    expect(html).not.toContain('预警加载失败');
    expect(html).not.toContain('部分公司预警加载失败');
    expect(html).not.toContain('data-alert-status="loading"');
    expect(html).not.toContain('data-alert-status="error"');
  });

  it('重试入口同时重发批次查询与失败/未决的预警查询', async () => {
    const refetchBatches = vi.fn(() => Promise.resolve());
    const refetchAlertOk = vi.fn(() => Promise.resolve());
    const refetchAlertFailed = vi.fn(() => Promise.reject(new Error('boom')));
    await refetchInventoryQueries(refetchBatches, [
      refetchAlertOk,
      refetchAlertFailed,
    ]);
    expect(refetchBatches).toHaveBeenCalledTimes(1);
    expect(refetchAlertOk).toHaveBeenCalledTimes(1);
    expect(refetchAlertFailed).toHaveBeenCalledTimes(1);

    const retryHtml = render(<InventoryPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(inventoryQueryKeys.batches(INVENTORY_PAGE_FILTERS), {
        items: [BATCH],
        total: 1,
        page: 1,
        pageSize: 10,
        nextCursor: null,
      });
      seedQueryError(client, inventoryQueryKeys.alerts(COMPANY_ID));
    });
    expect(retryHtml).toContain('重试');
  });
});

describe('库存流水页（#143）', () => {
  it('只展示冻结契约字段，并按 delta 正负派生入库、出库', () => {
    const html = render(<InventoryFlowsPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(
        inventoryQueryKeys.flows({
          companyId: undefined,
          batchId: undefined,
          sourceDocType: undefined,
          sourceDocId: undefined,
          cursor: null,
        }),
        { items: [FLOW, INBOUND_FLOW], nextCursor: null },
      );
    });

    expect(html).toContain('库存流水');
    expect(html).toContain('−3');
    expect(html).toContain('+5');
    expect(html).toContain('出库');
    expect(html).toContain('入库');
    expect(html).toContain('E');
    expect(html).toContain('SALE-0007');
    expect(html).toContain('PURCHASE-0003');
    expect(html).toContain('本批 2 条');
    expect(html).not.toContain('<th>金额</th>');
    expect(html).not.toContain('锁定 / 调整');
    expect(html).toContain('导出');
    expect(html).toContain('需要 inventory_flow.export 权限');
  });

  it('搜索、全部/入库/出库与只追加提示按设计稿常驻', () => {
    const html = render(<InventoryFlowsPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(
        inventoryQueryKeys.flows({
          companyId: undefined,
          batchId: undefined,
          sourceDocType: undefined,
          sourceDocId: undefined,
          cursor: null,
        }),
        { items: [FLOW, INBOUND_FLOW], nextCursor: null },
      );
    });

    expect(html).toContain('class="field"');
    expect(html).toContain('class="chips"');
    // 稿子 chips 带计数（`design/v3.0/index.html:1715-1716`）：`标签<b>计数</b>`。
    // 计数口径 = 当前这一批（契约是游标分页、没有 total），标题里写明了范围。
    expect(html).toContain('全部<b>2</b>');
    expect(html).toContain('入库<b>1</b>');
    expect(html).toContain('出库<b>1</b>');
    expect(html).toContain('ftype in');
    expect(html).toContain('ftype out');
    expect(html).toContain('只追加，不允许改历史流水');
    expect(html).not.toContain('当前筛选：');
  });

  it('来源单据按类型接到原单深链，未知类型不伪造链接', () => {
    expect(sourceDocHref('E', 'SALE-0007')).toBe('/sales-orders?id=SALE-0007');
    expect(sourceDocHref('A', 'PURCHASE-0003')).toBe(
      '/purchase-orders?id=PURCHASE-0003',
    );
    expect(sourceDocHref('B', 'PROCESS-0001')).toBe(
      '/processing-orders?id=PROCESS-0001',
    );
    expect(sourceDocHref('N', 'INTERNAL-0001')).toBe(
      '/internal-trades?id=INTERNAL-0001',
    );
    expect(sourceDocHref('unknown', 'external')).toBeNull();
    expect(
      sourceDocLabel(
        'E',
        '20000000-0000-4000-8000-000000000002',
        undefined,
        '2026-11-20T02:00:00.000Z',
      ),
    ).toBe('E-2611-0002');
    expect(
      sourceDocLabel(
        'stocktake',
        '20000000-0000-4000-8000-000000000004',
        'I-0001-20261130-0004',
      ),
    ).toBe('I-2611-0004');
    expect(
      sourceDocLabel(
        'E',
        '20000000-0000-4000-8000-000000000002',
        'E-0001-20261120-0002',
      ),
    ).toBe('E-2611-0002');
  });

  it('变动量按商品单位展示，整数去尾零并保留正负号', () => {
    expect(flowDeltaText('3.000000', '件')).toBe('+3 件');
    expect(flowDeltaText('-60.000000', '箱')).toBe('−60 箱');
    expect(flowDeltaText('0.000000', '')).toBe('0');
  });

  it('优先上屏真实来源单号和商品单位，原 ID 保留在链接提示中', () => {
    const html = renderToStaticMarkup(
      <InventoryFlowsPageView
        state="filled"
        rows={[FLOW]}
        batchNoById={new Map([[BATCH_ID, 'P-0001']])}
        unitByBatchId={new Map([[BATCH_ID, '箱']])}
        sourceDocNoById={new Map([[`E:${FLOW.sourceDocId}`, 'E-2611-0007']])}
        employeeLabel={() => '仓管'}
        keyword=""
        direction="all"
        filterCounts={{ all: 1, in: 0, out: 1 }}
        batchLabel="P-0001"
        canExport
        pageIndex={0}
        hasNext={false}
        onKeywordChange={() => {}}
        onDirectionChange={() => {}}
        onClearBatchFilter={() => {}}
        onExport={() => {}}
        onPrevious={() => {}}
        onNext={() => {}}
        onClearFilters={() => {}}
        onRetry={() => {}}
      />,
    );

    expect(html).toContain('E-2611-0007');
    expect(html).toContain('−3 箱');
    expect(html).toContain('批次 P-0001');
    expect(html).toContain('本批 1 条');
    expect(html).toContain('title="打开来源单据 · E · SALE-0007"');
    expect(html).toContain('href="/sales-orders?id=SALE-0007"');
  });

  it('CSV 使用当前行列与单位，来源单据保持设计稿格式', () => {
    const csv = inventoryFlowsCsv(
      [FLOW],
      new Map([[BATCH_ID, 'P-0001']]),
      new Map([[BATCH_ID, '箱']]),
      new Map([[`E:${FLOW.sourceDocId}`, 'E-2611-0007']]),
      () => '仓管',
    );

    expect(csv).toContain(
      '"发生时间","批次","类型","变动量","来源单据","经手人"',
    );
    expect(csv).toContain(
      '"2026-11-10 17:30:00","P-0001","出库","−3 箱","E-2611-0007","仓管"',
    );
  });

  it('CSV 对公式前缀（= + - @ 等）加单引号，防 Excel 公式注入', () => {
    const csv = inventoryFlowsCsv(
      [FLOW],
      new Map([[BATCH_ID, 'P-0001']]),
      new Map([[BATCH_ID, '箱']]),
      new Map(),
      () => '=HYPERLINK("http://evil")',
    );

    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });

  it('F9：选中顶部公司时，库存数量页与库存流水页按选中公司查询批次、预警与流水', () => {
    const C2 = '00000000-0000-4000-8000-000000000099';
    const prevStorage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
    const store = new Map<string, string>([['qingdan.activeCompanyId', C2]]);
    (globalThis as { sessionStorage?: unknown }).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    try {
      const meTwoCompanies = { ...ME, companyIds: [COMPANY_ID, C2] };
      const c2Batch: InventoryBatch = {
        ...BATCH,
        id: '00000000-0000-4000-8000-000000000088',
        companyId: C2,
        batchNo: 'PB-0002-20261110-0009',
      };
      const invHtml = render(<InventoryPage />, (client) => {
        client.setQueryData(authKeys.me, meTwoCompanies);
        client.setQueryData(
          inventoryQueryKeys.batches({
            ...INVENTORY_PAGE_FILTERS,
            companyId: C2,
          }),
          { items: [c2Batch], total: 1, page: 1, pageSize: 10, nextCursor: null },
        );
        client.setQueryData(inventoryQueryKeys.alerts(C2), { items: [] });
      });
      expect(invHtml).toContain('P-0009');

      const c2Flow: InventoryFlow = {
        ...FLOW,
        id: '00000000-0000-4000-8000-000000000077',
        companyId: C2,
        sourceDocId: 'SALE-9999',
      };
      const flowHtml = render(<InventoryFlowsPage />, (client) => {
        client.setQueryData(authKeys.me, meTwoCompanies);
        client.setQueryData(
          inventoryQueryKeys.flows({
            companyId: C2,
            batchId: undefined,
            cursor: null,
          }),
          { items: [c2Flow], nextCursor: null },
        );
      });
      expect(flowHtml).toContain('SALE-9999');
    } finally {
      if (prevStorage === undefined) {
        delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
      } else {
        (globalThis as { sessionStorage?: Storage }).sessionStorage = prevStorage;
      }
    }
  });

  it('四态行常驻 DOM，空流水保留表头', () => {
    const html = render(<InventoryFlowsPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(
        inventoryQueryKeys.flows({
          companyId: undefined,
          batchId: undefined,
          sourceDocType: undefined,
          sourceDocId: undefined,
          cursor: null,
        }),
        { items: [], nextCursor: null },
      );
    });

    expect(html).toContain('data-state="empty"');
    expect(html).toContain('st-empty');
    expect(html).toContain('st-loading');
    expect(html).toContain('st-error');
    expect(html).toContain('<th>批次</th>');
    expect(html).toContain('还没有库存流水');
  });

  it('方向与关键字只过滤当前批返回结果', () => {
    expect(flowDirection('-3')).toBe('out');
    expect(flowDirection('5')).toBe('in');
    expect(flowDirection('0.000000')).toBe('zero');
    expect(flowMatchesKeyword(FLOW, 'SALE-0007', null, '仓管')).toBe(true);
    expect(
      flowMatchesKeyword(
        FLOW,
        sourceDocLabel(
          FLOW.sourceDocType,
          FLOW.sourceDocId,
          undefined,
          FLOW.occurredAt,
        ),
        null,
        '仓管',
      ),
    ).toBe(true);
    expect(flowMatchesKeyword(FLOW, 'P-0001', 'P-0001', '仓管')).toBe(true);
    expect(
      flowMatchesKeyword(
        FLOW,
        BATCH.batchNo,
        'P-0001',
        '仓管',
        null,
        BATCH.batchNo,
      ),
    ).toBe(true);
    expect(
      flowMatchesKeyword(FLOW, 'E-2612-0002', null, '仓管', 'E-2612-0002'),
    ).toBe(true);
    expect(flowMatchesKeyword(FLOW, '仓管', null, '仓管')).toBe(true);
    expect(flowMatchesKeyword(FLOW, '不存在', null, '仓管')).toBe(false);
  });

  it('导出会遍历全部游标页，并拒绝重复游标', async () => {
    const pages = new Map<
      string | null,
      { items: number[]; nextCursor: string | null }
    >([
      [null, { items: [1, 2], nextCursor: 'page-2' }],
      ['page-2', { items: [3], nextCursor: null }],
    ]);

    await expect(
      collectCursorPages((cursor) => Promise.resolve(pages.get(cursor)!)),
    ).resolves.toEqual([1, 2, 3]);

    await expect(
      collectCursorPages((cursor) =>
        Promise.resolve({
          items: [cursor === null ? 1 : 2],
          nextCursor: 'same-cursor',
        }),
      ),
    ).rejects.toThrow('分页游标重复');
  });
});

describe('盘点页（#143）', () => {
  it('按 v3.0 稿子渲染页头、工具条、8 列表头和待审批记录', () => {
    const html = render(<StocktakesPage />, (client) => {
      client.setQueryData(authKeys.me, ME);
      client.setQueryData(reversalsQueryKeys.batches(''), {
        items: [BATCH],
        nextCursor: null,
      });
      client.setQueryData(reversalsQueryKeys.products, {
        items: [
          {
            id: PRODUCT_ID,
            tenantId: 't1',
            companyId: COMPANY_ID,
            productNo: 'P-001',
            name: '烘焙坚果礼盒',
            aliases: [],
            specification: '500g',
            unit: '盒',
            defaultSalePrice: null,
            version: 1,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
          },
        ],
        nextCursor: null,
      });
      client.setQueryData(
        reversalsQueryKeys.stocktakes({
          companyId: undefined,
          status: undefined,
          keyword: undefined,
          cursor: null,
          limit: 10,
        }),
        { items: [STOCKTAKE], nextCursor: null },
      );
    });

    expect(html).toContain('class="ph"');
    expect(html).toContain('<h1>盘点</h1>');
    expect(html).toContain('盘盈单');
    expect(html).toContain('盘亏单');
    expect(html).toContain('class="field"');
    expect(html).toContain('class="chips"');
    expect(html).not.toContain('全部<b>');
    expect(html).not.toContain('待审批<b>');
    expect(html).toContain('盘点');
    expect(html).toContain('<b title="I-0001-20261110-0001">I-2611-01</b>');
    expect(html).toContain('待审批');
    expect(html).toContain('<span class="st warn">待审批</span>');
    expect(html).toContain('烘焙坚果礼盒');
    expect(html).toContain('−2 盒');
    for (const heading of [
      '盘点单',
      '类型',
      '公司',
      '商品',
      '差异',
      '状态',
      '说明',
      '操作',
    ]) {
      const align =
        heading === '差异' || heading === '操作' ? ' class="r"' : '';
      expect(html).toContain(`<th${align}>${heading}</th>`);
    }
    expect(html).toContain('驳回');
    expect(html).toContain('批准');
    expect(html).not.toContain('当前筛选');
    expect(html).not.toContain('全部状态');
  });

  it('差异展示使用 U+2212，类型只按 diffQty 正负派生', () => {
    expect(formatStocktakeDifference('-2.5')).toBe('−2.5');
    expect(formatStocktakeDifference('2.5')).toBe('+2.5');
    expect(formatStocktakeDifference('0.000000')).toBe('0');
    expect(stocktakeKind('-2')).toBe('decrease');
    expect(stocktakeKind('2')).toBe('increase');
    expect(stocktakeKind('0.000000')).toBe('none');
  });

  it('盘点单号按设计稿显示为 I-YYMM-NN，完整单号只放 title', () => {
    expect(displayStocktakeNo('I-0001-20261206-0003')).toBe('I-2612-03');
    expect(displayStocktakeNo('I-2611-01')).toBe('I-2611-01');
    expect(displayStocktakeNo('CUSTOM-STOCKTAKE')).toBe('CUSTOM-STOCKTAKE');
  });

  it('盘盈、盘亏、批准三个权限点分别控制按钮状态', () => {
    const html = renderToStaticMarkup(
      <StocktakesPageView
        state="filled"
        items={[STOCKTAKE]}
        status=""
        keyword=""
        companyLabel={() => '演示公司'}
        productNameByBatchId={new Map([[BATCH_ID, '烘焙坚果礼盒']])}
        unitByBatchId={new Map([[BATCH_ID, '盒']])}
        canIncrease={false}
        canDecrease={false}
        canApprove={false}
        batch={1}
        pageSize={10}
        hasPreviousBatch={false}
        hasNextBatch={false}
        busyId={null}
        actionError={null}
        onKeywordChange={() => {}}
        onStatusChange={() => {}}
        onFirstBatch={() => {}}
        onPreviousBatch={() => {}}
        onNextBatch={() => {}}
        onPageSizeChange={() => {}}
        onClearFilters={() => {}}
        onRetry={() => {}}
        onCreate={() => {}}
        onApprove={() => {}}
        onReject={() => {}}
      />,
    );

    expect(html).toContain('需要 stocktake.create 权限');
    expect(html).toContain('需要 stocktake.delete 权限');
    expect(html).toContain('需要 stocktake.approve 权限');
    expect(html.match(/disabled=""/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });
});

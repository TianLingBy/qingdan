import type { TodoItem, TodoList } from '@qingdan/contracts';
import { ApiClient, apiClient } from '../../api/client';
import { inventoryApi } from '../inventory/inventory-api';
import { processingApi } from '../processing/processing-api';
import { reversalsApi } from '../reversals/reversals-api';
import { settlementsApi } from '../settlements/settlements-api';

/**
 * 工作台（`/workbench`）的 API 封装。
 *
 * 两个来源：
 * - `GET /api/v1/todos`（契约 `packages/contracts/src/todos.ts`，D89）——**只有类别级**
 *   `{kind,title,count,hint,routeId}`，契约明文「只给笔数，不返回任何金额字段」。
 * - **单据级待办**（#525 / #435 第 5 轮要求「单号 + 客户/供应商 + 去发货 →」）：
 *   由本文件按 `kind` 去拉各模块**已有的列表端点**（带状态筛选），每类取前 2 条。
 *   纯前端聚合，不改后端（后端冻结）。
 *
 * ## 为什么不在后端加字段
 *
 * `todos.ts` 的契约写明「本端点只给笔数」。要单据级只有两条路：① 解冻后端加字段；
 * ② 前端按 kind 拉各自列表。用户 12-02 拍板「按 #435 要求来」＝要单据级，后端冻结下走 ②。
 *
 * ## 覆盖不到的一类（诚实降级，不臆造）
 *
 * `cost_adjustment_pending`：`costAdjustmentApi.list(batchId, …)` 是**批次级**接口，
 * 没有「按公司拉全部待审批成本调整」的端点 → 该类别保留类别级展示，不硬拼。
 */

/** 单个单据级待办（稿子 `.todo` 行：单号 + 对方/批次 + 动作箭头）。 */
export interface TodoDoc {
  readonly kind: string;
  readonly id: string;
  /** 单号（`.todo` 的 `<b>`）。 */
  readonly docNo: string;
  /** 对方 / 批次（`.todo` 的 `<small>`）。 */
  readonly party: string;
  /** 右侧动作（「去审批 →」）。 */
  readonly action: string;
  /** 跳转路由 id。 */
  readonly routeId: string;
}

/** 每个 kind 最多取几条（一屏放得下，超出部分由类别笔数兜底）。 */
const PER_KIND = 2;

const ACTION_LABEL: Record<string, string> = {
  settlement_pending: '去审批',
  stocktake_pending: '去审批',
  cost_adjustment_pending: '去审批',
  customer_return_pending: '去审批',
  supplier_return_pending: '去审批',
  processing_pending: '到货确认',
  inventory_alert: '去看批次',
};

/** todoDocs 用到的各模块列表方法（可注入，便于单测）。 */
export interface TodoDocDeps {
  readonly settlements: () => Promise<{ items: readonly { id: string; orderNo: string; sourceDocType: string }[] }>;
  readonly stocktakes: () => Promise<{ items: readonly { id: string; stocktakeNo: string; batchId: string }[] }>;
  readonly customerReturns: () => Promise<{ items: readonly { id: string; returnNo: string; originalSalesOrderId: string }[] }>;
  readonly supplierReturns: () => Promise<{ items: readonly { id: string; returnNo: string; originalPurchaseOrderId: string }[] }>;
  readonly processing: () => Promise<{ items: readonly { id: string; orderNo: string; processorName?: string | null }[] }>;
  readonly alerts: () => Promise<{ items: readonly { batchId: string; batchNo: string; productName: string }[] }>;
  readonly costAdjustments: null;
}

/** 真实依赖：各模块的列表端点（带状态筛选，每类最多 PER_KIND 条）。 */
function defaultDeps(companyId: string | undefined): TodoDocDeps {
  return {
    settlements: () => settlementsApi.list({ companyId, status: '待确认', limit: PER_KIND }),
    stocktakes: () => inventoryApi.listStocktakes({ companyId, status: '待审批', limit: PER_KIND }),
    customerReturns: () => reversalsApi.listCustomerReturns({ companyId, status: '进行中', limit: PER_KIND }),
    supplierReturns: () => reversalsApi.listSupplierReturns({ companyId, status: '进行中', limit: PER_KIND }),
    processing: () => processingApi.list({ companyId, status: '在途', limit: PER_KIND }),
    alerts: () => (companyId ? inventoryApi.listAlerts(companyId) : Promise.resolve({ items: [] })),
    costAdjustments: null,
  };
}

/** 单类拉取失败（403 无权限 / 网络）静默跳过，不让整页报错。 */
async function safe<T>(task: () => Promise<T>): Promise<T | null> {
  try {
    return await task();
  } catch {
    return null;
  }
}

export function createWorkbenchApi(client: ApiClient = apiClient) {
  return {
    /**
     * 待办笔数（类别级）。
     *
     * 返回的是**笔数**不是金额 —— 后端刻意只回 `count`（D89：避免绕过 `view_price`）。
     * 也**不保证覆盖全部类别**：后端按「该条目声明的动作」逐条判权限，
     * 所以前端不要拿 `items.length` 当「一共有几类待办」用。
     */
    todos: () => client.get<TodoList>('/todos'),

    /**
     * 待办单据级明细（#525）。
     *
     * @param companyId 当前公司；不传 = 全部可见公司（服务端按权限收口）。
     * @param kinds `/todos` 返回的类别，只拉 `count > 0` 的，避免空拉。
     */
    async todoDocs(
      companyId: string | undefined,
      kinds: readonly TodoItem[],
      deps: TodoDocDeps = defaultDeps(companyId),
    ): Promise<TodoDoc[]> {
      const wanted = new Set(kinds.filter((item) => item.count > 0).map((item) => item.kind));
      if (wanted.size === 0) return [];

      const tasks: Promise<TodoDoc[]>[] = [];

      if (wanted.has('settlement_pending')) {
        tasks.push(
          safe(async () => {
            const page = await deps.settlements();
            return page.items.slice(0, PER_KIND).map((order) => ({
              kind: 'settlement_pending',
              id: order.id,
              docNo: order.orderNo,
              party: `来源 ${order.sourceDocType}`,
              action: ACTION_LABEL.settlement_pending ?? '去处理',
              routeId: 'settlements',
            }));
          }).then((rows) => rows ?? []),
        );
      }

      if (wanted.has('stocktake_pending')) {
        tasks.push(
          safe(async () => {
            const page = await deps.stocktakes();
            return page.items.slice(0, PER_KIND).map((item) => ({
              kind: 'stocktake_pending',
              id: item.id,
              docNo: item.stocktakeNo,
              party: `批次 ${item.batchId.slice(0, 8)}`,
              action: ACTION_LABEL.stocktake_pending ?? '去处理',
              routeId: 'stocktakes',
            }));
          }).then((rows) => rows ?? []),
        );
      }

      if (wanted.has('customer_return_pending')) {
        tasks.push(
          safe(async () => {
            const page = await deps.customerReturns();
            return page.items.slice(0, PER_KIND).map((item) => ({
              kind: 'customer_return_pending',
              id: item.id,
              docNo: item.returnNo,
              party: `原单 ${item.originalSalesOrderId.slice(0, 8)}`,
              action: ACTION_LABEL.customer_return_pending ?? '去处理',
              routeId: 'reversals',
            }));
          }).then((rows) => rows ?? []),
        );
      }

      if (wanted.has('supplier_return_pending')) {
        tasks.push(
          safe(async () => {
            const page = await deps.supplierReturns();
            return page.items.slice(0, PER_KIND).map((item) => ({
              kind: 'supplier_return_pending',
              id: item.id,
              docNo: item.returnNo,
              party: `原单 ${item.originalPurchaseOrderId.slice(0, 8)}`,
              action: ACTION_LABEL.supplier_return_pending ?? '去处理',
              routeId: 'reversals',
            }));
          }).then((rows) => rows ?? []),
        );
      }

      if (wanted.has('processing_pending')) {
        tasks.push(
          safe(async () => {
            const page = await deps.processing();
            return page.items.slice(0, PER_KIND).map((item) => ({
              kind: 'processing_pending',
              id: item.id,
              docNo: item.orderNo,
              party: item.processorName ?? '加工厂',
              action: ACTION_LABEL.processing_pending ?? '去处理',
              routeId: 'processing-orders',
            }));
          }).then((rows) => rows ?? []),
        );
      }

      if (wanted.has('inventory_alert')) {
        tasks.push(
          safe(async () => {
            const alerts = await deps.alerts();
            return alerts.items.slice(0, PER_KIND).map((item) => ({
              kind: 'inventory_alert',
              id: item.batchId,
              docNo: item.batchNo,
              party: item.productName,
              action: ACTION_LABEL.inventory_alert ?? '去处理',
              routeId: 'inventory',
            }));
          }).then((rows) => rows ?? []),
        );
      }

      // cost_adjustment_pending 故意不拉：见文件头「覆盖不到的一类」。

      const groups = await Promise.all(tasks);
      return groups.flat();
    },
  };
}

export const workbenchApi = createWorkbenchApi();

export const workbenchKeys = {
  todos: ['workbench', 'todos'] as const,
  todoDocs: (companyId: string | undefined) => ['workbench', 'todo-docs', companyId] as const,
};

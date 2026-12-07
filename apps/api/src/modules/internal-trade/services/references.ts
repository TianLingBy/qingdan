import type { SqlClient } from '../../../platform/db/client.js';
import type {
  DownstreamReferenceQuery,
  ServiceRegistry,
} from '../../../platform/services/registry.js';

/**
 * internal-trade 对 inventory 暴露的「批次下游引用」只读端口（Issue #163 / D70 / R2-3）。
 *
 * 覆盖 N 内部交易单引用的批次（`internal_trade_order_line_batch`）：
 *   - 发货前/在途时批次归属 `from_company_id`；
 *   - 到货确认后整批过户归属 `to_company_id`（且对应 C 结算单归属 `to_company_id`）。
 * 因此按 `from_company_id = $2 OR to_company_id = $2` 匹配，已取消的 N 单不算有效引用。
 */
async function findBatchReferences(
  tx: SqlClient,
  query: DownstreamReferenceQuery,
): Promise<ReadonlyArray<{ docType: string; docId: string; status: string }>> {
  const result = await tx.query<{ doc_type: string; doc_id: string; status: string }>(
    `
      SELECT DISTINCT
        'N'::text AS doc_type,
        o.id::text AS doc_id,
        o.status
      FROM internal_trade_order_line_batch lb
      JOIN internal_trade_order o
        ON o.id = lb.order_id
       AND o.tenant_id = lb.tenant_id
      WHERE lb.tenant_id = $1
        AND (o.from_company_id = $2::uuid OR o.to_company_id = $2::uuid)
        AND lb.batch_id = $3::uuid
        AND o.status <> '已取消'
    `,
    [query.tenantId, query.companyId, query.batchId],
  );
  return result.rows.map((row) => ({
    docType: row.doc_type,
    docId: row.doc_id,
    status: row.status,
  }));
}

/** internal-trade 对外端口实现（下游引用聚合，D70 / R2-3）。 */
export const internalTradeReferenceServices: Pick<ServiceRegistry, 'internalTradeReferences'> = {
  internalTradeReferences: { module: 'internal-trade', findBatchReferences },
};

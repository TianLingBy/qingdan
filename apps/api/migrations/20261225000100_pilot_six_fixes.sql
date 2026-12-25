-- 20261225000100_pilot_six_fixes.sql
-- 试点六项修复（#645）：库存在途占用口径 + 同一批次多加工厂持有明细。
--
-- 背景（#645 试点 3 / 4）：
--   * 原 available_qty 生成列把 pending 与 in_transit 直接抵扣，无法区分在途里
--     哪些是已发出、已占用（N 单发货 / B 材料在途），哪些是仍可被建单占用的在途
--     （A 单到货前 / B 成品回仓前）；导致批次 100、执行占用 40 时 N 发 60 后仍显示
--     可用 40，可再次发货或收货时被原批待执行占用整批拒绝。
--   * inventory_batch.held_by_processor_id 只有一列，同一批次先后发给两家加工厂
--     时最后一次写入覆盖前一家，且撤销一家会把另一家的持有也清掉。
--
-- 口径：
--   * 纯前向追加：新增 outbound_transit_qty 与 inventory_batch_processor_holding，
--     不改历史迁移、不删除已有列；回滚需后续迁移并在确认无新数据后执行。
--   * outbound_transit_qty：在途数量中已由 N 单发货或 B 材料在途占用的部分；
--     必须 0 <= outbound_transit_qty <= in_transit_qty。
--   * available_qty 新公式：
--       inbound - referenced - in_transit
--       - GREATEST(pending - GREATEST(in_transit - outbound_transit_qty, 0), 0)
--     即在途先扣；在途里未被已发出占用的部分（incoming）仍可承接 pending 占用
--     （保留 D94「在途可占用」），超出 incoming 的 pending 才继续扣剩余可用量。
--   * 历史数据回填 outbound：只对能够从来源单据精确计算的在途占用回填：
--       - B 单 materials 在途：processing_order_material_batch.qty 之和；
--       - N 单在途：按各明细行在批次间的均分算法（末批承接 6 位尾差）聚合；
--     回填值按批次 in_transit_qty 封顶，避免历史脏数据让迁移失败；没有来源
--     依据的在途批次保持 outbound=0（保留 D94 可占用语义），不臆造归属。
--   * 加工厂持有明细：按 (批次, 加工厂) 独立记 qty，0 行保留用于成品撤销恢复；
--     旧 held_by_processor_id 保留并按「唯一正持有者」同步，历史无明细的批次不
--     伪造持有数量。

ALTER TABLE inventory_batch
  ADD COLUMN outbound_transit_qty amount NOT NULL DEFAULT 0;

COMMENT ON COLUMN inventory_batch.outbound_transit_qty IS
  '在途量中已由 N 发货 / B 材料在途占用的部分；0 <= outbound <= in_transit（#645 试点 3）';

-- 回填 B 材料在途占用。
WITH b_materials AS (
  SELECT mb.batch_id,
         SUM(mb.qty) AS qty
    FROM processing_order o
    JOIN processing_order_material_batch mb
      ON mb.order_id = o.id
     AND mb.tenant_id = o.tenant_id
   WHERE o.status = '在途'
     AND o.transit_stage = 'materials'
   GROUP BY mb.batch_id
),
n_lines AS (
  SELECT l.id AS line_id,
         l.qty,
         b.batch_id,
         ROW_NUMBER() OVER (PARTITION BY l.id ORDER BY b.line_no) AS rn,
         COUNT(*) OVER (PARTITION BY l.id) AS batch_count
    FROM internal_trade_order o
    JOIN internal_trade_order_line l
      ON l.order_id = o.id
     AND l.tenant_id = o.tenant_id
    JOIN internal_trade_order_line_batch b
      ON b.order_line_id = l.id
     AND b.tenant_id = o.tenant_id
   WHERE o.status = '在途'
),
n_parts AS (
  SELECT batch_id,
         CASE
           WHEN rn = batch_count
             THEN qty - TRUNC(qty / batch_count, 6) * (batch_count - 1)
           ELSE TRUNC(qty / batch_count, 6)
         END AS qty
    FROM n_lines
),
n_totals AS (
  SELECT batch_id, SUM(qty) AS qty
    FROM n_parts
   GROUP BY batch_id
),
backfill AS (
  SELECT batch_id, SUM(qty) AS qty
    FROM (
      SELECT batch_id, qty FROM b_materials
      UNION ALL
      SELECT batch_id, qty FROM n_totals
    ) all_outbound
   GROUP BY batch_id
)
UPDATE inventory_batch b
   SET outbound_transit_qty = LEAST(b.in_transit_qty, backfill.qty)
  FROM backfill
 WHERE b.id = backfill.batch_id;

ALTER TABLE inventory_batch
  ADD CONSTRAINT inventory_batch_outbound_transit_qty_check
  CHECK (outbound_transit_qty >= 0 AND outbound_transit_qty <= in_transit_qty);

-- 重建可用量生成列（D94 + #645 试点 3）：
-- 在途仍先扣；incoming = in_transit - outbound 仍可承接 pending。
ALTER TABLE inventory_batch
  DROP CONSTRAINT IF EXISTS inventory_batch_available_qty_nonnegative;

ALTER TABLE inventory_batch
  DROP COLUMN available_qty;

ALTER TABLE inventory_batch
  ADD COLUMN available_qty amount GENERATED ALWAYS AS (
    inbound_qty
    - referenced_qty
    - in_transit_qty
    - GREATEST(
        pending_execution_qty
        - GREATEST(in_transit_qty - outbound_transit_qty, 0::amount),
        0::amount
      )
  ) STORED;

ALTER TABLE inventory_batch
  ADD CONSTRAINT inventory_batch_available_qty_nonnegative
  CHECK (available_qty >= 0);

-- 同一批次多加工厂持有明细。
CREATE TABLE inventory_batch_processor_holding (
  tenant_id uuid NOT NULL REFERENCES tenant (id),
  company_id uuid NOT NULL REFERENCES company (id),
  batch_id uuid NOT NULL REFERENCES inventory_batch (id) ON DELETE CASCADE,
  processor_id uuid NOT NULL REFERENCES processor (id) ON DELETE CASCADE,
  qty amount NOT NULL DEFAULT 0 CHECK (qty >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, batch_id, processor_id)
);

CREATE INDEX inventory_batch_processor_holding_batch_idx
  ON inventory_batch_processor_holding (tenant_id, company_id, batch_id);
CREATE INDEX inventory_batch_processor_holding_processor_idx
  ON inventory_batch_processor_holding (tenant_id, company_id, processor_id);

CREATE FUNCTION inventory_batch_processor_holding_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_batch_processor_holding_touch_updated_at
BEFORE UPDATE ON inventory_batch_processor_holding
FOR EACH ROW
EXECUTE FUNCTION inventory_batch_processor_holding_touch_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON inventory_batch_processor_holding TO qingdan_app;

ALTER TABLE inventory_batch_processor_holding ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_batch_processor_holding FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON inventory_batch_processor_holding;
CREATE POLICY tenant_isolation ON inventory_batch_processor_holding
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

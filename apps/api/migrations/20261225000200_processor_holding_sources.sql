-- 20261225000200_processor_holding_sources.sql
-- 试点六项修复（#645）补充：加工厂持有按来源单据拆分。
--
-- 背景：
--   * 只有 (批次, 加工厂) 聚合持有量时，无法知道某张 B 单实际持有多少；
--     同批同厂另一张未发料 B 单直接完成 / 成品发运会按厂扣减，把别的单
--     已发在途或已到厂的持有扣掉；成品撤销又会按厂盲加，把没发过的料
--     算成厂内持有。
--   * 同一张 B 单材料到厂后再次发料，聚合持有会再累加一份，造成翻倍。
--   * A 单采购直发在加工厂形成直接持有后，同厂 B 单直接完成 / 成品发运
--     没有扣减这份持有；两单先后消耗后撤销时也需知道每张 B 单实际吃掉了
--     哪张 A 单多少，不能用聚合 consumed_qty 盲恢复。
--
-- 口径：
--   * 前向追加 inventory_batch_processor_holding_source，主键包含来源单据，
--     记录来源总持有 qty 与已消耗 consumed_qty（当前持有 = qty - consumed_qty）。
--     通过复合外键挂在聚合持有行上并 ON DELETE CASCADE：撤销批次 / 清理测试
--     删除聚合行时，来源明细随之清理。
--   * 追加 inventory_batch_processor_holding_consumption 记录「哪张 B 单实际
--     消耗了哪张 A 单多少」，供成品撤销按本单实际消耗精确恢复；B 单来源明细
--     仍用 consumed_qty 汇总，消费明细随来源行级联清理。
--   * 聚合表 inventory_batch_processor_holding 继续作为 UI / 契约读模型，
--     其 qty 仍等于各来源持有 + 历史未归属明的存量；旧 held_by_processor_id
--     仍按「唯一正持有者」同步。
--   * 历史回填只回填能从来源单据精确确定的数量：现存的 B 单 materials 在途
--     （processing_order.status='在途' AND transit_stage='materials'）按
--     processing_order_material_batch.qty 精确恢复来源持有与聚合持有；
--     旧 held_by_processor_id / 历史无来源明细的聚合存量不伪造归属或数量。
--     回填聚合使用 GREATEST，避免与已存在的同来源聚合重复累加。
--   * 回滚需后续迁移并在确认新表无业务数据后执行；本迁移不修改历史迁移。

CREATE TABLE inventory_batch_processor_holding_source (
  tenant_id uuid NOT NULL REFERENCES tenant (id),
  company_id uuid NOT NULL REFERENCES company (id),
  batch_id uuid NOT NULL,
  processor_id uuid NOT NULL,
  source_doc_type text NOT NULL CHECK (source_doc_type IN ('A', 'B')),
  source_doc_id uuid NOT NULL,
  qty amount NOT NULL CHECK (qty >= 0),
  consumed_qty amount NOT NULL DEFAULT 0 CHECK (consumed_qty >= 0 AND consumed_qty <= qty),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, batch_id, processor_id, source_doc_type, source_doc_id),
  CONSTRAINT inventory_batch_processor_holding_source_holding_fk
    FOREIGN KEY (tenant_id, company_id, batch_id, processor_id)
    REFERENCES inventory_batch_processor_holding (tenant_id, company_id, batch_id, processor_id)
    ON DELETE CASCADE
);

CREATE INDEX inventory_batch_processor_holding_source_doc_idx
  ON inventory_batch_processor_holding_source (tenant_id, company_id, source_doc_type, source_doc_id);
CREATE INDEX inventory_batch_processor_holding_source_processor_idx
  ON inventory_batch_processor_holding_source (tenant_id, company_id, processor_id);

CREATE TRIGGER inventory_batch_processor_holding_source_touch_updated_at
BEFORE UPDATE ON inventory_batch_processor_holding_source
FOR EACH ROW
EXECUTE FUNCTION inventory_batch_processor_holding_touch_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON inventory_batch_processor_holding_source TO qingdan_app;

ALTER TABLE inventory_batch_processor_holding_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_batch_processor_holding_source FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON inventory_batch_processor_holding_source;
CREATE POLICY tenant_isolation ON inventory_batch_processor_holding_source
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 每张 B 单对 A 单采购直发持有的实际消耗归因，撤销时只恢复本单对应的行。
CREATE TABLE inventory_batch_processor_holding_consumption (
  tenant_id uuid NOT NULL REFERENCES tenant (id),
  company_id uuid NOT NULL REFERENCES company (id),
  batch_id uuid NOT NULL,
  processor_id uuid NOT NULL,
  source_doc_type text NOT NULL CHECK (source_doc_type IN ('A', 'B')),
  source_doc_id uuid NOT NULL,
  consumer_doc_type text NOT NULL CHECK (consumer_doc_type IN ('A', 'B')),
  consumer_doc_id uuid NOT NULL,
  qty amount NOT NULL CHECK (qty > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, batch_id, processor_id,
               source_doc_type, source_doc_id, consumer_doc_type, consumer_doc_id),
  CONSTRAINT inventory_batch_processor_holding_consumption_source_fk
    FOREIGN KEY (tenant_id, company_id, batch_id, processor_id, source_doc_type, source_doc_id)
    REFERENCES inventory_batch_processor_holding_source
      (tenant_id, company_id, batch_id, processor_id, source_doc_type, source_doc_id)
    ON DELETE CASCADE
);

CREATE INDEX inventory_batch_processor_holding_consumption_consumer_idx
  ON inventory_batch_processor_holding_consumption
     (tenant_id, company_id, consumer_doc_type, consumer_doc_id);
CREATE INDEX inventory_batch_processor_holding_consumption_source_idx
  ON inventory_batch_processor_holding_consumption
     (tenant_id, company_id, source_doc_type, source_doc_id);

CREATE TRIGGER inventory_batch_processor_holding_consumption_touch_updated_at
BEFORE UPDATE ON inventory_batch_processor_holding_consumption
FOR EACH ROW
EXECUTE FUNCTION inventory_batch_processor_holding_touch_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON inventory_batch_processor_holding_consumption TO qingdan_app;

ALTER TABLE inventory_batch_processor_holding_consumption ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_batch_processor_holding_consumption FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON inventory_batch_processor_holding_consumption;
CREATE POLICY tenant_isolation ON inventory_batch_processor_holding_consumption
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 回填现存的 B 单 materials 在途：先补聚合持有（保持来源明细外键可落），再补来源明细。
WITH live_b AS (
  SELECT o.tenant_id,
         o.company_id,
         mb.batch_id,
         o.processor_id,
         o.id AS source_doc_id,
         SUM(mb.qty) AS qty
    FROM processing_order o
    JOIN processing_order_material_batch mb
      ON mb.order_id = o.id
     AND mb.tenant_id = o.tenant_id
   WHERE o.status = '在途'
     AND o.transit_stage = 'materials'
   GROUP BY o.tenant_id, o.company_id, mb.batch_id, o.processor_id, o.id
)
INSERT INTO inventory_batch_processor_holding (tenant_id, company_id, batch_id, processor_id, qty)
SELECT tenant_id, company_id, batch_id, processor_id, SUM(qty)
  FROM live_b
 GROUP BY tenant_id, company_id, batch_id, processor_id
ON CONFLICT (tenant_id, company_id, batch_id, processor_id)
DO UPDATE SET qty = GREATEST(inventory_batch_processor_holding.qty, EXCLUDED.qty);

WITH live_b AS (
  SELECT o.tenant_id,
         o.company_id,
         mb.batch_id,
         o.processor_id,
         o.id AS source_doc_id,
         SUM(mb.qty) AS qty
    FROM processing_order o
    JOIN processing_order_material_batch mb
      ON mb.order_id = o.id
     AND mb.tenant_id = o.tenant_id
   WHERE o.status = '在途'
     AND o.transit_stage = 'materials'
   GROUP BY o.tenant_id, o.company_id, mb.batch_id, o.processor_id, o.id
)
INSERT INTO inventory_batch_processor_holding_source
  (tenant_id, company_id, batch_id, processor_id, source_doc_type, source_doc_id, qty, consumed_qty)
SELECT tenant_id, company_id, batch_id, processor_id, 'B', source_doc_id, qty, 0
  FROM live_b;

-- 回填后按聚合持有重算受影响批次的旧单列（唯一正持有者才落值）。
WITH affected AS (
  SELECT DISTINCT tenant_id, company_id, batch_id
    FROM inventory_batch_processor_holding_source
   WHERE source_doc_type = 'B'
),
holders AS (
  SELECT h.tenant_id,
         h.company_id,
         h.batch_id,
         CASE
           WHEN count(*) FILTER (WHERE h.qty > 0::amount) = 1
             THEN min(h.processor_id::text) FILTER (WHERE h.qty > 0::amount)
           ELSE NULL
         END AS holder
    FROM inventory_batch_processor_holding h
    JOIN affected a
      ON a.tenant_id = h.tenant_id
     AND a.company_id = h.company_id
     AND a.batch_id = h.batch_id
   GROUP BY h.tenant_id, h.company_id, h.batch_id
)
UPDATE inventory_batch b
   SET held_by_processor_id = holders.holder::uuid
  FROM holders
 WHERE b.tenant_id = holders.tenant_id
   AND b.company_id = holders.company_id
   AND b.id = holders.batch_id;

-- 20261210000200_inventory_batch_split.sql
-- P1-02：内部交易部分收货不再改写整批归属，改为拆批。
--
-- 原实现把到货数量直接落在原批上（改 company_id 并减 in_transit_qty），
-- 部分收货或同批多张在途单时会把原公司余量、同批其它在途单一并改归属。
-- 新口径（用户 2026-12-10 拍板，见 docs/decisions.md D112）：
--   * 允许拆批；
--   * 余量保留原批号；
--   * 接收公司为收货数量生成可追溯的新批号；
--   * 两张在途单可分别收货。
-- 新批通过 split_from_batch_id 关联原批、split_order_id 关联产生它的 N 单。
--
-- 兼容历史数据：两列均可空，历史批次无需回填。
-- 历史迁移（0001-20261210000100）一律不改，本文件纯前向追加，回滚靠后续迁移。

ALTER TABLE inventory_batch
  ADD COLUMN IF NOT EXISTS split_from_batch_id uuid
    REFERENCES inventory_batch (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS split_order_id uuid
    REFERENCES internal_trade_order (id) ON DELETE RESTRICT;

COMMENT ON COLUMN inventory_batch.split_from_batch_id IS
  '拆批来源：从哪个原批拆出；NULL = 非拆批批次。余量留在原批、新批指向原批（D112 / P1-02）';
COMMENT ON COLUMN inventory_batch.split_order_id IS
  '产生本拆批的内部交易单 N；NULL = 非拆批批次。用于按单追溯收货数量（D112 / P1-02）';

-- 拆批要么两列都填、要么都空（历史批次与整批批次都合法）；拆批不得指向自身。
-- 用 DO 块幂等加约束（PG 无 ADD CONSTRAINT IF NOT EXISTS，与 20261118040000 同款）。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_batch_split_link_consistent'
  ) THEN
    ALTER TABLE inventory_batch
      ADD CONSTRAINT inventory_batch_split_link_consistent
      CHECK ((split_from_batch_id IS NULL) = (split_order_id IS NULL));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_batch_split_not_self'
  ) THEN
    ALTER TABLE inventory_batch
      ADD CONSTRAINT inventory_batch_split_not_self
      CHECK (split_from_batch_id IS NULL OR split_from_batch_id <> id);
  END IF;
END
$$;

-- 反向追溯两个方向都要能走索引（部分索引跳过绝大多数 NULL 行，拆批是少数派）：
--   * 「谁从原批拆出」（WHERE split_from_batch_id = $origin）；
--   * 「某张 N 单拆出了哪些批」（WHERE split_order_id = $order）。
CREATE INDEX IF NOT EXISTS inventory_batch_split_from_batch_idx
  ON inventory_batch (tenant_id, split_from_batch_id)
  WHERE split_from_batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inventory_batch_split_order_idx
  ON inventory_batch (tenant_id, split_order_id)
  WHERE split_order_id IS NOT NULL;

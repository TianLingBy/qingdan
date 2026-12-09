-- #605 / #612：开发者主账号单公司只读（销售 / 采购 / 库存批次）固定读函数。
--
-- 会话、选户、获准公司与本次选择标识由 001 的 developer_read_context(..., 'assert', ...)
-- 统一校验；本函数只按已验证的 tenant/company 投影白名单字段，不查价格、金额、成本、
-- 经手人、联系方式、商品与客户等敏感列，也不做任何写入、审计或导出。
-- 审计由调用层在同一事务内完成。
--
-- 内部投影函数；app 和 writer 均不可直接执行，只能由记录审计的 dispatch 调用。
--
-- 输出（显式白名单，不 SELECT *）：
--   sales-list / purchase-list  {items:[{id, number, status}]}
--   sales-detail / purchase-detail  {id, number, status, lines:[{lineNo, quantity}]}
--   batches-list  {items:[{id, number, availableQty}]}
--   batches-detail  {id, number, availableQty, remainingQty}
-- 数量一律 numeric(18,6) 的 decimal 字符串（trim_scale 去掉尾零），lineNo 为 integer。
-- 列表一律 id ASC；after 只接受本户本公司真实存在的 anchor；limit 只收 1..100。
-- 详情按 (id, tenant_id, company_id) 定位，错户 / 错公司 / 不存在统一 NOT_FOUND(P0002)。

CREATE FUNCTION developer_business_read(
  p_account uuid,
  p_session uuid,
  p_op text,
  p_tenant uuid,
  p_company uuid,
  p_selection uuid,
  p_id uuid,
  p_after uuid,
  p_limit integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_number text;
  v_status text;
  v_available text;
  v_remaining text;
  v_lines jsonb;
  v_items jsonb;
BEGIN
  -- 第一步固定走 001：不存在、无效或过期会话、越权选户/公司/选择一律由其拒绝。
  PERFORM public.developer_read_context(
    p_account, p_session, 'assert', p_tenant, p_company, p_selection
  );

  IF p_tenant IS NULL OR p_company IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- FORCE RLS：函数内同步已验证租户；下面的显式 tenant_id/company_id 仍是第一道防线。
  PERFORM set_config('app.tenant_id', p_tenant::text, true);

  IF p_op IS NULL OR p_op NOT IN (
    'sales-list', 'sales-detail',
    'purchase-list', 'purchase-detail',
    'batches-list', 'batches-detail'
  ) THEN
    RAISE EXCEPTION 'INVALID_OPERATION' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.company c
    WHERE c.id = p_company AND c.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  -- 销售单 -------------------------------------------------------------------
  IF p_op = 'sales-list' THEN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
      RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
    END IF;
    IF p_after IS NOT NULL THEN
      PERFORM 1 FROM public.sales_order o
        WHERE o.id = p_after AND o.tenant_id = p_tenant AND o.company_id = p_company;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('id', x.id, 'number', x.order_no, 'status', x.status)
               ORDER BY x.id
             ),
             '[]'::jsonb
           )
      INTO v_items
      FROM (
        SELECT o.id, o.order_no, o.status
          FROM public.sales_order o
         WHERE o.tenant_id = p_tenant
           AND o.company_id = p_company
           AND (p_after IS NULL OR o.id > p_after)
         ORDER BY o.id ASC
         LIMIT p_limit
      ) x;

    RETURN jsonb_build_object('items', v_items);

  ELSIF p_op = 'sales-detail' THEN
    SELECT o.order_no, o.status
      INTO v_number, v_status
      FROM public.sales_order o
     WHERE o.id = p_id AND o.tenant_id = p_tenant AND o.company_id = p_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('lineNo', l.line_no, 'quantity', trim_scale(l.qty)::text)
               ORDER BY l.line_no
             ),
             '[]'::jsonb
           )
      INTO v_lines
      FROM public.sales_order_line l
     WHERE l.order_id = p_id
       AND l.tenant_id = p_tenant
       AND l.company_id = p_company;

    RETURN jsonb_build_object(
      'id', p_id, 'number', v_number, 'status', v_status, 'lines', v_lines
    );

  -- 采购单 -------------------------------------------------------------------
  ELSIF p_op = 'purchase-list' THEN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
      RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
    END IF;
    IF p_after IS NOT NULL THEN
      PERFORM 1 FROM public.purchase_order o
        WHERE o.id = p_after AND o.tenant_id = p_tenant AND o.company_id = p_company;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('id', x.id, 'number', x.order_no, 'status', x.status)
               ORDER BY x.id
             ),
             '[]'::jsonb
           )
      INTO v_items
      FROM (
        SELECT o.id, o.order_no, o.status
          FROM public.purchase_order o
         WHERE o.tenant_id = p_tenant
           AND o.company_id = p_company
           AND (p_after IS NULL OR o.id > p_after)
         ORDER BY o.id ASC
         LIMIT p_limit
      ) x;

    RETURN jsonb_build_object('items', v_items);

  ELSIF p_op = 'purchase-detail' THEN
    SELECT o.order_no, o.status
      INTO v_number, v_status
      FROM public.purchase_order o
     WHERE o.id = p_id AND o.tenant_id = p_tenant AND o.company_id = p_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('lineNo', l.line_no, 'quantity', trim_scale(l.qty)::text)
               ORDER BY l.line_no
             ),
             '[]'::jsonb
           )
      INTO v_lines
      FROM public.purchase_order_line l
     WHERE l.order_id = p_id
       AND l.tenant_id = p_tenant
       AND l.company_id = p_company;

    RETURN jsonb_build_object(
      'id', p_id, 'number', v_number, 'status', v_status, 'lines', v_lines
    );

  -- 库存批次 -----------------------------------------------------------------
  ELSIF p_op = 'batches-list' THEN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
      RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
    END IF;
    IF p_after IS NOT NULL THEN
      PERFORM 1 FROM public.inventory_batch b
        WHERE b.id = p_after AND b.tenant_id = p_tenant AND b.company_id = p_company;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('id', x.id, 'number', x.batch_no, 'availableQty', x.available_qty)
               ORDER BY x.id
             ),
             '[]'::jsonb
           )
      INTO v_items
      FROM (
        SELECT b.id, b.batch_no, trim_scale(b.available_qty)::text AS available_qty
          FROM public.inventory_batch b
         WHERE b.tenant_id = p_tenant
           AND b.company_id = p_company
           AND (p_after IS NULL OR b.id > p_after)
         ORDER BY b.id ASC
         LIMIT p_limit
      ) x;

    RETURN jsonb_build_object('items', v_items);

  ELSE
    -- batches-detail
    SELECT b.batch_no,
           trim_scale(b.available_qty)::text,
           trim_scale(b.remaining_qty)::text
      INTO v_number, v_available, v_remaining
      FROM public.inventory_batch b
     WHERE b.id = p_id AND b.tenant_id = p_tenant AND b.company_id = p_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    RETURN jsonb_build_object(
      'id', p_id, 'number', v_number,
      'availableQty', v_available, 'remainingQty', v_remaining
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION developer_business_read(
  uuid, uuid, text, uuid, uuid, uuid, uuid, uuid, integer
) FROM PUBLIC, qingdan_tenant_writer, qingdan_app;

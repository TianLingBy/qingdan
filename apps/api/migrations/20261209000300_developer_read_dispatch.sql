-- #605：唯一可执行入口。列投影、选择状态变更和本人审计同事务，不允许调用方绕过审计。
CREATE FUNCTION developer_read_dispatch(
  p_account uuid, p_session uuid, p_op text, p_tenant uuid, p_company uuid, p_selection uuid,
  p_id uuid, p_after uuid, p_limit int, p_request_id text, p_source text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_data jsonb;
  v_error text;
  v_tenant uuid := p_tenant;
  v_company uuid := p_company;
BEGIN
  -- 所有生产调用均由 HTTP 层验证独立开发者 Cookie；内部函数还要按 session 重新验权。
  IF p_op IN ('tenants','tenant','companies','company','clear',
              'sales-list','sales-detail','purchase-list','purchase-detail','batches-list','batches-detail') THEN
    BEGIN
      IF p_op IN ('tenants','tenant','companies','company','clear') THEN
        IF p_op='clear' THEN
          SELECT s.tenant_id,s.company_id INTO v_tenant,v_company
            FROM public.developer_read_selection s
            WHERE s.session_id=p_session AND s.selection_id=p_selection;
        END IF;
        v_data := public.developer_read_context(p_account,p_session,p_op,p_tenant,p_company,p_selection);
      ELSE
        v_data := public.developer_business_read(p_account,p_session,p_op,p_tenant,p_company,p_selection,p_id,p_after,p_limit);
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN v_error := 'FORBIDDEN';
              WHEN no_data_found THEN v_error := 'NOT_FOUND';
    END;
  ELSE
    RAISE EXCEPTION '不支持的读取操作' USING ERRCODE='42501';
  END IF;

  -- 审计失败直接回滚，不捕获、不降级、不返回数据。拒绝以 envelope 返回，先提交拒绝审计。
  -- 内部 op 仍是 sales-list 等旧值；审计 action 必须与对外点分 operationId 完全相等。
  PERFORM public.audit_append_unscoped(gen_random_uuid(),clock_timestamp(),NULL,NULL,'platform',
    'platform:' || p_account::text,p_session::text,p_source,
    'developer_business.' || replace(p_op, '-', '.'),
    'developer_business',coalesce(p_id,v_company,v_tenant)::text,
    jsonb_strip_nulls(jsonb_build_object('tenantId',v_tenant,'companyId',v_company)),
    CASE WHEN v_error IS NULL THEN 'success' ELSE 'fail' END,v_error,p_request_id,NULL,NULL,NULL,NULL,false);
  IF v_error IS NOT NULL THEN RETURN jsonb_build_object('ok',false,'code',v_error); END IF;
  RETURN jsonb_build_object('ok',true,'data',v_data);
END;
$$;
REVOKE ALL ON FUNCTION developer_read_dispatch(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_read_dispatch(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int,text,text) TO qingdan_tenant_writer;

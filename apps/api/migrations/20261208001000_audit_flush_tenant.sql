-- #600 审计修复：租户 outbox → audit_log 的搬运改为固定 SECURITY DEFINER 函数。
-- 背景：应用角色 qingdan_app 只有 audit_log 的 INSERT（无 SELECT），
-- 现有 INSERT…SELECT…ON CONFLICT(id) DO NOTHING / RETURNING / 兜底 SELECT id 会 42501，
-- 导致登录成功写审计后 flush 500。函数按事务内 app.tenant_id 严格限定行，幂等且校验存在。
CREATE FUNCTION audit_flush_tenant(p_audit_id uuid) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  v_inserted integer;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'audit_flush_tenant 需要事务内 app.tenant_id' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.audit_log (
    id, occurred_at, tenant_id, company_id, actor_type, actor_id, credential_id,
    source, action, object_type, object_id, changes, result, error_code, request_id,
    ip, user_agent, reason, business_txn_id, dry_run
  )
  SELECT id, occurred_at, tenant_id, company_id, actor_type, actor_id, credential_id,
         source, action, object_type, object_id, changes, result, error_code, request_id,
         ip, user_agent, reason, business_txn_id, dry_run
    FROM public.audit_outbox
   WHERE id = p_audit_id AND tenant_id = v_tenant
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted = 0 THEN
    -- 幂等路径：只允许本租户已存在的同 id 行；否则视为 outbox 丢失/租户不匹配。
    PERFORM 1 FROM public.audit_log WHERE id = p_audit_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN
      RAISE EXCEPTION '审计搬运失败：outbox 与 audit_log 都找不到 %', p_audit_id;
    END IF;
    -- 若 outbox 行还在（上次搬到一半），删除也必须限定本租户。
    DELETE FROM public.audit_outbox WHERE id = p_audit_id AND tenant_id = v_tenant;
    RETURN true;
  END IF;

  DELETE FROM public.audit_outbox WHERE id = p_audit_id AND tenant_id = v_tenant;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION audit_flush_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_flush_tenant(uuid) TO qingdan_app;

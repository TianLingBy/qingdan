-- #600 B2 收尾：整户暂停/恢复只作废「本户的登录凭证」。
--
-- 背景：login_code 同时承载两种用途——
--   * purpose='login'：一次性登录码，是会话签发的前置凭证，停用必须作废；
--   * purpose='phone_change'：换绑手机号验证码，由 employee.pending_phone* 授权、
--     需要本人重新登录后自行确认，不属于登录凭证。
-- 原函数按 phone 全量作废，会把同号上别人的换号流程一并清掉。这里把撤销范围
-- 收敛到 purpose='login'，其余逻辑与 20261208000900 完全一致（只替换函数体）。
CREATE OR REPLACE FUNCTION developer_set_tenant_status(
  p_account_id uuid,
  p_session_id uuid,
  p_tenant_id uuid,
  p_status text,
  p_expected_version integer,
  p_request_id text,
  p_source text DEFAULT 'api'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant public.tenant%ROWTYPE;
  v_total int;
  v_active int;
  v_disabled int;
BEGIN
  PERFORM 1 FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id AND s.account_id = p_account_id
     AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
     AND a.status = 'active' AND a.can_update_tenants
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- 与个人停用/凭证签发共用同一把户级咨询锁。
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.customer:' || p_tenant_id::text, 0));
  SELECT * INTO v_tenant FROM public.tenant WHERE id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_tenant.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  -- 同状态幂等：不递增、不重复撤销。
  IF v_tenant.status = p_status THEN
    RETURN jsonb_build_object('tenantId', v_tenant.id, 'name', v_tenant.name,
      'status', v_tenant.status, 'version', v_tenant.version);
  END IF;

  SELECT count(*)::int,
         count(*) FILTER (WHERE status = '在职')::int,
         count(*) FILTER (WHERE status = '停用')::int
    INTO v_total, v_active, v_disabled
    FROM public.employee WHERE tenant_id = p_tenant_id;

  -- 全户撤销（含原已单停员工），不影响其他户/开发者凭证。
  UPDATE public.session SET revoked_at = now()
   WHERE tenant_id = p_tenant_id AND revoked_at IS NULL;
  UPDATE public.api_token SET status = 'revoked', revoked_at = now(), version = version + 1
   WHERE tenant_id = p_tenant_id AND status = 'active';
  -- 只清登录码：换号码（purpose='phone_change'）不是登录凭证，由 pending_phone* 授权、本人确认。
  UPDATE public.login_code lc SET consumed_at = now()
    FROM public.employee e
   WHERE e.tenant_id = p_tenant_id AND lc.phone = e.phone AND lc.consumed_at IS NULL
     AND lc.purpose = 'login';

  UPDATE public.tenant SET status = p_status, version = version + 1
   WHERE id = p_tenant_id AND version = p_expected_version
   RETURNING * INTO v_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;

  PERFORM public.audit_append_unscoped(
    gen_random_uuid(), now(), NULL, NULL, 'platform',
    'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
    CASE WHEN p_status = '停用' THEN 'developer_tenants.customer.suspend'
         ELSE 'developer_tenants.customer.resume' END,
    'tenant', p_tenant_id::text,
    jsonb_build_object('from', CASE WHEN p_status = '停用' THEN '启用' ELSE '停用' END,
                       'to', p_status, 'totalEmployees', v_total,
                       'activeEmployees', v_active, 'disabledEmployees', v_disabled),
    'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
  );

  RETURN jsonb_build_object('tenantId', v_tenant.id, 'name', v_tenant.name,
    'status', v_tenant.status, 'version', v_tenant.version);
END;
$$;

REVOKE ALL ON FUNCTION developer_set_tenant_status(uuid, uuid, uuid, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_set_tenant_status(uuid, uuid, uuid, text, integer, text, text) TO qingdan_tenant_writer;

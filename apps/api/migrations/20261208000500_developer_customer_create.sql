-- #600 B3a：新开轻单客户（tenant）+ 首位客户主账号（employee owner）的受控原子创建。
--
-- 安全边界（当前未发布、未挂路由）：
-- - 应用角色没有 tenant INSERT，本函数也不授权给 qingdan_app；
-- - 仅凭 account_id/session_id 无法证明操作者持有什么凭据（应用角色可读 admin_session），
--   因此不把“记录存在 + 授予列”当作授权边界，也不把可读的 token_hash 传进来充数；
-- - 在专用执行通道/凭据模型落地前，函数只保留 owner 执行，共享运行角色 EXECUTE 已收回。
ALTER TABLE admin_account ADD COLUMN can_create_customer_accounts boolean NOT NULL DEFAULT false;

CREATE FUNCTION developer_create_customer(
  p_account_id uuid,
  p_session_id uuid,
  p_name text,
  p_owner_name text,
  p_phone text,
  p_request_id text,
  p_source text DEFAULT 'api'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant_id uuid := gen_random_uuid();
  v_employee_id uuid := gen_random_uuid();
  v_employee_no text;
BEGIN
  -- 防御性复核（不是授权边界）：会话/账号必须有效且已获得独立 create 授予。
  PERFORM 1
    FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id
     AND s.account_id = p_account_id
     AND s.revoked_at IS NULL
     AND s.expires_at > clock_timestamp()
     AND a.status = 'active'
     AND a.can_create_customer_accounts
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.tenant(id, name, status) VALUES (v_tenant_id, p_name, '启用');

  -- D48：工号以 number_sequence 为唯一真源；开户同一事务占用首号，回滚即退还。
  -- 与 takeEmployeeNo 同键同格式（scope_key = 'employee'，6 位补零）。
  INSERT INTO public.number_sequence(tenant_id, scope_key, last_value)
  VALUES (v_tenant_id, 'employee', 1);
  v_employee_no := lpad('1', 6, '0');

  INSERT INTO public.employee(id, tenant_id, employee_no, name, phone, status, is_owner, version)
  VALUES (v_employee_id, v_tenant_id, v_employee_no, p_owner_name, p_phone, '在职', true, 1);

  -- 审计记录真实开发者与目标 tenant；不写手机号、不做业务数据记录。
  PERFORM public.audit_append_unscoped(
    gen_random_uuid(), now(), NULL, NULL, 'platform',
    'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
    'developer_customer_accounts.customer.create', 'tenant', v_tenant_id::text,
    jsonb_build_object('ownerEmployeeId', v_employee_id), 'success', NULL,
    p_request_id, NULL, NULL, NULL, NULL, false
  );

  RETURN jsonb_build_object(
    'tenantId', v_tenant_id,
    'name', p_name,
    'status', '启用',
    'version', 1,
    'owner', jsonb_build_object(
      'id', v_employee_id,
      'employeeNo', v_employee_no,
      'name', p_owner_name,
      'phoneMasked', left(p_phone, 3) || '****' || right(p_phone, 4),
      'status', '在职',
      'version', 1
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION developer_create_customer(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
-- 当前不授予 qingdan_app：等专用执行通道/凭据模型落地后再评估 EXECUTE。

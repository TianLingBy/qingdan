-- #600 C2：改名（客户名 + 首位 owner 姓名；普通员工姓名）+ 首位 owner 解析修正。
--
-- 授权沿用既有 update（D109/D110）：能停整户就能改客户名；能停员工就能改该户普通员工名。
-- 不新增 scope，两者不互授。写入只走 qingdan_tenant_writer 固定函数，函数内再次独立校验
-- 会话/账号/授权列，并与整户停用、个人停用共用同一把户级 advisory 锁与锁序。

-- 改名：客户名与首位 owner 姓名同一事务同步；公司名/手机号/状态/授权不动。
CREATE FUNCTION developer_rename_tenant(
  p_account_id uuid,
  p_session_id uuid,
  p_tenant_id uuid,
  p_name text,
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
  v_owner uuid;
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

  p_name := btrim(p_name);
  IF length(p_name) < 1 OR length(p_name) > 64 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('developer.customer:' || p_tenant_id::text, 0));
  SELECT * INTO v_tenant FROM public.tenant WHERE id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_tenant.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;

  -- 首位 owner 必须可信（含历史审计证据）；不可信就整笔拒绝，不按名字/排序猜。
  v_owner := public.developer_resolve_primary_owner(p_tenant_id);

  UPDATE public.employee
     SET name = p_name, version = version + 1
   WHERE id = v_owner AND tenant_id = p_tenant_id AND is_owner;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_CHANGED' USING ERRCODE = 'P6001';
  END IF;

  UPDATE public.tenant
     SET name = p_name, version = version + 1
   WHERE id = p_tenant_id AND version = p_expected_version
   RETURNING * INTO v_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;

  PERFORM public.audit_append_unscoped(
    gen_random_uuid(), now(), NULL, NULL, 'platform',
    'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
    'developer_tenants.customer.rename', 'tenant', p_tenant_id::text,
    jsonb_build_object('name', p_name, 'primaryOwnerEmployeeId', v_owner),
    'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
  );

  RETURN jsonb_build_object('tenantId', v_tenant.id, 'name', v_tenant.name, 'version', v_tenant.version);
END;
$$;

-- 普通员工改名：只允许非 owner，目标与版本绑定；跨户与 owner 一律拒绝。
CREATE FUNCTION developer_rename_employee(
  p_account_id uuid,
  p_session_id uuid,
  p_tenant_id uuid,
  p_employee_id uuid,
  p_name text,
  p_expected_version integer,
  p_request_id text,
  p_source text DEFAULT 'api'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_employee public.employee%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id AND s.account_id = p_account_id
     AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
     AND a.status = 'active' AND a.can_update_customer_accounts
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  p_name := btrim(p_name);
  IF length(p_name) < 1 OR length(p_name) > 64 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('developer.customer:' || p_tenant_id::text, 0));
  SELECT * INTO v_employee
    FROM public.employee
   WHERE id = p_employee_id AND tenant_id = p_tenant_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  -- 员工授权绝不能改 owner（含首位/其他 owner）。
  IF v_employee.is_owner THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_employee.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;

  UPDATE public.employee
     SET name = p_name, version = version + 1
   WHERE id = p_employee_id AND tenant_id = p_tenant_id AND version = p_expected_version
   RETURNING * INTO v_employee;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;

  PERFORM public.audit_append_unscoped(
    gen_random_uuid(), now(), NULL, NULL, 'platform',
    'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
    'developer_customer_accounts.employee.rename', 'employee', p_employee_id::text,
    jsonb_build_object('name', p_name, 'tenantId', p_tenant_id),
    'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
  );

  RETURN jsonb_build_object(
    'id', v_employee.id, 'tenantId', v_employee.tenant_id, 'name', v_employee.name,
    'phoneMasked', left(v_employee.phone, 3) || '****' || right(v_employee.phone, 4),
    'status', v_employee.status, 'isOwner', v_employee.is_owner, 'version', v_employee.version
  );
END;
$$;

REVOKE ALL ON FUNCTION developer_rename_tenant(uuid, uuid, uuid, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_rename_tenant(uuid, uuid, uuid, text, integer, text, text) TO qingdan_tenant_writer;
REVOKE ALL ON FUNCTION developer_rename_employee(uuid, uuid, uuid, uuid, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_rename_employee(uuid, uuid, uuid, uuid, text, integer, text, text) TO qingdan_tenant_writer;

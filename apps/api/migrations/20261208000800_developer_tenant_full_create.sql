-- #600 A2：开户（tenant + 首位 owner + 首家公司 + 零权限普通员工岗位 + ECP + 审计）。
-- 唯一运行身份：NOLOGIN qingdan_tenant_writer，只可执行本固定函数；共享 qingdan_app 无执行权。
DO $role$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qingdan_tenant_writer') THEN
    CREATE ROLE qingdan_tenant_writer NOLOGIN;
  END IF;
END $role$;

CREATE FUNCTION developer_create_customer_full(
  p_account_id uuid,
  p_session_id uuid,
  p_name text,
  p_owner_name text,
  p_phone text,
  p_company_name text,
  p_request_id text,
  p_source text DEFAULT 'api'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant uuid := gen_random_uuid();
  v_company uuid := gen_random_uuid();
  v_employee uuid := gen_random_uuid();
  v_position uuid := gen_random_uuid();
  v_company_code text;
  v_employee_no text;
BEGIN
  PERFORM 1 FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id AND s.account_id = p_account_id
     AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
     AND a.status = 'active' AND a.can_create_tenants
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.tenant(id, name, status) VALUES (v_tenant, p_name, '启用');

  -- D16：公司码走 number_sequence(scope_key='company_code')，新户首号 0001。
  INSERT INTO public.number_sequence(tenant_id, scope_key, last_value)
  VALUES (v_tenant, 'company_code', 1);
  v_company_code := lpad('1', 4, '0');
  INSERT INTO public.company(id, tenant_id, name, code) VALUES (v_company, v_tenant, p_company_name, v_company_code);

  -- 首个岗位：普通员工，不写 position_permission（零业务权限）。
  INSERT INTO public.position(id, tenant_id, name, kind) VALUES (v_position, v_tenant, '普通员工', '自定义');

  -- D48：工号同事务占首号。
  INSERT INTO public.number_sequence(tenant_id, scope_key, last_value) VALUES (v_tenant, 'employee', 1);
  v_employee_no := lpad('1', 6, '0');
  INSERT INTO public.employee(id, tenant_id, employee_no, name, phone, status, is_owner, version)
  VALUES (v_employee, v_tenant, v_employee_no, p_owner_name, p_phone, '在职', true, 1);
  INSERT INTO public.employee_company_position(tenant_id, employee_id, company_id, position_id)
  VALUES (v_tenant, v_employee, v_company, v_position);

  PERFORM public.audit_append_unscoped(
    gen_random_uuid(), now(), NULL, NULL, 'platform',
    'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
    'developer_tenants.customer.create', 'tenant', v_tenant::text,
    jsonb_build_object('ownerEmployeeId', v_employee, 'companyId', v_company, 'positionId', v_position),
    'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
  );

  RETURN jsonb_build_object(
    'tenantId', v_tenant, 'name', p_name, 'status', '启用', 'version', 1,
    'company', jsonb_build_object('id', v_company, 'name', p_company_name, 'code', v_company_code),
    'position', jsonb_build_object('id', v_position, 'name', '普通员工'),
    'owner', jsonb_build_object(
      'id', v_employee, 'employeeNo', v_employee_no, 'name', p_owner_name,
      'phoneMasked', left(p_phone, 3) || '****' || right(p_phone, 4),
      'status', '在职', 'version', 1
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION developer_create_customer_full(uuid, uuid, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_create_customer_full(uuid, uuid, text, text, text, text, text, text) TO qingdan_tenant_writer;

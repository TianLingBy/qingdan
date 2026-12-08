-- #600 C1：新开户持久化「首位 owner」的 tenant+employee 归属。
--
-- 为什么不用行顺序/姓名推断：tenant 可能有 0/多个 owner，employee 表没有「第一位」语义；
-- 唯一可信证据是真实开户事务里生成的 ownerEmployeeId。新开户在同一固定函数内写死归属；
-- 历史租户只认平台开户函数实际写出的平台审计行（tenant_id IS NULL / actor_type='platform' /
-- actor_id 'platform:%' / 真实 action + tenant 目标 + success）。该行唯一指向的人必须属于本户
-- 且仍是 owner；存在其他 owner 不等于不明确。首位不再是 owner、跨户、无证据、审计来源不可信
-- 一律拒绝，绝不按姓名或行序补绑。
--
-- 最小方案：tenant 增加可空列 primary_owner_employee_id（一租户一行 ⇒ 天然唯一），
-- 由 SECURITY DEFINER 开户函数在插入 owner 后回填；共享 qingdan_app 对 tenant 只有 SELECT，
-- 不能改该列。触发器再防「跨户/非 owner」的越权写入（对将来任何有写权限的代码生效）。
ALTER TABLE tenant ADD COLUMN primary_owner_employee_id uuid REFERENCES employee (id);

CREATE FUNCTION developer_primary_owner_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.primary_owner_employee_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- 归属必须指向本户、且当前确实是 owner；跨户/已非 owner 一律拒绝。
  PERFORM 1 FROM public.employee e
   WHERE e.id = NEW.primary_owner_employee_id
     AND e.tenant_id = NEW.id
     AND e.is_owner
     AND e.status = '在职';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_INVALID' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_primary_owner_guard
  BEFORE INSERT OR UPDATE OF primary_owner_employee_id ON tenant
  FOR EACH ROW EXECUTE FUNCTION developer_primary_owner_guard();

-- 开户函数：原有原子流程不变，唯一新增是在 owner 插入后回填首位归属（同一事务）。
CREATE OR REPLACE FUNCTION developer_create_customer_full(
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

  -- #600 C1：首位 owner 归属与开户同事务落库（共享角色无 tenant 写权限）。
  UPDATE public.tenant SET primary_owner_employee_id = v_employee WHERE id = v_tenant;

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

-- 历史租户的首位 owner 解析：只认开户审计里的唯一 ownerEmployeeId，并核实归属与当前唯一 owner。
-- 返回 uuid；无法可信确认时抛错（拒绝改名），绝不按行顺序/名称选第一个。
CREATE OR REPLACE FUNCTION developer_resolve_primary_owner(p_tenant_id uuid) RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_bound uuid;
  v_audit uuid;
  v_distinct int;
BEGIN
  SELECT primary_owner_employee_id INTO v_bound FROM public.tenant WHERE id = p_tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_bound IS NOT NULL THEN
    PERFORM 1 FROM public.employee e
     WHERE e.id = v_bound AND e.tenant_id = p_tenant_id AND e.is_owner;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRIMARY_OWNER_CHANGED' USING ERRCODE = 'P6001';
    END IF;
    RETURN v_bound;
  END IF;

  SELECT count(DISTINCT (changes ->> 'ownerEmployeeId'))::int
    INTO v_distinct
    FROM public.audit_log
   WHERE object_type = 'tenant'
     AND object_id = p_tenant_id::text
     AND result = 'success'
     AND action IN ('developer_tenants.customer.create', 'developer_customer_accounts.customer.create')
     AND changes ? 'ownerEmployeeId'
     AND tenant_id IS NULL
     AND actor_type = 'platform'
     AND actor_id LIKE 'platform:%';
  IF v_distinct = 0 THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_MISSING' USING ERRCODE = 'P6002';
  END IF;
  IF v_distinct > 1 THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_AMBIGUOUS' USING ERRCODE = 'P6003';
  END IF;

  SELECT (changes ->> 'ownerEmployeeId')::uuid
    INTO v_audit
    FROM public.audit_log
   WHERE object_type = 'tenant'
     AND object_id = p_tenant_id::text
     AND result = 'success'
     AND action IN ('developer_tenants.customer.create', 'developer_customer_accounts.customer.create')
     AND changes ? 'ownerEmployeeId'
   LIMIT 1;

  PERFORM 1 FROM public.employee e
   WHERE e.id = v_audit AND e.tenant_id = p_tenant_id AND e.is_owner;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIMARY_OWNER_CHANGED' USING ERRCODE = 'P6001';
  END IF;
  RETURN v_audit;
END;
$$;

REVOKE ALL ON FUNCTION developer_resolve_primary_owner(uuid) FROM PUBLIC;
-- 解析只供内部固定写函数使用，独立暴露给 writer 不必要，连同 PUBLIC 一起收回。

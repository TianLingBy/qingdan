-- #659 第三阶段 B：普通员工单人 24 小时临时密码签发与主账号逐人单独开关（只读/写边界）。
--
-- 边界：
--   * admin_account 新增 can_issue_employee_password 默认 false，仅受控运维 CLI grant-scope 与
--     唯一预置主账号本人的独立开关可设置；qingdan_app 不获得该列 UPDATE 权限；
--   * 原七项可委派权限接口 developer_set_account_permissions 不读写该列，只额外回传准确布尔；
--   * 新开关只经固定 SECURITY DEFINER 函数，由 qingdan_tenant_writer 执行，只允许唯一预置
--     主账号本人（持 developer_access.update 与该签发权限）对单个已停用预置子账号操作；
--   * 原迁移不改，前向 only。

ALTER TABLE admin_account ADD COLUMN can_issue_employee_password boolean NOT NULL DEFAULT false;

-- 原七项完整集写入保持不变（不触碰 can_issue_employee_password），只把独立开关状态回传给有读权者。
CREATE OR REPLACE FUNCTION developer_set_account_permissions(
  p_account_id uuid,
  p_session_id uuid,
  p_target_id uuid,
  p_permissions text[],
  p_expected_version integer,
  p_request_id text,
  p_source text DEFAULT 'api'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_allowed text[] := ARRAY[
    'api_integration.create',
    'api_integration.update',
    'developer_customer_accounts.read',
    'developer_customer_accounts.create',
    'developer_customer_accounts.update',
    'developer_tenants.create',
    'developer_tenants.update'
  ];
  v_scopes text[];
  v_scope text;
  v_actor_id uuid;
  v_actor_status text;
  v_actor_create boolean;
  v_actor_update boolean;
  v_actor_read_customer boolean;
  v_actor_create_customer boolean;
  v_actor_update_customer boolean;
  v_actor_create_tenant boolean;
  v_actor_update_tenant boolean;
  v_actor_can_update_access boolean;
  v_target public.admin_account%ROWTYPE;
  v_before public.admin_account%ROWTYPE;
  v_primary uuid;
  v_old_has boolean;
  v_new_has boolean;
  v_granted boolean;
  v_changed integer := 0;
  v_permissions text[];
BEGIN
  IF p_permissions IS NULL OR array_position(p_permissions, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_permissions) AS t(s) WHERE NOT (s = ANY(v_allowed))
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  SELECT ARRAY(SELECT DISTINCT s FROM unnest(p_permissions) AS t(s) ORDER BY s) INTO v_scopes;
  IF coalesce(array_length(v_scopes, 1), 0) <> coalesce(array_length(p_permissions, 1), 0) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(597, 1);

  SELECT a.id, a.status, a.can_create, a.can_update, a.can_read_customer_accounts,
         a.can_create_customer_accounts, a.can_update_customer_accounts,
         a.can_create_tenants, a.can_update_tenants, a.can_update_developer_access
    INTO v_actor_id, v_actor_status, v_actor_create, v_actor_update, v_actor_read_customer,
         v_actor_create_customer, v_actor_update_customer, v_actor_create_tenant,
         v_actor_update_tenant, v_actor_can_update_access
    FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id
     AND s.account_id = p_account_id
     AND s.revoked_at IS NULL
     AND s.expires_at > clock_timestamp()
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor_status <> 'active' OR NOT v_actor_can_update_access THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_target FROM public.admin_account WHERE id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_target.id = v_actor_id THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_target.provisioned_kind IS DISTINCT FROM 'sub' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT account_id INTO v_primary FROM public.developer_read_primary LIMIT 1;
  IF v_primary IS NOT NULL AND v_target.id = v_primary THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_target.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  IF v_target.status <> 'disabled' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;

  IF 'api_integration.create' = ANY(v_scopes) AND NOT v_actor_create THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF 'api_integration.update' = ANY(v_scopes) AND NOT v_actor_update THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF 'developer_customer_accounts.read' = ANY(v_scopes) AND NOT v_actor_read_customer THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF 'developer_customer_accounts.create' = ANY(v_scopes) AND NOT v_actor_create_customer THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF 'developer_customer_accounts.update' = ANY(v_scopes) AND NOT v_actor_update_customer THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF 'developer_tenants.create' = ANY(v_scopes) AND NOT v_actor_create_tenant THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF 'developer_tenants.update' = ANY(v_scopes) AND NOT v_actor_update_tenant THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_target.can_update AND NOT ('api_integration.update' = ANY(v_scopes)) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.admin_account
       WHERE id <> v_target.id AND status = 'active' AND can_update
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6005';
    END IF;
  END IF;

  v_before := v_target;
  IF (v_target.can_create IS DISTINCT FROM ('api_integration.create' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;
  IF (v_target.can_update IS DISTINCT FROM ('api_integration.update' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;
  IF (v_target.can_read_customer_accounts IS DISTINCT FROM ('developer_customer_accounts.read' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;
  IF (v_target.can_create_customer_accounts IS DISTINCT FROM ('developer_customer_accounts.create' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;
  IF (v_target.can_update_customer_accounts IS DISTINCT FROM ('developer_customer_accounts.update' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;
  IF (v_target.can_create_tenants IS DISTINCT FROM ('developer_tenants.create' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;
  IF (v_target.can_update_tenants IS DISTINCT FROM ('developer_tenants.update' = ANY(v_scopes))) THEN
    v_changed := v_changed + 1;
  END IF;

  IF v_changed > 0 THEN
    UPDATE public.admin_account
       SET can_create = ('api_integration.create' = ANY(v_scopes)),
           can_update = ('api_integration.update' = ANY(v_scopes)),
           can_read_customer_accounts = ('developer_customer_accounts.read' = ANY(v_scopes)),
           can_create_customer_accounts = ('developer_customer_accounts.create' = ANY(v_scopes)),
           can_update_customer_accounts = ('developer_customer_accounts.update' = ANY(v_scopes)),
           can_create_tenants = ('developer_tenants.create' = ANY(v_scopes)),
           can_update_tenants = ('developer_tenants.update' = ANY(v_scopes)),
           version = version + 1
     WHERE id = v_target.id AND version = p_expected_version
     RETURNING * INTO v_target;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
    END IF;

    UPDATE public.admin_session SET revoked_at = now()
     WHERE account_id = v_target.id AND revoked_at IS NULL;

    FOREACH v_scope IN ARRAY v_allowed LOOP
      v_old_has := CASE v_scope
        WHEN 'api_integration.create' THEN v_before.can_create
        WHEN 'api_integration.update' THEN v_before.can_update
        WHEN 'developer_customer_accounts.read' THEN v_before.can_read_customer_accounts
        WHEN 'developer_customer_accounts.create' THEN v_before.can_create_customer_accounts
        WHEN 'developer_customer_accounts.update' THEN v_before.can_update_customer_accounts
        WHEN 'developer_tenants.create' THEN v_before.can_create_tenants
        WHEN 'developer_tenants.update' THEN v_before.can_update_tenants
      END;
      v_new_has := CASE v_scope
        WHEN 'api_integration.create' THEN v_target.can_create
        WHEN 'api_integration.update' THEN v_target.can_update
        WHEN 'developer_customer_accounts.read' THEN v_target.can_read_customer_accounts
        WHEN 'developer_customer_accounts.create' THEN v_target.can_create_customer_accounts
        WHEN 'developer_customer_accounts.update' THEN v_target.can_update_customer_accounts
        WHEN 'developer_tenants.create' THEN v_target.can_create_tenants
        WHEN 'developer_tenants.update' THEN v_target.can_update_tenants
      END;
      IF v_old_has IS DISTINCT FROM v_new_has THEN
        PERFORM public.audit_append_unscoped(
          gen_random_uuid(), now(), NULL, NULL, 'platform',
          'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
          'developer_access.account.permissions.update', 'admin_account', p_target_id::text,
          jsonb_build_object(
            'permission', v_scope,
            'granted', v_new_has,
            'version', v_target.version
          ),
          'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
        );
      END IF;
    END LOOP;
  ELSE
    PERFORM public.audit_append_unscoped(
      gen_random_uuid(), now(), NULL, NULL, 'platform',
      'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
      'developer_access.account.permissions.update', 'admin_account', p_target_id::text,
      jsonb_build_object('unchanged', true, 'version', v_target.version),
      'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
    );
  END IF;

  v_permissions := ARRAY[]::text[];
  FOREACH v_scope IN ARRAY v_allowed LOOP
    v_granted := CASE v_scope
      WHEN 'api_integration.create' THEN v_target.can_create
      WHEN 'api_integration.update' THEN v_target.can_update
      WHEN 'developer_customer_accounts.read' THEN v_target.can_read_customer_accounts
      WHEN 'developer_customer_accounts.create' THEN v_target.can_create_customer_accounts
      WHEN 'developer_customer_accounts.update' THEN v_target.can_update_customer_accounts
      WHEN 'developer_tenants.create' THEN v_target.can_create_tenants
      WHEN 'developer_tenants.update' THEN v_target.can_update_tenants
    END;
    IF v_granted THEN
      v_permissions := array_append(v_permissions, v_scope);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'accountId', v_target.id,
    'status', v_target.status,
    'version', v_target.version,
    'permissions', to_jsonb(v_permissions),
    'canIssueEmployeePassword', v_target.can_issue_employee_password
  );
END;
$$;

REVOKE ALL ON FUNCTION developer_set_account_permissions(
  uuid, uuid, uuid, text[], integer, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_set_account_permissions(
  uuid, uuid, uuid, text[], integer, text, text
) TO qingdan_tenant_writer;

-- 独立签发开关：只允许唯一预置主账号本人（持 developer_access.update 与该签发权限）对
-- 单个已停用预置子账号设置；不触碰七项可委派权限，不自动启用。
CREATE FUNCTION developer_set_employee_password_grant(
  p_account_id uuid,
  p_session_id uuid,
  p_target_id uuid,
  p_granted boolean,
  p_expected_version integer,
  p_request_id text,
  p_source text DEFAULT 'api'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id uuid;
  v_actor_status text;
  v_actor_provisioned_kind text;
  v_actor_can_update_access boolean;
  v_actor_can_issue boolean;
  v_target public.admin_account%ROWTYPE;
  v_primary uuid;
  v_permissions text[];
BEGIN
  IF p_granted IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;

  -- 与既有运维/状态/授权 CLI 共用同一把运维咨询锁。
  PERFORM pg_advisory_xact_lock(597, 1);

  SELECT a.id, a.status, a.provisioned_kind, a.can_update_developer_access,
         a.can_issue_employee_password
    INTO v_actor_id, v_actor_status, v_actor_provisioned_kind,
         v_actor_can_update_access, v_actor_can_issue
    FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id
     AND s.account_id = p_account_id
     AND s.revoked_at IS NULL
     AND s.expires_at > clock_timestamp()
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor_status <> 'active'
     OR v_actor_provisioned_kind IS DISTINCT FROM 'main'
     OR NOT v_actor_can_update_access
     OR NOT v_actor_can_issue THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_target FROM public.admin_account WHERE id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_target.id = v_actor_id THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_target.provisioned_kind IS DISTINCT FROM 'sub' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT account_id INTO v_primary FROM public.developer_read_primary LIMIT 1;
  IF v_primary IS NOT NULL AND v_target.id = v_primary THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_target.version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  IF v_target.status <> 'disabled' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;

  IF v_target.can_issue_employee_password IS DISTINCT FROM p_granted THEN
    UPDATE public.admin_account
       SET can_issue_employee_password = p_granted,
           version = version + 1
     WHERE id = v_target.id AND version = p_expected_version
     RETURNING * INTO v_target;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
    END IF;
    UPDATE public.admin_session SET revoked_at = now()
     WHERE account_id = v_target.id AND revoked_at IS NULL;
    PERFORM public.audit_append_unscoped(
      gen_random_uuid(), now(), NULL, NULL, 'platform',
      'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
      'developer_employee_password.grant.update', 'admin_account', p_target_id::text,
      jsonb_build_object(
        'permission', 'developer_employee_password.update',
        'granted', p_granted,
        'version', v_target.version
      ),
      'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
    );
  ELSE
    PERFORM public.audit_append_unscoped(
      gen_random_uuid(), now(), NULL, NULL, 'platform',
      'platform:' || p_account_id::text, p_session_id::text, coalesce(p_source, 'api'),
      'developer_employee_password.grant.update', 'admin_account', p_target_id::text,
      jsonb_build_object(
        'permission', 'developer_employee_password.update',
        'granted', p_granted,
        'version', v_target.version,
        'unchanged', true
      ),
      'success', NULL, p_request_id, NULL, NULL, NULL, NULL, false
    );
  END IF;

  v_permissions := array_remove(array[
    CASE WHEN v_target.can_create THEN 'api_integration.create' END,
    CASE WHEN v_target.can_update THEN 'api_integration.update' END,
    CASE WHEN v_target.can_read_customer_accounts THEN 'developer_customer_accounts.read' END,
    CASE WHEN v_target.can_create_customer_accounts THEN 'developer_customer_accounts.create' END,
    CASE WHEN v_target.can_update_customer_accounts THEN 'developer_customer_accounts.update' END,
    CASE WHEN v_target.can_create_tenants THEN 'developer_tenants.create' END,
    CASE WHEN v_target.can_update_tenants THEN 'developer_tenants.update' END
  ]::text[], NULL::text);

  RETURN jsonb_build_object(
    'accountId', v_target.id,
    'status', v_target.status,
    'version', v_target.version,
    'permissions', to_jsonb(v_permissions),
    'canIssueEmployeePassword', v_target.can_issue_employee_password
  );
END;
$$;

REVOKE ALL ON FUNCTION developer_set_employee_password_grant(
  uuid, uuid, uuid, boolean, integer, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_set_employee_password_grant(
  uuid, uuid, uuid, boolean, integer, text, text
) TO qingdan_tenant_writer;

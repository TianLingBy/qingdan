-- #659 第二阶段：运维授权独立域 developer_access.read/update、预置账号标记与最小权限权限写入。
--
-- 边界：
--   * admin_account 新增两列默认 false，仅受控运维 CLI 能授予/撤销；qingdan_app 列级
--     UPDATE 仍只有 status,version，不能自行改授权列；
--   * provisioned_kind 显式标记受控预置主账号（main）与停用子账号（sub），禁止按同号/姓名判断；
--     既有普通账号为 NULL，保持原行为兼容；
--   * 新权限写入只通过固定 SECURITY DEFINER 函数，由最小权限 qingdan_tenant_writer 执行，
--     应用连接不能直接 UPDATE 授权列，不引入高权限通用连接或任意 SQL。
-- 原迁移不改，前向 only。

ALTER TABLE admin_account ADD COLUMN can_read_developer_access boolean NOT NULL DEFAULT false;
ALTER TABLE admin_account ADD COLUMN can_update_developer_access boolean NOT NULL DEFAULT false;
ALTER TABLE admin_account ADD COLUMN provisioned_kind text;
ALTER TABLE admin_account
  ADD CONSTRAINT admin_account_provisioned_kind_chk
  CHECK (provisioned_kind IS NULL OR provisioned_kind IN ('main', 'sub'));

-- 固定白名单（7 项可委派运维权限），只按预置停用子账号完整集写入；
-- 不可委派 developer_access.*（管理本身）、developer_business.read（D111）、
-- api_integration.read（会话基础能力）或任何员工权限。
CREATE FUNCTION developer_set_account_permissions(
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

  -- 与既有运维/状态/授权 CLI 共用同一把运维咨询锁，避免停用、撤销与授权并发竞态。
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

  -- 本人、预置主账号、developer_read_primary 及非预置子账号均不可通过后台修改。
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
  -- 启用中的子账号必须先停用再修改权限。
  IF v_target.status <> 'disabled' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;

  -- 逐项核对：不得转授操作者自己没有的权限。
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

  -- 防御性保留最后维护者保护（目标已要求停用，不计入活跃维护者）。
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

    -- 权限变化撤销目标旧会话；启用不会复活旧会话。
    UPDATE public.admin_session SET revoked_at = now()
     WHERE account_id = v_target.id AND revoked_at IS NULL;

    -- 逐项平台审计：每个变化权限一条；不写姓名、手机号或凭据。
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
    'permissions', to_jsonb(v_permissions)
  );
END;
$$;

REVOKE ALL ON FUNCTION developer_set_account_permissions(
  uuid, uuid, uuid, text[], integer, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_set_account_permissions(
  uuid, uuid, uuid, text[], integer, text, text
) TO qingdan_tenant_writer;

-- 防御性数据库约束：预置停用子账号在七项显式权限为空时，任何启用路径（含直接 UPDATE status）
-- 都不能变成 active；基础 api_integration.read 不计入显式权限。
CREATE FUNCTION developer_guard_provisioned_sub_enable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.provisioned_kind = 'sub' AND OLD.status = 'disabled' AND NEW.status = 'active' THEN
    IF NOT (
      NEW.can_create OR NEW.can_update OR NEW.can_read_customer_accounts
      OR NEW.can_create_customer_accounts OR NEW.can_update_customer_accounts
      OR NEW.can_create_tenants OR NEW.can_update_tenants
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6006';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION developer_guard_provisioned_sub_enable() FROM PUBLIC;
CREATE TRIGGER admin_provisioned_sub_enable_guard
  BEFORE UPDATE OF status ON admin_account
  FOR EACH ROW EXECUTE FUNCTION developer_guard_provisioned_sub_enable();

-- 最小权限受保护账号判定（供 qingdan_app 使用）：
--   * 受保护 = 本人、预置主账号（provisioned_kind='main'）、或 developer_read_primary 指定账号；
--   * 只返回布尔值，不返回/不暴露主账号标识；
--   * 函数内重新校验真实开发者会话与对应操作权限，未授权调用直接 42501；
--   * 不向 qingdan_app 授予 developer_read_primary 任何 SELECT/UPDATE/写权限。
CREATE FUNCTION developer_account_status_protected(
  p_actor_id uuid,
  p_session_id uuid,
  p_target_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_allowed boolean;
BEGIN
  IF p_actor_id IS NULL OR p_session_id IS NULL OR p_target_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT EXISTS (
    SELECT 1
      FROM public.admin_session s
      JOIN public.admin_account a ON a.id = s.account_id
     WHERE s.id = p_session_id
       AND s.account_id = p_actor_id
       AND s.revoked_at IS NULL
       AND s.expires_at > clock_timestamp()
       AND a.status = 'active'
       AND a.can_update
  ) INTO v_allowed;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN p_target_id = p_actor_id
    OR EXISTS (
      SELECT 1 FROM public.admin_account t
       WHERE t.id = p_target_id AND t.provisioned_kind = 'main'
    )
    OR EXISTS (
      SELECT 1 FROM public.developer_read_primary p
       WHERE p.account_id = p_target_id
    );
END;
$$;
REVOKE ALL ON FUNCTION developer_account_status_protected(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_account_status_protected(uuid, uuid, uuid) TO qingdan_app;

CREATE FUNCTION developer_account_access_read_protected(
  p_actor_id uuid,
  p_session_id uuid,
  p_target_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_allowed boolean;
BEGIN
  IF p_actor_id IS NULL OR p_session_id IS NULL OR p_target_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT EXISTS (
    SELECT 1
      FROM public.admin_session s
      JOIN public.admin_account a ON a.id = s.account_id
     WHERE s.id = p_session_id
       AND s.account_id = p_actor_id
       AND s.revoked_at IS NULL
       AND s.expires_at > clock_timestamp()
       AND a.status = 'active'
       AND a.can_read_developer_access
  ) INTO v_allowed;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN p_target_id = p_actor_id
    OR EXISTS (
      SELECT 1 FROM public.admin_account t
       WHERE t.id = p_target_id AND t.provisioned_kind = 'main'
    )
    OR EXISTS (
      SELECT 1 FROM public.developer_read_primary p
       WHERE p.account_id = p_target_id
    );
END;
$$;
REVOKE ALL ON FUNCTION developer_account_access_read_protected(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_account_access_read_protected(uuid, uuid, uuid) TO qingdan_app;

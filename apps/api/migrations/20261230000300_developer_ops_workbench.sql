-- #659 第四阶段：运维工作台只读、受限部署摘要、脱敏运维审计列表与账号可操作性元数据。
--
-- 边界：
--   * admin_account 新增 can_read_developer_overview / can_read_developer_audit 默认 false，
--     仅受控运维 CLI 可授予；qingdan_app 仍无授权列 UPDATE 权限；
--   * 审计列表不向 qingdan_app 授予 audit_log 基表 SELECT，使用固定 SECURITY DEFINER 投影函数，
--     固定 search_path/全限定，显式过滤 tenant_id IS NULL + actor_type='platform' + 动作白名单，
--     函数内重检真实管理员会话与授权，只返回受控脱敏字段；保留现有 FORCE RLS 与隔离；
--   * 账号可操作性函数只返回当前调用者针对目标的布尔能力，不返回主账号标识、原始权限或手机号；
--   * 原迁移不改，前向 only。

ALTER TABLE admin_account ADD COLUMN can_read_developer_overview boolean NOT NULL DEFAULT false;
ALTER TABLE admin_account ADD COLUMN can_read_developer_audit boolean NOT NULL DEFAULT false;

CREATE INDEX audit_log_platform_ops_time_idx
  ON audit_log (occurred_at DESC, id DESC)
  WHERE tenant_id IS NULL AND actor_type = 'platform';

-- 账号可操作性元数据：只按当前真实会话计算目标行是否可查看权限快照/可管理启停/可配置签发权。
-- 普通只读账号对所有行均为 false，无法据此推断主账号标识。
CREATE FUNCTION developer_account_operability(
  p_actor_id uuid,
  p_session_id uuid,
  p_target_ids uuid[]
) RETURNS TABLE (
  account_id uuid,
  can_view_permissions boolean,
  can_manage_status boolean,
  can_configure_employee_password_grant boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id uuid;
  v_actor_provisioned_kind text;
  v_can_update boolean;
  v_can_read_access boolean;
  v_can_update_access boolean;
  v_can_issue_password boolean;
  v_primary uuid;
BEGIN
  IF p_actor_id IS NULL OR p_session_id IS NULL OR p_target_ids IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  SELECT a.id, a.provisioned_kind, a.can_update, a.can_read_developer_access,
         a.can_update_developer_access, a.can_issue_employee_password
    INTO v_actor_id, v_actor_provisioned_kind, v_can_update, v_can_read_access,
         v_can_update_access, v_can_issue_password
    FROM public.admin_session s
    JOIN public.admin_account a ON a.id = s.account_id
   WHERE s.id = p_session_id
     AND s.account_id = p_actor_id
     AND s.revoked_at IS NULL
     AND s.expires_at > clock_timestamp()
     AND a.status = 'active'
     FOR SHARE OF s, a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT p.account_id INTO v_primary FROM public.developer_read_primary p LIMIT 1;

  RETURN QUERY
  SELECT t.id AS account_id,
         COALESCE(v_can_read_access, false)
           AND COALESCE(t.provisioned_kind, '') = 'sub'
           AND t.id <> v_actor_id
           AND (v_primary IS NULL OR t.id <> v_primary) AS can_view_permissions,
         COALESCE(v_can_update, false)
           AND t.id <> v_actor_id
           AND COALESCE(t.provisioned_kind, '') <> 'main'
           AND (v_primary IS NULL OR t.id <> v_primary)
           AND (t.provisioned_kind IS NULL
                OR (t.provisioned_kind = 'sub' AND COALESCE(v_can_update_access, false))) AS can_manage_status,
         COALESCE(v_actor_provisioned_kind, '') = 'main'
           AND COALESCE(v_can_update_access, false)
           AND COALESCE(v_can_issue_password, false)
           AND COALESCE(t.provisioned_kind, '') = 'sub'
           AND t.status = 'disabled'
           AND t.id <> v_actor_id
           AND (v_primary IS NULL OR t.id <> v_primary) AS can_configure_employee_password_grant
    FROM public.admin_account t
   WHERE t.id = ANY(p_target_ids);
END;
$$;
REVOKE ALL ON FUNCTION developer_account_operability(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_account_operability(uuid, uuid, uuid[]) TO qingdan_app;

-- 平台运维审计脱敏投影：只读固定白名单动作，不暴露原始 changes/actor_id/会话/IP/UA/reason/手机号/目标 id。
CREATE FUNCTION developer_audit_list(
  p_actor_id uuid,
  p_session_id uuid,
  p_before_at timestamptz,
  p_before_id uuid,
  p_result text,
  p_limit integer
) RETURNS TABLE (
  row_id uuid,
  cursor_at text,
  occurred_at timestamptz,
  event_action text,
  event_result text,
  operator_kind text,
  operator_display_name text,
  target_type text,
  summary_code text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actions text[] := ARRAY[
    'api_integration.admin_auth.code',
    'api_integration.admin_auth.delivery',
    'api_integration.admin_auth.login',
    'api_integration.admin_auth.logout',
    'api_integration.admin_auth.me',
    'api_integration.admin_auth.password_options',
    'api_integration.admin_auth.password_login',
    'api_integration.admin_auth.password_change',
    'api_integration.admin_account.list',
    'api_integration.admin_account.create',
    'api_integration.admin_account.update',
    'api_integration.admin_account.bootstrap',
    'api_integration.admin_account.grant',
    'api_integration.admin_account.grant_scope',
    'api_integration.admin_account.designate_read_primary',
    'api_integration.admin_account.grant_business_company',
    'api_integration.admin_account.grant_dual_identity',
    'api_integration.admin_account.password_reset',
    'api_integration.admin_account.provision_disabled',
    'api_integration.admin_account.provision_ops',
    'developer_access.account.permissions.read',
    'developer_access.account.permissions.update',
    'developer_customer_accounts.directory.read',
    'developer_customer_accounts.employee.list',
    'developer_customer_accounts.employee.create',
    'developer_customer_accounts.employee.status',
    'developer_customer_accounts.employee.options',
    'developer_customer_accounts.employee.rename',
    'developer_customer_accounts.tenant.summary',
    'developer_customer_accounts.customer.create',
    'developer_tenants.customer.create',
    'developer_tenants.customer.status',
    'developer_tenants.customer.rename',
    'developer_tenants.customer.suspend',
    'developer_tenants.customer.resume',
    'developer_business.tenants',
    'developer_business.tenant',
    'developer_business.companies',
    'developer_business.company',
    'developer_business.clear',
    'developer_business.sales.list',
    'developer_business.sales.detail',
    'developer_business.purchase.list',
    'developer_business.purchase.detail',
    'developer_business.batches.list',
    'developer_business.batches.detail',
    'developer_employee_login.status.list',
    'developer_employee_login.record.list',
    'developer_employee_password.employee.issue',
    'developer_employee_password.grant.update',
    'developer_overview.workbench.read',
    'developer_audit.event.list'
  ];
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM public.admin_session s
      JOIN public.admin_account a ON a.id = s.account_id
     WHERE s.id = p_session_id
       AND s.account_id = p_actor_id
       AND s.revoked_at IS NULL
       AND s.expires_at > clock_timestamp()
       AND a.status = 'active'
       AND a.can_read_developer_audit
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_result IS NOT NULL AND p_result NOT IN ('success', 'fail') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 201 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  IF (p_before_at IS NULL) <> (p_before_id IS NULL) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT l.id AS row_id,
         to_char(l.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
         l.occurred_at,
         l.action AS event_action,
         l.result AS event_result,
         CASE
           WHEN a.id IS NOT NULL THEN 'admin'
           WHEN l.actor_id LIKE 'platform:ops:%' THEN 'ops_cli'
           ELSE 'unknown'
         END AS operator_kind,
         CASE
           WHEN a.id IS NOT NULL THEN a.name
           WHEN l.actor_id LIKE 'platform:ops:%' THEN '运维 CLI'
           ELSE '未知操作人'
         END AS operator_display_name,
         CASE
           WHEN l.object_type IN (
             'admin_account', 'admin_session', 'admin_login_code', 'tenant', 'employee', 'company',
             'position', 'developer_read_grant', 'developer_dual_identity_grant',
             'developer_business', 'overview', 'audit_log', 'http_request', 'session'
           ) THEN l.object_type
           ELSE 'other'
         END AS target_type,
         CASE
           WHEN l.action LIKE 'api_integration.admin_auth.%' THEN 'auth_event'
           WHEN l.action = 'api_integration.admin_account.bootstrap' THEN 'account_bootstrapped'
           WHEN l.action = 'api_integration.admin_account.create' THEN 'account_created'
           WHEN l.action = 'api_integration.admin_account.update' THEN 'account_updated'
           WHEN l.action = 'api_integration.admin_account.list' THEN 'account_listed'
           WHEN l.action = 'api_integration.admin_account.grant' THEN 'grant_changed'
           WHEN l.action = 'api_integration.admin_account.grant_scope' THEN 'scope_grant_changed'
           WHEN l.action = 'api_integration.admin_account.designate_read_primary' THEN 'primary_designated'
           WHEN l.action = 'api_integration.admin_account.grant_business_company' THEN 'company_grant_changed'
           WHEN l.action = 'api_integration.admin_account.grant_dual_identity' THEN 'dual_identity_granted'
           WHEN l.action = 'api_integration.admin_account.password_reset' THEN 'password_reset'
           WHEN l.action IN (
             'api_integration.admin_account.provision_disabled',
             'api_integration.admin_account.provision_ops'
           ) THEN 'accounts_provisioned'
           WHEN l.action = 'developer_access.account.permissions.read' THEN 'permission_snapshot_read'
           WHEN l.action = 'developer_access.account.permissions.update' THEN 'permission_snapshot_updated'
           WHEN l.action = 'developer_customer_accounts.directory.read' THEN 'customer_directory_read'
           WHEN l.action = 'developer_customer_accounts.employee.list' THEN 'customer_employee_read'
           WHEN l.action = 'developer_customer_accounts.employee.create' THEN 'customer_employee_created'
           WHEN l.action = 'developer_customer_accounts.employee.status' THEN 'customer_employee_status_changed'
           WHEN l.action = 'developer_customer_accounts.employee.rename' THEN 'customer_employee_renamed'
           WHEN l.action = 'developer_customer_accounts.employee.options' THEN 'customer_employee_options_read'
           WHEN l.action IN (
             'developer_tenants.customer.create',
             'developer_customer_accounts.customer.create'
           ) THEN 'tenant_created'
           WHEN l.action IN (
             'developer_tenants.customer.status',
             'developer_tenants.customer.suspend',
             'developer_tenants.customer.resume'
           ) THEN 'tenant_status_changed'
           WHEN l.action = 'developer_tenants.customer.rename' THEN 'tenant_renamed'
           WHEN l.action = 'developer_employee_password.grant.update' THEN 'employee_password_grant_updated'
           WHEN l.action = 'developer_employee_password.employee.issue' THEN 'employee_password_issued'
           WHEN l.action = 'developer_employee_login.status.list' THEN 'employee_login_status_read'
           WHEN l.action = 'developer_employee_login.record.list' THEN 'employee_login_records_read'
           WHEN l.action LIKE 'developer_business.%' THEN 'business_read'
           WHEN l.action = 'developer_overview.workbench.read' THEN 'overview_read'
           WHEN l.action = 'developer_audit.event.list' THEN 'audit_read'
           ELSE 'other_operation'
         END AS summary_code
    FROM public.audit_log l
    LEFT JOIN public.admin_account a ON l.actor_id = 'platform:' || a.id::text
   WHERE l.tenant_id IS NULL
     AND l.actor_type = 'platform'
     AND l.action = ANY(v_actions)
     AND (p_result IS NULL OR l.result = p_result)
     AND (p_before_at IS NULL OR (l.occurred_at, l.id) < (p_before_at, p_before_id))
   ORDER BY l.occurred_at DESC, l.id DESC
   LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION developer_audit_list(
  uuid, uuid, timestamptz, uuid, text, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_audit_list(
  uuid, uuid, timestamptz, uuid, text, integer
) TO qingdan_app;

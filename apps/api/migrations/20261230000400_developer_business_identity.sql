-- #659 第五阶段 B 二次退回：D111 业务只读身份投影唯一布尔判定函数。
--
-- 边界：
--   * 只给当前身份投影调用：由 qingdan_app 传入已解析的开发者账号/真实会话 id，
--     函数内部重新校验「有效未撤销未过期 admin_session + 账号 active + 唯一主账号本人
--     + 至少一条精确同户同公司且租户、公司均启用的 developer_read_grant」；
--   * 只返回 boolean，不返回任何租户/公司明细，不暴露授权表；
--   * SECURITY DEFINER + 固定 search_path + 全限定表；REVOKE PUBLIC 后仅 GRANT qingdan_app；
--   * 不授予任何原表权限、不引入写权、不调用 developer_read_context / developer_business_read
--     或其他内部 helper，不改变 D111 既有 11 端点与实际读模型；
--   * 纯前向迁移。

CREATE FUNCTION developer_business_identity(
  p_account uuid,
  p_session uuid
) RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_account IS NULL OR p_session IS NULL THEN false
    ELSE
      EXISTS (
        SELECT 1
          FROM public.admin_session s
          JOIN public.admin_account a ON a.id = s.account_id
         WHERE s.id = p_session
           AND s.account_id = p_account
           AND s.revoked_at IS NULL
           AND s.expires_at > clock_timestamp()
           AND a.status = 'active'
      )
      AND EXISTS (
        SELECT 1
          FROM public.developer_read_primary pr
         WHERE pr.account_id = p_account
      )
      AND EXISTS (
        SELECT 1
          FROM public.tenant t
          JOIN public.developer_read_grant g
            ON g.tenant_id = t.id
           AND g.account_id = p_account
          JOIN public.company c
            ON c.tenant_id = g.tenant_id
           AND c.id = g.company_id
           AND c.status = '启用'
         WHERE t.status = '启用'
      )
  END
$$;

REVOKE ALL ON FUNCTION developer_business_identity(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION developer_business_identity(uuid, uuid) TO qingdan_app;

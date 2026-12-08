-- 验证码记录保留 24 小时：满 24 小时（含恰好 24 小时）按数据库时钟整行物理删除。
-- 不给 qingdan_app 表的 DELETE 权限，也不接受任何外部截止时间：只授固定谓词函数的执行权，
-- 防止 Web 会话或其它调用方删任意验证码、改保留期限。调度归属另单（B2）。
CREATE FUNCTION admin_login_code_purge() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  purged integer;
BEGIN
  DELETE FROM public.admin_login_code
   WHERE created_at <= now() - interval '24 hours';
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END;
$$;
REVOKE ALL ON FUNCTION admin_login_code_purge() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_login_code_purge() TO qingdan_app;

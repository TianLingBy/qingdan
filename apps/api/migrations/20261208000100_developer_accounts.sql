-- 平台名册不附着于 employee / tenant；运行时只可按默认权限建号，不能改授权列。
CREATE TABLE admin_account (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 20),
  phone text NOT NULL UNIQUE CHECK (phone ~ '^1[0-9]{10}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  can_create boolean NOT NULL DEFAULT false,
  can_update boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX admin_account_page_idx ON admin_account (created_at, id);
GRANT SELECT, INSERT (id,name,phone), UPDATE (status,version) ON admin_account TO qingdan_app;

CREATE TABLE admin_session (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES admin_account(id),
  token_hash text NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX admin_session_account_idx ON admin_session (account_id) WHERE revoked_at IS NULL;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON admin_session TO qingdan_app;

CREATE TABLE admin_login_code (
  id uuid PRIMARY KEY,
  phone text NOT NULL CHECK (phone ~ '^1[0-9]{10}$'),
  code_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  request_ip text,
  request_id text
);
CREATE INDEX admin_login_phone_created_idx ON admin_login_code (phone, created_at DESC);
GRANT SELECT, INSERT, UPDATE (consumed_at,attempts) ON admin_login_code TO qingdan_app;

-- 单一唯一索引裁决并发，不做跨表「查无再插」。迁移写锁覆盖存量回填和安装触发器。
-- row_security=off 让权限不足的迁移失败，而不是因隐藏租户而漏回填。
LOCK TABLE employee IN SHARE ROW EXCLUSIVE MODE;
SET LOCAL row_security = off;
CREATE TABLE developer_phone_claim (phone text PRIMARY KEY);
INSERT INTO developer_phone_claim SELECT phone FROM employee;
REVOKE ALL ON developer_phone_claim FROM PUBLIC, qingdan_app;

CREATE FUNCTION developer_claim_identity_phone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.phone = OLD.phone THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM public.developer_phone_claim WHERE phone = OLD.phone;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO public.developer_phone_claim(phone) VALUES (NEW.phone);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION developer_claim_identity_phone() FROM PUBLIC;
CREATE TRIGGER employee_identity_phone AFTER INSERT OR UPDATE OF phone OR DELETE ON employee
  FOR EACH ROW EXECUTE FUNCTION developer_claim_identity_phone();
CREATE TRIGGER admin_identity_phone AFTER INSERT OR UPDATE OF phone OR DELETE ON admin_account
  FOR EACH ROW EXECUTE FUNCTION developer_claim_identity_phone();

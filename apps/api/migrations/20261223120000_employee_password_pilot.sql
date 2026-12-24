-- 员工内测密码登录（本地候选，默认关闭）
-- 仅服务于独立开启的内测开关：原短信登录与开发者登录不变；不开放注册。
--
-- 隔离口径：
--   * employee_password 绑定 (employee_id, tenant_id)，开启 RLS/FORCE，按 app.tenant_id 隔离；
--   * 只存成熟密码哈希（应用层 scrypt），不落明文、不记录日志；
--   * password_login_attempt 是登录前的失败/成功凭据尝试，登录前还没有租户上下文，
--     因此不开 RLS（与 login_code 同口径），只存手机号 / IP / 结果 / 时间，不存密码；
--   * 应用角色对密码表只给 SELECT/INSERT/UPDATE（改密靠 UPDATE），不删行；
--   * 运维重置工具使用独立的高权限运维连接，不授予 qingdan_app 越权重置能力。
-- 迁移前向 only，不改历史文件。

CREATE TABLE employee_password (
  employee_id uuid PRIMARY KEY REFERENCES employee (id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenant (id),
  password_hash text NOT NULL CHECK (length(password_hash) > 0),
  must_change_password boolean NOT NULL DEFAULT true,
  password_expires_at timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX employee_password_tenant_idx ON employee_password (tenant_id);

ALTER TABLE employee_password ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_password FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_password
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON employee_password TO qingdan_app;

CREATE TABLE password_login_attempt (
  id uuid PRIMARY KEY,
  phone text NOT NULL CHECK (length(btrim(phone)) > 0),
  ip text,
  succeeded boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_login_attempt_phone_created_idx
  ON password_login_attempt (phone, created_at DESC);

GRANT SELECT, INSERT ON password_login_attempt TO qingdan_app;

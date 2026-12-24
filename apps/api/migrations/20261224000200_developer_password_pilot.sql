-- 开发者后台独立内测密码：与员工密码表、尝试表完全分离，不影响短信登录/会话。
-- 只存 scrypt 哈希；临时密码置 must_change_password=true 与 expires_at；无跨域同步或自动绑定。
CREATE TABLE admin_password (
  admin_account_id uuid PRIMARY KEY REFERENCES admin_account (id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT true,
  password_expires_at timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON admin_password TO qingdan_app;

CREATE TABLE admin_password_login_attempt (
  id uuid PRIMARY KEY,
  phone text NOT NULL CHECK (phone ~ '^1[0-9]{10}$'),
  ip text,
  succeeded boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_password_login_attempt_phone_created_idx
  ON admin_password_login_attempt (phone, created_at DESC);
CREATE INDEX admin_password_login_attempt_phone_fail_idx
  ON admin_password_login_attempt (phone, succeeded, created_at DESC);
GRANT SELECT, INSERT ON admin_password_login_attempt TO qingdan_app;

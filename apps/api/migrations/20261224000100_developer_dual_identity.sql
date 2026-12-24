-- 受控同号双身份（企业员工 ↔ 平台开发者管理员），替换 #600 的全局互斥占位触发器。
--
-- 规则：
--   * 未授权时，同一手机号仍不能在 employee 与 admin_account 同时存在（约束名沿用
--     developer_phone_claim_pkey，既有 409 映射不变）；
--   * 只有受控运维显式写入 developer_dual_identity_grant（绑定到具体员工/管理员 id）后，
--     对应两个账号才可同号；触发器中把待绑定的另一侧 id 补全；
--   * 换号 / 删除 / 号码复用：旧手机号的 grant 立即失效，授权只绑定到原账号 id，不随手机号走；
--   * 各域自身唯一性（employee_phone_key / admin_account_phone_key）保持不变；
--   * 同手机号跨表并发靠 phone advisory xact lock 串行化，避免两个未提交事务互相看不到。
-- 原迁移不改。

DROP TRIGGER IF EXISTS employee_identity_phone ON employee;
DROP TRIGGER IF EXISTS admin_identity_phone ON admin_account;
DROP FUNCTION IF EXISTS developer_claim_identity_phone();

-- developer_phone_claim 由「每号一行」改为「每域一行」，仅用于兼容既有权限检查/占位，
-- 跨域冲突由下面的触发器与 grant 表判定。
ALTER TABLE developer_phone_claim ADD COLUMN domain text;
UPDATE developer_phone_claim c
   SET domain = CASE
     WHEN EXISTS (SELECT 1 FROM employee e WHERE e.phone = c.phone) THEN 'employee'
     ELSE 'developer'
   END;
ALTER TABLE developer_phone_claim ALTER COLUMN domain SET NOT NULL;
ALTER TABLE developer_phone_claim
  ADD CONSTRAINT developer_phone_claim_domain_chk CHECK (domain IN ('employee', 'developer'));
ALTER TABLE developer_phone_claim DROP CONSTRAINT developer_phone_claim_pkey;
ALTER TABLE developer_phone_claim
  ADD CONSTRAINT developer_phone_claim_pkey PRIMARY KEY (phone, domain);
REVOKE ALL ON developer_phone_claim FROM PUBLIC, qingdan_app;

CREATE TABLE developer_dual_identity_grant (
  phone text PRIMARY KEY CHECK (phone ~ '^1[0-9]{10}$'),
  employee_id uuid,
  admin_account_id uuid,
  granted_by text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT developer_dual_identity_grant_one_side
    CHECK (employee_id IS NOT NULL OR admin_account_id IS NOT NULL),
  CONSTRAINT developer_dual_identity_grant_employee_key UNIQUE (employee_id),
  CONSTRAINT developer_dual_identity_grant_admin_key UNIQUE (admin_account_id),
  CONSTRAINT developer_dual_identity_grant_employee_fk
    FOREIGN KEY (employee_id) REFERENCES employee (id) ON DELETE CASCADE,
  CONSTRAINT developer_dual_identity_grant_admin_fk
    FOREIGN KEY (admin_account_id) REFERENCES admin_account (id) ON DELETE CASCADE
);
REVOKE ALL ON developer_dual_identity_grant FROM PUBLIC, qingdan_app;

CREATE FUNCTION developer_guard_identity_phone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_domain text;
  v_other_id uuid;
  v_rows integer;
BEGIN
  IF TG_TABLE_NAME = 'employee' THEN
    v_domain := 'employee';
  ELSE
    v_domain := 'developer';
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || OLD.phone, 0));
    DELETE FROM public.developer_phone_claim
     WHERE phone = OLD.phone AND domain = v_domain;
    DELETE FROM public.developer_dual_identity_grant
     WHERE phone = OLD.phone
        OR (v_domain = 'employee' AND employee_id = OLD.id)
        OR (v_domain = 'developer' AND admin_account_id = OLD.id);
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.phone IS NOT DISTINCT FROM OLD.phone THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.phone < NEW.phone THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || OLD.phone, 0));
      PERFORM pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || NEW.phone, 0));
    ELSE
      PERFORM pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || NEW.phone, 0));
      PERFORM pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || OLD.phone, 0));
    END IF;
    DELETE FROM public.developer_phone_claim
     WHERE phone = OLD.phone AND domain = v_domain;
    -- 旧号授权直接失效；只有明确绑定到「新号 + 当前账号 id」的授权才可继续用于换号。
    DELETE FROM public.developer_dual_identity_grant
     WHERE phone = OLD.phone
        OR (v_domain = 'employee' AND employee_id = NEW.id AND phone <> NEW.phone)
        OR (v_domain = 'developer' AND admin_account_id = NEW.id AND phone <> NEW.phone);
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || NEW.phone, 0));
  END IF;

  IF v_domain = 'employee' THEN
    SELECT id INTO v_other_id FROM public.admin_account WHERE phone = NEW.phone;
  ELSE
    SELECT id INTO v_other_id FROM public.employee WHERE phone = NEW.phone;
  END IF;

  IF v_other_id IS NOT NULL THEN
    IF v_domain = 'employee' THEN
      UPDATE public.developer_dual_identity_grant
         SET employee_id = NEW.id
       WHERE phone = NEW.phone
         AND admin_account_id = v_other_id
         AND (employee_id IS NULL OR employee_id = NEW.id);
      GET DIAGNOSTICS v_rows = ROW_COUNT;
    ELSE
      UPDATE public.developer_dual_identity_grant
         SET admin_account_id = NEW.id
       WHERE phone = NEW.phone
         AND employee_id = v_other_id
         AND (admin_account_id IS NULL OR admin_account_id = NEW.id);
      GET DIAGNOSTICS v_rows = ROW_COUNT;
    END IF;
    IF v_rows = 0 THEN
      RAISE EXCEPTION '该手机号已被占用'
        USING ERRCODE = '23505',
              CONSTRAINT = 'developer_phone_claim_pkey',
              TABLE = 'developer_phone_claim',
              SCHEMA = 'public';
    END IF;
  END IF;

  INSERT INTO public.developer_phone_claim(phone, domain)
  VALUES (NEW.phone, v_domain)
  ON CONFLICT (phone, domain) DO NOTHING;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION developer_guard_identity_phone() FROM PUBLIC;

CREATE TRIGGER employee_identity_phone
  AFTER INSERT OR UPDATE OF phone OR DELETE ON employee
  FOR EACH ROW EXECUTE FUNCTION developer_guard_identity_phone();
CREATE TRIGGER admin_identity_phone
  AFTER INSERT OR UPDATE OF phone OR DELETE ON admin_account
  FOR EACH ROW EXECUTE FUNCTION developer_guard_identity_phone();

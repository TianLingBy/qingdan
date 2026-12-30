-- #659 公网运维双重验证（阶段 2B）：状态、挑战、绑定/待绑定密文、恢复码、失败计数、安全事件、
-- 已验证会话/活动时点与新设备摘要。
--
-- 边界：
--   * 只新增前向迁移，不改历史迁移、员工表、员工会话或既有授权列；
--   * qingdan_app 仅可 SELECT 新表与执行固定 SECURITY DEFINER 事务函数；不能直接 INSERT/UPDATE/DELETE 新表；
--   * admin_session 不扩大既有 GRANT：仍仅可 UPDATE(revoked_at)，验证/活动时点只能经固定函数更新；
--   * admin_account 的 status/权限变化通过触发器撤销对应运维会话、挑战和待绑定；
--   * 受控初始化/人工重置函数不授予 qingdan_app，仅供高权 CLI；普通改密推进版本不延长初始化截止；
--   * 挑战只存摘要，绑定与待绑定密文分表，恢复码仅存不可逆摘要，新设备仅存摘要，不存任何验证材料明文；
--   * 旧运维会话全部撤销且无验证标记不可用；员工 session 完全不受影响。

ALTER TABLE public.admin_session ADD COLUMN mfa_verified_at timestamptz;
ALTER TABLE public.admin_session ADD COLUMN mfa_credential_version integer;
ALTER TABLE public.admin_session ADD COLUMN last_activity_at timestamptz;

UPDATE public.admin_session
   SET revoked_at = clock_timestamp()
 WHERE revoked_at IS NULL;

CREATE TABLE public.admin_mfa_state (
  admin_account_id uuid PRIMARY KEY REFERENCES public.admin_account(id) ON DELETE CASCADE,
  credential_version integer NOT NULL DEFAULT 1 CHECK (credential_version > 0),
  totp_secret_ciphertext text,
  totp_key_version integer,
  totp_binding_version integer,
  totp_enabled_at timestamptz,
  totp_suspended_at timestamptz,
  last_used_step bigint CHECK (last_used_step IS NULL OR last_used_step >= 0),
  last_used_step_at timestamptz,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  last_failed_at timestamptz,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT admin_mfa_state_binding_chk CHECK (
    (
      totp_secret_ciphertext IS NULL
      AND totp_key_version IS NULL
      AND totp_binding_version IS NULL
      AND totp_enabled_at IS NULL
    )
    OR (
      totp_secret_ciphertext IS NOT NULL
      AND totp_secret_ciphertext LIKE 'qdmfa1.%'
      AND totp_key_version IS NOT NULL
      AND totp_key_version > 0
      AND totp_binding_version IS NOT NULL
      AND totp_binding_version > 0
      AND totp_enabled_at IS NOT NULL
    )
  )
);

CREATE TABLE public.admin_mfa_initialization (
  admin_account_id uuid PRIMARY KEY REFERENCES public.admin_account(id) ON DELETE CASCADE,
  credential_version integer NOT NULL CHECK (credential_version > 0),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT admin_mfa_initialization_expiry_chk CHECK (expires_at > created_at)
);

CREATE TABLE public.admin_mfa_challenge (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  admin_account_id uuid NOT NULL REFERENCES public.admin_account(id) ON DELETE CASCADE,
  credential_version integer NOT NULL CHECK (credential_version > 0),
  purpose text NOT NULL CHECK (
    purpose IN ('password_change', 'enrollment', 'totp_verify', 'recovery', 'enrollment_ack')
  ),
  origin text NOT NULL DEFAULT 'standard' CHECK (origin IN ('standard', 'recovery')),
  browser_hash text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  last_failed_at timestamptz,
  CONSTRAINT admin_mfa_challenge_expiry_chk CHECK (expires_at > issued_at)
);
CREATE INDEX admin_mfa_challenge_account_idx
  ON public.admin_mfa_challenge (admin_account_id, issued_at DESC);
CREATE INDEX admin_mfa_challenge_live_idx
  ON public.admin_mfa_challenge (admin_account_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE public.admin_mfa_enrollment (
  admin_account_id uuid PRIMARY KEY REFERENCES public.admin_account(id) ON DELETE CASCADE,
  pending_secret_ciphertext text NOT NULL CHECK (pending_secret_ciphertext LIKE 'qdmfa1.%'),
  pending_key_version integer NOT NULL CHECK (pending_key_version > 0),
  pending_binding_version integer NOT NULL CHECK (pending_binding_version > 0),
  credential_version integer NOT NULL CHECK (credential_version > 0),
  challenge_token_hash text NOT NULL REFERENCES public.admin_mfa_challenge(token_hash) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.admin_mfa_recovery_code (
  id uuid PRIMARY KEY,
  admin_account_id uuid NOT NULL REFERENCES public.admin_account(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL,
  code_hash text NOT NULL CHECK (length(code_hash) BETWEEN 8 AND 512),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  consumed_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX admin_mfa_recovery_code_account_idx
  ON public.admin_mfa_recovery_code (admin_account_id, created_at, id);
CREATE INDEX admin_mfa_recovery_code_live_idx
  ON public.admin_mfa_recovery_code (admin_account_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE public.admin_mfa_security_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_account_id uuid NOT NULL REFERENCES public.admin_account(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN (
    'login_failure_burst',
    'new_device_login',
    'recovery_code_used',
    'factor_rebound',
    'recovery_codes_regenerated',
    'all_sessions_revoked'
  )),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX admin_mfa_security_event_account_idx
  ON public.admin_mfa_security_event (admin_account_id, occurred_at DESC, id DESC);

CREATE TABLE public.admin_mfa_device (
  admin_account_id uuid NOT NULL REFERENCES public.admin_account(id) ON DELETE CASCADE,
  device_hash text NOT NULL CHECK (device_hash ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (admin_account_id, device_hash)
);

-- 4C：来源维度统一有界失败节流。只存带服务端密钥的不可逆来源摘要；
-- 每一来源仅一行固定窗口桶，过期由下一次失败记录清理；不存原始 IP、手机号或验证材料。
CREATE TABLE public.admin_mfa_source_throttle (
  source_hash text PRIMARY KEY CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  failure_count integer NOT NULL CHECK (failure_count > 0),
  last_failed_at timestamptz NOT NULL,
  CONSTRAINT admin_mfa_source_throttle_expiry_chk CHECK (expires_at > window_started_at)
);
CREATE INDEX admin_mfa_source_throttle_expiry_idx
  ON public.admin_mfa_source_throttle (expires_at);

-- 停用/恢复/权限变化：撤销全部运维会话、活跃挑战和待绑定；员工 session 不在本触发器范围内。
CREATE FUNCTION public.developer_mfa_account_security_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     OR NEW.can_create IS DISTINCT FROM OLD.can_create
     OR NEW.can_update IS DISTINCT FROM OLD.can_update
     OR NEW.can_read_customer_accounts IS DISTINCT FROM OLD.can_read_customer_accounts
     OR NEW.can_create_customer_accounts IS DISTINCT FROM OLD.can_create_customer_accounts
     OR NEW.can_update_customer_accounts IS DISTINCT FROM OLD.can_update_customer_accounts
     OR NEW.can_create_tenants IS DISTINCT FROM OLD.can_create_tenants
     OR NEW.can_update_tenants IS DISTINCT FROM OLD.can_update_tenants
     OR NEW.can_read_developer_access IS DISTINCT FROM OLD.can_read_developer_access
     OR NEW.can_update_developer_access IS DISTINCT FROM OLD.can_update_developer_access
     OR NEW.can_read_employee_login IS DISTINCT FROM OLD.can_read_employee_login
     OR NEW.can_issue_employee_password IS DISTINCT FROM OLD.can_issue_employee_password
     OR NEW.can_read_developer_overview IS DISTINCT FROM OLD.can_read_developer_overview
     OR NEW.can_read_developer_audit IS DISTINCT FROM OLD.can_read_developer_audit
     OR NEW.provisioned_kind IS DISTINCT FROM OLD.provisioned_kind
  THEN
    UPDATE public.admin_session
       SET revoked_at = clock_timestamp()
     WHERE account_id = NEW.id AND revoked_at IS NULL;
    UPDATE public.admin_mfa_challenge
       SET revoked_at = clock_timestamp()
     WHERE admin_account_id = NEW.id AND revoked_at IS NULL;
    DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_account_security_change() FROM PUBLIC;
CREATE TRIGGER admin_account_mfa_security_change
  AFTER UPDATE ON public.admin_account
  FOR EACH ROW
  EXECUTE FUNCTION public.developer_mfa_account_security_change();

CREATE FUNCTION public.developer_mfa_issue_initial_credential(
  p_account_id uuid,
  p_ttl_minutes integer DEFAULT 60
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_ttl integer := coalesce(p_ttl_minutes, 60);
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_version integer;
  v_expires timestamptz;
BEGIN
  IF p_account_id IS NULL OR v_ttl < 1 OR v_ttl > 1440 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF FOUND THEN
    IF v_state.totp_enabled_at IS NOT NULL THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
    UPDATE public.admin_mfa_state
       SET credential_version = v_state.credential_version + 1,
           updated_at = v_now
     WHERE admin_account_id = p_account_id
     RETURNING credential_version INTO v_version;
  ELSE
    INSERT INTO public.admin_mfa_state (admin_account_id, credential_version, created_at, updated_at)
    VALUES (p_account_id, 1, v_now, v_now)
    RETURNING credential_version INTO v_version;
  END IF;
  v_expires := v_now + (v_ttl || ' minutes')::interval;
  UPDATE public.admin_session
     SET revoked_at = v_now
   WHERE account_id = p_account_id AND revoked_at IS NULL;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  INSERT INTO public.admin_mfa_initialization
    (admin_account_id, credential_version, expires_at, consumed_at, created_at, updated_at)
  VALUES (p_account_id, v_version, v_expires, NULL, v_now, v_now)
  ON CONFLICT (admin_account_id) DO UPDATE
    SET credential_version = EXCLUDED.credential_version,
        expires_at = EXCLUDED.expires_at,
        consumed_at = NULL,
        updated_at = EXCLUDED.updated_at;
  RETURN jsonb_build_object(
    'accountId', p_account_id,
    'credentialVersion', v_version,
    'expiresAt', v_expires
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_issue_initial_credential(uuid, integer) FROM PUBLIC;

CREATE FUNCTION public.developer_mfa_controlled_reset(
  p_account_id uuid,
  p_ttl_minutes integer DEFAULT 60
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_ttl integer := coalesce(p_ttl_minutes, 60);
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_version integer;
  v_expires timestamptz;
BEGIN
  IF p_account_id IS NULL OR v_ttl < 1 OR v_ttl > 1440 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF FOUND THEN
    v_version := v_state.credential_version + 1;
    UPDATE public.admin_mfa_state
       SET credential_version = v_version,
           totp_secret_ciphertext = NULL,
           totp_key_version = NULL,
           totp_binding_version = NULL,
           totp_enabled_at = NULL,
           totp_suspended_at = NULL,
           last_used_step = NULL,
           last_used_step_at = NULL,
           failed_attempts = 0,
           last_failed_at = NULL,
           locked_until = NULL,
           updated_at = v_now
     WHERE admin_account_id = p_account_id;
  ELSE
    v_version := 1;
    INSERT INTO public.admin_mfa_state (admin_account_id, credential_version, created_at, updated_at)
    VALUES (p_account_id, v_version, v_now, v_now);
  END IF;
  v_expires := v_now + (v_ttl || ' minutes')::interval;
  UPDATE public.admin_session
     SET revoked_at = v_now
   WHERE account_id = p_account_id AND revoked_at IS NULL;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  UPDATE public.admin_mfa_recovery_code
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  INSERT INTO public.admin_mfa_initialization
    (admin_account_id, credential_version, expires_at, consumed_at, created_at, updated_at)
  VALUES (p_account_id, v_version, v_expires, NULL, v_now, v_now)
  ON CONFLICT (admin_account_id) DO UPDATE
    SET credential_version = EXCLUDED.credential_version,
        expires_at = EXCLUDED.expires_at,
        consumed_at = NULL,
        updated_at = EXCLUDED.updated_at;
  RETURN jsonb_build_object(
    'accountId', p_account_id,
    'credentialVersion', v_version,
    'expiresAt', v_expires
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_controlled_reset(uuid, integer) FROM PUBLIC;

CREATE FUNCTION public.developer_mfa_advance_credential_version(
  p_account_id uuid,
  p_expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_new_version integer;
  v_init_expires timestamptz;
  v_init_consumed timestamptz;
BEGIN
  IF p_account_id IS NULL OR p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.credential_version <> p_expected_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  IF v_state.totp_enabled_at IS NULL THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.admin_mfa_initialization
       WHERE admin_account_id = p_account_id
         AND credential_version = p_expected_version
         AND consumed_at IS NULL
         AND expires_at > v_now
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  END IF;
  v_new_version := p_expected_version + 1;
  UPDATE public.admin_mfa_state
     SET credential_version = v_new_version,
         updated_at = v_now
   WHERE admin_account_id = p_account_id;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  UPDATE public.admin_session
     SET revoked_at = v_now
   WHERE account_id = p_account_id AND revoked_at IS NULL;
  UPDATE public.admin_mfa_initialization
     SET credential_version = v_new_version,
         updated_at = v_now
   WHERE admin_account_id = p_account_id
     AND consumed_at IS NULL;
  SELECT expires_at, consumed_at
    INTO v_init_expires, v_init_consumed
    FROM public.admin_mfa_initialization
   WHERE admin_account_id = p_account_id
     AND consumed_at IS NULL;
  RETURN jsonb_build_object(
    'credentialVersion', v_new_version,
    'initializationExpiresAt', v_init_expires,
    'initializationConsumedAt', v_init_consumed
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_advance_credential_version(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_advance_credential_version(uuid, integer) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_create_challenge(
  p_token_hash text,
  p_account_id uuid,
  p_credential_version integer,
  p_purpose text,
  p_browser_hash text
) RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_expires timestamptz;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_browser_hash IS NULL OR p_browser_hash !~ '^[0-9a-f]{64}$'
     OR p_account_id IS NULL OR p_credential_version IS NULL OR p_credential_version < 1
     OR p_purpose IS NULL
     OR p_purpose NOT IN ('password_change', 'enrollment', 'totp_verify', 'recovery', 'enrollment_ack')
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  IF p_purpose = 'enrollment_ack' THEN
    -- enrollment_ack 只能由 completeEnrollment 在同一事务内生成，通用创建入口必须拒绝。
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.credential_version <> p_credential_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  IF p_purpose = 'enrollment' THEN
    -- 严格区分首次绑定与恢复绑定：暂停中的旧绑定不得仅凭暂停标记重新发普通绑定挑战。
    IF v_state.totp_enabled_at IS NOT NULL THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.admin_mfa_initialization i
       WHERE i.admin_account_id = p_account_id
         AND i.credential_version = p_credential_version
         AND i.consumed_at IS NULL
         AND i.expires_at > v_now
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  ELSIF p_purpose = 'password_change' THEN
    IF v_state.totp_enabled_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.admin_mfa_initialization i
       WHERE i.admin_account_id = p_account_id
         AND i.credential_version = p_credential_version
         AND i.consumed_at IS NULL
         AND i.expires_at > v_now
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  ELSIF p_purpose = 'totp_verify' THEN
    IF v_state.totp_enabled_at IS NULL OR v_state.totp_suspended_at IS NOT NULL THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  ELSIF p_purpose = 'recovery' THEN
    IF v_state.totp_enabled_at IS NULL THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  END IF;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL AND consumed_at IS NULL;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  v_expires := v_now + interval '5 minutes';
  INSERT INTO public.admin_mfa_challenge
    (token_hash, admin_account_id, credential_version, purpose, origin, browser_hash, issued_at, expires_at)
  VALUES (p_token_hash, p_account_id, p_credential_version, p_purpose, 'standard', p_browser_hash, v_now, v_expires);
  RETURN v_expires;
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_create_challenge(text, uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_create_challenge(text, uuid, integer, text, text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_validate_challenge(
  p_token_hash text,
  p_account_id uuid,
  p_credential_version integer,
  p_purpose text,
  p_browser_hash text,
  p_consume boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_challenge public.admin_mfa_challenge%ROWTYPE;
  v_account_status text;
  v_state public.admin_mfa_state%ROWTYPE;
BEGIN
  IF p_token_hash IS NULL OR p_browser_hash IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_token_hash
   FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_challenge.revoked_at IS NOT NULL OR v_challenge.consumed_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF v_challenge.expires_at <= v_now THEN
    UPDATE public.admin_mfa_challenge SET revoked_at = v_now WHERE token_hash = p_token_hash AND revoked_at IS NULL;
    DELETE FROM public.admin_mfa_enrollment WHERE challenge_token_hash = p_token_hash;
    RETURN NULL;
  END IF;
  IF v_challenge.admin_account_id IS DISTINCT FROM p_account_id
     OR v_challenge.credential_version IS DISTINCT FROM p_credential_version
     OR v_challenge.purpose IS DISTINCT FROM p_purpose
     OR v_challenge.browser_hash IS DISTINCT FROM p_browser_hash
  THEN
    RETURN NULL;
  END IF;
  SELECT status INTO v_account_status FROM public.admin_account WHERE id = p_account_id;
  IF v_account_status IS DISTINCT FROM 'active' THEN RETURN NULL; END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id;
  IF NOT FOUND OR v_state.credential_version <> p_credential_version THEN RETURN NULL; END IF;
  IF p_consume THEN
    IF v_challenge.purpose = 'enrollment_ack' THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
    UPDATE public.admin_mfa_challenge SET consumed_at = v_now WHERE token_hash = p_token_hash;
  END IF;
  RETURN jsonb_build_object(
    'tokenHash', v_challenge.token_hash,
    'accountId', v_challenge.admin_account_id,
    'credentialVersion', v_challenge.credential_version,
    'purpose', v_challenge.purpose,
    'browserHash', v_challenge.browser_hash,
    'expiresAt', v_challenge.expires_at
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_validate_challenge(text, uuid, integer, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_validate_challenge(text, uuid, integer, text, text, boolean) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_fail_challenge(
  p_token_hash text,
  p_account_id uuid,
  p_browser_hash text,
  p_purpose text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_state public.admin_mfa_state%ROWTYPE;
  v_challenge public.admin_mfa_challenge%ROWTYPE;
  v_new_failures integer;
  v_locked_until timestamptz;
  v_challenge_failures integer;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_browser_hash IS NULL OR p_browser_hash !~ '^[0-9a-f]{64}$'
     OR p_purpose IS NULL
     OR p_purpose NOT IN ('password_change', 'enrollment', 'totp_verify', 'recovery', 'enrollment_ack')
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_token_hash
   FOR UPDATE;
  IF NOT FOUND
     OR v_challenge.admin_account_id <> p_account_id
     OR v_challenge.browser_hash <> p_browser_hash
     OR v_challenge.purpose <> p_purpose
     OR v_challenge.revoked_at IS NOT NULL
     OR v_challenge.consumed_at IS NOT NULL
  THEN
    RETURN jsonb_build_object(
      'challengeInvalid', true,
      'challengeFailures', coalesce(v_challenge.failed_attempts, 0),
      'accountFailures', v_state.failed_attempts,
      'lockedUntil', v_state.locked_until
    );
  END IF;
  IF v_challenge.expires_at <= v_now THEN
    UPDATE public.admin_mfa_challenge SET revoked_at = v_now WHERE token_hash = p_token_hash;
    DELETE FROM public.admin_mfa_enrollment WHERE challenge_token_hash = p_token_hash;
    RETURN jsonb_build_object(
      'challengeInvalid', true,
      'challengeFailures', v_challenge.failed_attempts,
      'accountFailures', v_state.failed_attempts,
      'lockedUntil', v_state.locked_until
    );
  END IF;
  v_challenge_failures := v_challenge.failed_attempts + 1;
  v_new_failures := v_state.failed_attempts + 1;
  v_locked_until := v_state.locked_until;
  IF v_state.failed_attempts < 5 AND v_new_failures >= 5 THEN
    v_locked_until := v_now + interval '15 minutes';
  END IF;
  UPDATE public.admin_mfa_state
     SET failed_attempts = v_new_failures,
         last_failed_at = v_now,
         locked_until = v_locked_until,
         updated_at = v_now
   WHERE admin_account_id = p_account_id;
  IF v_state.failed_attempts < 5 AND v_new_failures >= 5 THEN
    INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
    VALUES (p_account_id, 'login_failure_burst', v_now);
  END IF;
  UPDATE public.admin_mfa_challenge
     SET failed_attempts = v_challenge_failures,
         last_failed_at = v_now,
         revoked_at = CASE WHEN v_challenge_failures >= 5 THEN v_now ELSE revoked_at END
   WHERE token_hash = p_token_hash;
  IF v_challenge_failures >= 5 THEN
    DELETE FROM public.admin_mfa_enrollment WHERE challenge_token_hash = p_token_hash;
  END IF;
  RETURN jsonb_build_object(
    'challengeInvalid', v_challenge_failures >= 5,
    'challengeFailures', v_challenge_failures,
    'accountFailures', v_new_failures,
    'lockedUntil', v_locked_until
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_fail_challenge(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_fail_challenge(text, uuid, text, text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_cancel_challenge(
  p_token_hash text,
  p_account_id uuid,
  p_browser_hash text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_challenge public.admin_mfa_challenge%ROWTYPE;
BEGIN
  IF p_token_hash IS NULL OR p_browser_hash IS NULL THEN RETURN false; END IF;
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_token_hash
   FOR UPDATE;
  IF NOT FOUND
     OR v_challenge.admin_account_id <> p_account_id
     OR v_challenge.browser_hash <> p_browser_hash
     OR v_challenge.revoked_at IS NOT NULL
     OR v_challenge.consumed_at IS NOT NULL
  THEN
    RETURN false;
  END IF;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = coalesce(revoked_at, v_now)
   WHERE token_hash = p_token_hash;
  DELETE FROM public.admin_mfa_enrollment WHERE challenge_token_hash = p_token_hash;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_cancel_challenge(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_cancel_challenge(text, uuid, text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_set_pending_enrollment(
  p_token_hash text,
  p_account_id uuid,
  p_credential_version integer,
  p_browser_hash text,
  p_ciphertext text,
  p_key_version integer,
  p_binding_version integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_challenge public.admin_mfa_challenge%ROWTYPE;
BEGIN
  IF p_token_hash IS NULL OR p_browser_hash IS NULL OR p_account_id IS NULL
     OR p_credential_version IS NULL OR p_credential_version < 1
     OR p_ciphertext IS NULL OR p_ciphertext = '' OR length(p_ciphertext) > 8192
     OR p_key_version IS NULL OR p_key_version < 1
     OR p_binding_version IS NULL OR p_binding_version < 1
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.credential_version <> p_credential_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  IF v_state.totp_enabled_at IS NOT NULL AND v_state.totp_suspended_at IS NULL THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF p_binding_version <> coalesce(v_state.totp_binding_version, 0) + 1 THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.totp_enabled_at IS NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.admin_mfa_initialization i
       WHERE i.admin_account_id = p_account_id
         AND i.credential_version = p_credential_version
         AND i.consumed_at IS NULL
         AND i.expires_at > v_now
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  END IF;
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_token_hash
   FOR UPDATE;
  IF NOT FOUND
     OR v_challenge.admin_account_id <> p_account_id
     OR v_challenge.credential_version <> p_credential_version
     OR v_challenge.purpose <> 'enrollment'
     OR v_challenge.browser_hash <> p_browser_hash
     OR v_challenge.revoked_at IS NOT NULL
     OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at <= v_now
  THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.totp_enabled_at IS NULL AND v_challenge.origin <> 'standard' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.totp_enabled_at IS NOT NULL AND v_challenge.origin <> 'recovery' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  INSERT INTO public.admin_mfa_enrollment
    (admin_account_id, pending_secret_ciphertext, pending_key_version, pending_binding_version,
     credential_version, challenge_token_hash, created_at, updated_at)
  VALUES
    (p_account_id, p_ciphertext, p_key_version, p_binding_version,
     p_credential_version, p_token_hash, v_now, v_now)
  ON CONFLICT (admin_account_id) DO UPDATE
    SET pending_secret_ciphertext = EXCLUDED.pending_secret_ciphertext,
        pending_key_version = EXCLUDED.pending_key_version,
        pending_binding_version = EXCLUDED.pending_binding_version,
        credential_version = EXCLUDED.credential_version,
        challenge_token_hash = EXCLUDED.challenge_token_hash,
        updated_at = EXCLUDED.updated_at;
  RETURN jsonb_build_object(
    'accountId', p_account_id,
    'credentialVersion', p_credential_version,
    'keyVersion', p_key_version,
    'bindingVersion', p_binding_version,
    'expiresAt', v_challenge.expires_at
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_set_pending_enrollment(text, uuid, integer, text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_set_pending_enrollment(text, uuid, integer, text, text, integer, integer) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_complete_enrollment(
  p_token_hash text,
  p_account_id uuid,
  p_credential_version integer,
  p_browser_hash text,
  p_step bigint,
  p_recovery_hashes text[],
  p_ack_token_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_challenge public.admin_mfa_challenge%ROWTYPE;
  v_pending public.admin_mfa_enrollment%ROWTYPE;
  v_was_bound boolean;
  v_batch_id uuid := gen_random_uuid();
  v_distinct integer;
BEGIN
  IF p_token_hash IS NULL OR p_browser_hash IS NULL OR p_account_id IS NULL
     OR p_credential_version IS NULL OR p_credential_version < 1
     OR p_step IS NULL OR p_step < 0
     OR p_recovery_hashes IS NULL
     OR coalesce(array_length(p_recovery_hashes, 1), 0) <> 10
     OR array_position(p_recovery_hashes, NULL) IS NOT NULL
     OR p_ack_token_hash IS NULL OR p_ack_token_hash !~ '^[0-9a-f]{64}$'
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  SELECT count(DISTINCT h) INTO v_distinct FROM unnest(p_recovery_hashes) AS x(h);
  IF v_distinct <> 10 OR EXISTS (
    SELECT 1 FROM unnest(p_recovery_hashes) AS x(h) WHERE length(h) < 8 OR length(h) > 512
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF v_state.credential_version <> p_credential_version THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  IF v_state.totp_enabled_at IS NOT NULL AND v_state.totp_suspended_at IS NULL THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  v_was_bound := v_state.totp_enabled_at IS NOT NULL;
  IF NOT v_was_bound THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.admin_mfa_initialization i
       WHERE i.admin_account_id = p_account_id
         AND i.credential_version = p_credential_version
         AND i.consumed_at IS NULL
         AND i.expires_at > v_now
    ) THEN
      RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
    END IF;
  END IF;
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_token_hash
   FOR UPDATE;
  IF NOT FOUND
     OR v_challenge.admin_account_id <> p_account_id
     OR v_challenge.credential_version <> p_credential_version
     OR v_challenge.purpose <> 'enrollment'
     OR (NOT v_was_bound AND v_challenge.origin <> 'standard')
     OR (v_was_bound AND v_challenge.origin <> 'recovery')
     OR v_challenge.browser_hash <> p_browser_hash
     OR v_challenge.revoked_at IS NOT NULL
     OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at <= v_now
  THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_pending
    FROM public.admin_mfa_enrollment
   WHERE admin_account_id = p_account_id
   FOR UPDATE;
  IF NOT FOUND
     OR v_pending.challenge_token_hash <> p_token_hash
     OR v_pending.credential_version <> p_credential_version
     OR v_pending.pending_binding_version <> coalesce(v_state.totp_binding_version, 0) + 1
  THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  UPDATE public.admin_mfa_state
     SET totp_secret_ciphertext = v_pending.pending_secret_ciphertext,
         totp_key_version = v_pending.pending_key_version,
         totp_binding_version = v_pending.pending_binding_version,
         totp_enabled_at = v_now,
         totp_suspended_at = NULL,
         last_used_step = p_step,
         last_used_step_at = v_now,
         failed_attempts = 0,
         last_failed_at = NULL,
         locked_until = NULL,
         updated_at = v_now
   WHERE admin_account_id = p_account_id;
  UPDATE public.admin_mfa_initialization
     SET consumed_at = v_now,
         updated_at = v_now
   WHERE admin_account_id = p_account_id
     AND credential_version = p_credential_version
     AND consumed_at IS NULL;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  UPDATE public.admin_mfa_recovery_code
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  INSERT INTO public.admin_mfa_recovery_code
    (id, admin_account_id, batch_id, code_hash, created_at)
  SELECT gen_random_uuid(), p_account_id, v_batch_id, x.code_hash, v_now
    FROM unnest(p_recovery_hashes) AS x(code_hash);
  UPDATE public.admin_session
     SET revoked_at = v_now
   WHERE account_id = p_account_id AND revoked_at IS NULL;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id
     AND revoked_at IS NULL
     AND consumed_at IS NULL;
  INSERT INTO public.admin_mfa_challenge
    (token_hash, admin_account_id, credential_version, purpose, origin, browser_hash, issued_at, expires_at)
  VALUES
    (p_ack_token_hash, p_account_id, p_credential_version, 'enrollment_ack', 'standard', p_browser_hash, v_now, v_now + interval '5 minutes');
  IF v_was_bound THEN
    INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
    VALUES (p_account_id, 'factor_rebound', v_now);
  END IF;
  RETURN jsonb_build_object(
    'accountId', p_account_id,
    'credentialVersion', p_credential_version,
    'batchId', v_batch_id,
    'recoveryCount', 10,
    'rebound', v_was_bound,
    'bindingVersion', v_pending.pending_binding_version,
    'ackTokenHash', p_ack_token_hash,
    'ackExpiresAt', v_now + interval '5 minutes'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_complete_enrollment(text, uuid, integer, text, bigint, text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_complete_enrollment(text, uuid, integer, text, bigint, text[], text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_consume_enrollment_ack(
  p_token_hash text,
  p_account_id uuid,
  p_credential_version integer,
  p_browser_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_challenge public.admin_mfa_challenge%ROWTYPE;
  v_acked text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_browser_hash IS NULL OR p_browser_hash !~ '^[0-9a-f]{64}$'
     OR p_account_id IS NULL OR p_credential_version IS NULL OR p_credential_version < 1
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN RETURN NULL; END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND
     OR v_state.totp_enabled_at IS NULL
     OR v_state.totp_suspended_at IS NOT NULL
     OR v_state.credential_version <> p_credential_version
  THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_token_hash
     AND admin_account_id = p_account_id
     AND credential_version = p_credential_version
     AND purpose = 'enrollment_ack'
     AND browser_hash = p_browser_hash
   FOR UPDATE;
  IF NOT FOUND OR v_challenge.revoked_at IS NOT NULL OR v_challenge.consumed_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF v_challenge.expires_at <= v_now THEN
    UPDATE public.admin_mfa_challenge SET revoked_at = v_now WHERE token_hash = p_token_hash AND revoked_at IS NULL;
    RETURN NULL;
  END IF;
  UPDATE public.admin_mfa_challenge
     SET consumed_at = v_now
   WHERE token_hash = p_token_hash AND consumed_at IS NULL
   RETURNING token_hash INTO v_acked;
  IF v_acked IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'tokenHash', p_token_hash,
    'accountId', p_account_id,
    'credentialVersion', p_credential_version,
    'ackedAt', v_now
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_consume_enrollment_ack(text, uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_consume_enrollment_ack(text, uuid, integer, text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_claim_totp_step(
  p_account_id uuid,
  p_expected_version integer,
  p_step bigint
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_claimed uuid;
BEGIN
  IF p_account_id IS NULL OR p_expected_version IS NULL OR p_expected_version < 1
     OR p_step IS NULL OR p_step < 0
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  UPDATE public.admin_mfa_state s
     SET last_used_step = p_step,
         last_used_step_at = v_now,
         failed_attempts = 0,
         last_failed_at = NULL,
         locked_until = NULL,
         updated_at = v_now
   WHERE s.admin_account_id = p_account_id
     AND s.credential_version = p_expected_version
     AND s.totp_enabled_at IS NOT NULL
     AND s.totp_suspended_at IS NULL
     AND (s.last_used_step IS NULL OR s.last_used_step < p_step)
     AND EXISTS (
       SELECT 1 FROM public.admin_account a
        WHERE a.id = p_account_id AND a.status = 'active'
     )
   RETURNING s.admin_account_id INTO v_claimed;
  RETURN v_claimed IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_claim_totp_step(uuid, integer, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_claim_totp_step(uuid, integer, bigint) TO qingdan_app;

-- 敏感写二次确认（4B）没有独立挑战行，仅按账号固定增加失败计数与 15 分钟锁定；
-- 只暴露固定最小权限函数，不授予应用直接写 admin_mfa_state 的权力。
CREATE FUNCTION public.developer_mfa_fail_account_attempt(
  p_account_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_state public.admin_mfa_state%ROWTYPE;
  v_new_failures integer;
  v_locked_until timestamptz;
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_state
    FROM public.admin_mfa_state
   WHERE admin_account_id = p_account_id
   FOR UPDATE;
  IF NOT FOUND OR v_state.totp_enabled_at IS NULL THEN
    RETURN NULL;
  END IF;
  v_new_failures := v_state.failed_attempts + 1;
  v_locked_until := v_state.locked_until;
  IF v_state.failed_attempts < 5 AND v_new_failures >= 5 THEN
    v_locked_until := v_now + interval '15 minutes';
  END IF;
  UPDATE public.admin_mfa_state
     SET failed_attempts = v_new_failures,
         last_failed_at = v_now,
         locked_until = v_locked_until,
         updated_at = v_now
   WHERE admin_account_id = p_account_id;
  IF v_state.failed_attempts < 5 AND v_new_failures >= 5 THEN
    INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
    VALUES (p_account_id, 'login_failure_burst', v_now);
  END IF;
  RETURN jsonb_build_object(
    'failedAttempts', v_new_failures,
    'lockedUntil', v_locked_until
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_fail_account_attempt(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_fail_account_attempt(uuid) TO qingdan_app;

-- 4C：来源维度统一失败节流。gate 只读当前桶（事务内持有同源 advisory lock 直至提交/回滚，
-- 从而与 fail 串行、并发不越过阈值）；fail 原子累加并顺带清理所有过期桶，保持每源一行有界状态。
CREATE FUNCTION public.developer_auth_source_gate(
  p_source_hash text,
  p_limit integer,
  p_window_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_row public.admin_mfa_source_throttle%ROWTYPE;
  v_retry integer;
BEGIN
  IF p_source_hash IS NULL OR p_source_hash !~ '^[0-9a-f]{64}$'
     OR p_limit IS NULL OR p_limit < 1
     OR p_window_seconds IS NULL OR p_window_seconds < 1 OR p_window_seconds > 86400
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.auth.source:' || p_source_hash, 0));
  SELECT * INTO v_row
    FROM public.admin_mfa_source_throttle
   WHERE source_hash = p_source_hash
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('blocked', false, 'failureCount', 0, 'retryAfterSeconds', 0);
  END IF;
  IF v_row.expires_at <= v_now THEN
    DELETE FROM public.admin_mfa_source_throttle WHERE source_hash = p_source_hash;
    RETURN jsonb_build_object('blocked', false, 'failureCount', 0, 'retryAfterSeconds', 0);
  END IF;
  IF v_row.failure_count >= p_limit THEN
    v_retry := greatest(1, ceil(extract(epoch FROM (v_row.expires_at - v_now)))::integer);
    RETURN jsonb_build_object(
      'blocked', true,
      'failureCount', v_row.failure_count,
      'retryAfterSeconds', v_retry
    );
  END IF;
  RETURN jsonb_build_object(
    'blocked', false,
    'failureCount', v_row.failure_count,
    'retryAfterSeconds', 0
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_auth_source_gate(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_auth_source_gate(text, integer, integer) TO qingdan_app;

CREATE FUNCTION public.developer_auth_source_fail(
  p_source_hash text,
  p_window_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_row public.admin_mfa_source_throttle%ROWTYPE;
  v_retry integer;
BEGIN
  IF p_source_hash IS NULL OR p_source_hash !~ '^[0-9a-f]{64}$'
     OR p_window_seconds IS NULL OR p_window_seconds < 1 OR p_window_seconds > 86400
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.auth.source:' || p_source_hash, 0));
  -- 有界状态：只保留仍在窗口内的来源桶；过期桶在下一次失败记录时分批回收，
  -- SKIP LOCKED 避免与其他来源并发清理时互相等待/死锁。
  WITH expired AS (
    SELECT source_hash
      FROM public.admin_mfa_source_throttle
     WHERE expires_at <= v_now
     ORDER BY expires_at
     LIMIT 100
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.admin_mfa_source_throttle t
   USING expired e
   WHERE t.source_hash = e.source_hash;
  SELECT * INTO v_row
    FROM public.admin_mfa_source_throttle
   WHERE source_hash = p_source_hash
   FOR UPDATE;
  IF FOUND THEN
    UPDATE public.admin_mfa_source_throttle
       SET failure_count = failure_count + 1,
           last_failed_at = v_now
     WHERE source_hash = p_source_hash
     RETURNING * INTO v_row;
  ELSE
    INSERT INTO public.admin_mfa_source_throttle
      (source_hash, window_started_at, expires_at, failure_count, last_failed_at)
    VALUES
      (p_source_hash, v_now, v_now + make_interval(secs => p_window_seconds), 1, v_now)
    RETURNING * INTO v_row;
  END IF;
  v_retry := greatest(1, ceil(extract(epoch FROM (v_row.expires_at - v_now)))::integer);
  RETURN jsonb_build_object(
    'failureCount', v_row.failure_count,
    'retryAfterSeconds', v_retry
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_auth_source_fail(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_auth_source_fail(text, integer) TO qingdan_app;

-- 4C：已知账号密码失败按窗口计数，在第 5 次失败时记录一次本人 login_failure_burst；
-- 只按账号与既有失败尝试表计算，不接收原始 IP，也不写入手机号到事件。
CREATE FUNCTION public.developer_mfa_record_password_failure(
  p_account_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_phone text;
  v_total integer;
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT a.phone INTO v_phone FROM public.admin_account a WHERE a.id = p_account_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT count(*)::int INTO v_total
    FROM public.admin_password_login_attempt
   WHERE phone = v_phone
     AND succeeded = false
     AND created_at > v_now - interval '15 minutes';
  IF v_total = 5 THEN
    INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
    VALUES (p_account_id, 'login_failure_burst', v_now);
  END IF;
  RETURN jsonb_build_object('failureCount', v_total, 'burstRecorded', v_total = 5);
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_record_password_failure(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_record_password_failure(uuid) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_consume_recovery_code(
  p_account_id uuid,
  p_code_id uuid,
  p_expected_version integer,
  p_recovery_token_hash text,
  p_browser_hash text,
  p_next_token_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_code public.admin_mfa_recovery_code%ROWTYPE;
  v_challenge public.admin_mfa_challenge%ROWTYPE;
  v_remaining integer;
  v_expires timestamptz;
BEGIN
  IF p_account_id IS NULL OR p_code_id IS NULL OR p_expected_version IS NULL OR p_expected_version < 1
     OR p_recovery_token_hash IS NULL OR p_recovery_token_hash !~ '^[0-9a-f]{64}$'
     OR p_browser_hash IS NULL OR p_browser_hash !~ '^[0-9a-f]{64}$'
     OR p_next_token_hash IS NULL OR p_next_token_hash !~ '^[0-9a-f]{64}$'
     OR p_next_token_hash = p_recovery_token_hash
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN RETURN NULL; END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_state.totp_enabled_at IS NULL OR v_state.credential_version <> p_expected_version THEN
    RETURN NULL;
  END IF;
  -- 仅当前浏览器持有有效恢复挑战时，才允许消费恢复码并进入本次恢复绑定。
  SELECT * INTO v_challenge
    FROM public.admin_mfa_challenge
   WHERE token_hash = p_recovery_token_hash
     AND admin_account_id = p_account_id
     AND credential_version = p_expected_version
     AND purpose = 'recovery'
     AND browser_hash = p_browser_hash
     AND revoked_at IS NULL
     AND consumed_at IS NULL
     AND expires_at > v_now
   FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_code
    FROM public.admin_mfa_recovery_code
   WHERE id = p_code_id
     AND admin_account_id = p_account_id
     AND consumed_at IS NULL
     AND revoked_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.admin_mfa_recovery_code
     SET consumed_at = v_now
   WHERE id = p_code_id;
  UPDATE public.admin_mfa_state
     SET totp_suspended_at = coalesce(totp_suspended_at, v_now),
         failed_attempts = 0,
         last_failed_at = NULL,
         locked_until = NULL,
         updated_at = v_now
   WHERE admin_account_id = p_account_id;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  UPDATE public.admin_session
     SET revoked_at = v_now
   WHERE account_id = p_account_id AND revoked_at IS NULL;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  v_expires := v_now + interval '5 minutes';
  INSERT INTO public.admin_mfa_challenge
    (token_hash, admin_account_id, credential_version, purpose, origin, browser_hash, issued_at, expires_at)
  VALUES
    (p_next_token_hash, p_account_id, p_expected_version, 'enrollment', 'recovery', p_browser_hash, v_now, v_expires);
  INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
  VALUES (p_account_id, 'recovery_code_used', v_now);
  SELECT count(*)::int INTO v_remaining
    FROM public.admin_mfa_recovery_code
   WHERE admin_account_id = p_account_id AND consumed_at IS NULL AND revoked_at IS NULL;
  RETURN jsonb_build_object(
    'codeId', p_code_id,
    'batchId', v_code.batch_id,
    'remainingCodes', v_remaining,
    'challengeTokenHash', p_next_token_hash,
    'challengeExpiresAt', v_expires
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_consume_recovery_code(uuid, uuid, integer, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_consume_recovery_code(uuid, uuid, integer, text, text, text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_replace_recovery_codes(
  p_account_id uuid,
  p_session_id uuid,
  p_code_hashes text[]
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_batch_id uuid := gen_random_uuid();
  v_distinct integer;
BEGIN
  IF p_account_id IS NULL OR p_session_id IS NULL
     OR p_code_hashes IS NULL
     OR coalesce(array_length(p_code_hashes, 1), 0) <> 10
     OR array_position(p_code_hashes, NULL) IS NOT NULL
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  SELECT count(DISTINCT h) INTO v_distinct FROM unnest(p_code_hashes) AS x(h);
  IF v_distinct <> 10 OR EXISTS (
    SELECT 1 FROM unnest(p_code_hashes) AS x(h) WHERE length(h) < 8 OR length(h) > 512
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_state.totp_enabled_at IS NULL OR v_state.totp_suspended_at IS NOT NULL THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.admin_session s
     WHERE s.id = p_session_id
       AND s.account_id = p_account_id
       AND s.revoked_at IS NULL
       AND s.expires_at > v_now
       AND s.mfa_verified_at IS NOT NULL
       AND s.mfa_verified_at > v_now - interval '8 hours'
       AND s.last_activity_at IS NOT NULL
       AND s.last_activity_at > v_now - interval '30 minutes'
       AND s.mfa_credential_version = v_state.credential_version
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  UPDATE public.admin_mfa_recovery_code
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  INSERT INTO public.admin_mfa_recovery_code
    (id, admin_account_id, batch_id, code_hash, created_at)
  SELECT gen_random_uuid(), p_account_id, v_batch_id, x.code_hash, v_now
    FROM unnest(p_code_hashes) AS x(code_hash);
  INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
  VALUES (p_account_id, 'recovery_codes_regenerated', v_now);
  RETURN v_batch_id;
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_replace_recovery_codes(uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_replace_recovery_codes(uuid, uuid, text[]) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_verify_session(
  p_session_id uuid,
  p_account_id uuid,
  p_credential_version integer,
  p_device_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_account public.admin_account%ROWTYPE;
  v_state public.admin_mfa_state%ROWTYPE;
  v_session public.admin_session%ROWTYPE;
  v_is_new boolean := false;
  v_known boolean;
BEGIN
  IF p_session_id IS NULL OR p_account_id IS NULL
     OR p_credential_version IS NULL OR p_credential_version < 1
     OR (p_device_hash IS NOT NULL AND p_device_hash !~ '^[0-9a-f]{64}$')
  THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  SELECT * INTO v_account FROM public.admin_account WHERE id = p_account_id FOR SHARE;
  IF NOT FOUND OR v_account.status <> 'active' THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_state FROM public.admin_mfa_state WHERE admin_account_id = p_account_id FOR UPDATE;
  IF NOT FOUND
     OR v_state.totp_enabled_at IS NULL
     OR v_state.totp_suspended_at IS NOT NULL
     OR v_state.credential_version <> p_credential_version
  THEN
    RAISE EXCEPTION 'STATE_CONFLICT' USING ERRCODE = 'P6004';
  END IF;
  SELECT * INTO v_session FROM public.admin_session WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND
     OR v_session.account_id <> p_account_id
     OR v_session.revoked_at IS NOT NULL
     OR v_session.expires_at <= v_now
     OR v_session.mfa_verified_at IS NOT NULL
  THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  UPDATE public.admin_session
     SET mfa_verified_at = v_now,
         mfa_credential_version = p_credential_version,
         last_activity_at = v_now
   WHERE id = p_session_id;
  IF p_device_hash IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.admin_mfa_device d
       WHERE d.admin_account_id = p_account_id AND d.device_hash = p_device_hash
    ) INTO v_known;
    INSERT INTO public.admin_mfa_device (admin_account_id, device_hash, first_seen_at, last_seen_at)
    VALUES (p_account_id, p_device_hash, v_now, v_now)
    ON CONFLICT (admin_account_id, device_hash) DO UPDATE
      SET last_seen_at = EXCLUDED.last_seen_at;
    IF NOT v_known THEN
      v_is_new := true;
      INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
      VALUES (p_account_id, 'new_device_login', v_now);
    END IF;
  END IF;
  RETURN jsonb_build_object(
    'verifiedAt', v_now,
    'isNewDevice', v_is_new
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_verify_session(uuid, uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_verify_session(uuid, uuid, integer, text) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_touch_session(
  p_session_id uuid,
  p_account_id uuid,
  p_touch boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_session public.admin_session%ROWTYPE;
  v_last_activity timestamptz;
BEGIN
  IF p_session_id IS NULL OR p_account_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_session
    FROM public.admin_session
   WHERE id = p_session_id
   FOR UPDATE;
  IF NOT FOUND
     OR v_session.account_id <> p_account_id
     OR v_session.revoked_at IS NOT NULL
     OR v_session.expires_at <= v_now
     OR v_session.mfa_verified_at IS NULL
     OR v_session.mfa_verified_at <= v_now - interval '8 hours'
     OR v_session.last_activity_at IS NULL
     OR v_session.last_activity_at <= v_now - interval '30 minutes'
     OR NOT EXISTS (
       SELECT 1 FROM public.admin_account a
        WHERE a.id = p_account_id AND a.status = 'active'
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.admin_mfa_state st
        WHERE st.admin_account_id = p_account_id
          AND st.totp_enabled_at IS NOT NULL
          AND st.totp_suspended_at IS NULL
          AND st.credential_version = v_session.mfa_credential_version
     )
  THEN
    RETURN jsonb_build_object('valid', false);
  END IF;
  v_last_activity := v_session.last_activity_at;
  IF p_touch THEN
    UPDATE public.admin_session
       SET last_activity_at = v_now
     WHERE id = p_session_id
     RETURNING last_activity_at INTO v_last_activity;
  END IF;
  RETURN jsonb_build_object(
    'valid', true,
    'sessionId', v_session.id,
    'verifiedAt', v_session.mfa_verified_at,
    'lastActivityAt', v_last_activity,
    'expiresAt', v_session.expires_at,
    'credentialVersion', v_session.mfa_credential_version
  );
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_touch_session(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_touch_session(uuid, uuid, boolean) TO qingdan_app;

CREATE FUNCTION public.developer_mfa_logout_all(
  p_session_id uuid,
  p_account_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_revoked integer;
BEGIN
  IF p_session_id IS NULL OR p_account_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('developer.mfa:' || p_account_id::text, 0));
  IF NOT EXISTS (
    SELECT 1
      FROM public.admin_session s
      JOIN public.admin_account a ON a.id = s.account_id
      JOIN public.admin_mfa_state st ON st.admin_account_id = s.account_id
     WHERE s.id = p_session_id
       AND s.account_id = p_account_id
       AND s.revoked_at IS NULL
       AND s.expires_at > v_now
       AND s.mfa_verified_at IS NOT NULL
       AND s.mfa_verified_at > v_now - interval '8 hours'
       AND s.last_activity_at IS NOT NULL
       AND s.last_activity_at > v_now - interval '30 minutes'
       AND s.mfa_credential_version = st.credential_version
       AND a.status = 'active'
       AND st.totp_enabled_at IS NOT NULL
       AND st.totp_suspended_at IS NULL
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  UPDATE public.admin_session
     SET revoked_at = v_now
   WHERE account_id = p_account_id AND revoked_at IS NULL;
  GET DIAGNOSTICS v_revoked = ROW_COUNT;
  UPDATE public.admin_mfa_challenge
     SET revoked_at = v_now
   WHERE admin_account_id = p_account_id AND revoked_at IS NULL;
  DELETE FROM public.admin_mfa_enrollment WHERE admin_account_id = p_account_id;
  INSERT INTO public.admin_mfa_security_event (admin_account_id, category, occurred_at)
  VALUES (p_account_id, 'all_sessions_revoked', v_now);
  RETURN jsonb_build_object('revokedSessions', v_revoked);
END;
$$;
REVOKE ALL ON FUNCTION public.developer_mfa_logout_all(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_mfa_logout_all(uuid, uuid) TO qingdan_app;

-- 新表只授予应用角色只读；写入只能经上述固定函数；不扩展 admin_session / admin_account 既有列级授权。
REVOKE ALL ON TABLE
  public.admin_mfa_state,
  public.admin_mfa_initialization,
  public.admin_mfa_enrollment,
  public.admin_mfa_challenge,
  public.admin_mfa_recovery_code,
  public.admin_mfa_security_event,
  public.admin_mfa_device,
  public.admin_mfa_source_throttle
FROM PUBLIC;
GRANT SELECT ON TABLE
  public.admin_mfa_state,
  public.admin_mfa_initialization,
  public.admin_mfa_enrollment,
  public.admin_mfa_challenge,
  public.admin_mfa_recovery_code,
  public.admin_mfa_security_event,
  public.admin_mfa_device,
  public.admin_mfa_source_throttle
TO qingdan_app;

-- 4D：前向替换原固定脱敏投影函数 developer_audit_list，补齐 8 个已实现 MFA 认证动作
-- 与人工重置 api_integration.admin_account.mfa_reset；保持原签名、返回列、SECURITY DEFINER、
-- 固定 search_path、REVOKE PUBLIC 与仅 qingdan_app EXECUTE 的最小授权；原历史迁移不改。
CREATE OR REPLACE FUNCTION public.developer_audit_list(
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
    'api_integration.admin_auth.mfa_setup',
    'api_integration.admin_auth.mfa_verify',
    'api_integration.admin_auth.mfa_recover',
    'api_integration.admin_auth.mfa_ack',
    'api_integration.admin_auth.mfa_cancel',
    'api_integration.admin_auth.mfa_regenerate',
    'api_integration.admin_auth.logout_all',
    'api_integration.admin_auth.security_events',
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
    'api_integration.admin_account.mfa_reset',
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
           WHEN l.action = 'api_integration.admin_account.mfa_reset' THEN 'mfa_reset'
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
REVOKE ALL ON FUNCTION public.developer_audit_list(
  uuid, uuid, timestamptz, uuid, text, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.developer_audit_list(
  uuid, uuid, timestamptz, uuid, text, integer
) TO qingdan_app;

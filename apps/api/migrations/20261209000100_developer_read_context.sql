-- #612 开发者只读上下文：唯一主账号、逐公司授权与会话级选择。
--
-- 写权限只属于表 owner（受控运维连接/迁移身份）：
--   * developer_read_primary 全局最多一行，绝不自动插入；
--   * developer_read_grant 只按公司逐条授权；重装授权会换新 generation；
--   * developer_read_selection 由唯一入口函数在事务内维护。
-- qingdan_app（共享角色）与 qingdan_tenant_writer（写池）都不直接持有这三张表的权限。
-- 内部上下文函数只供带审计的 dispatch 调用，不授予运行角色；
-- 函数本身不会创建主账号或授权行。

CREATE TABLE developer_read_primary (
  account_id uuid PRIMARY KEY REFERENCES admin_account (id) ON DELETE CASCADE,
  -- 常量唯一键把「主账号」压成全局一行，避免出现第二个主账号。
  singleton boolean NOT NULL DEFAULT true CHECK (singleton),
  CONSTRAINT developer_read_primary_singleton_key UNIQUE (singleton)
);

-- company.id 本身唯一；这里补 (tenant_id, id) 组合键，供授权/选择做同户复合外键。
ALTER TABLE company ADD CONSTRAINT company_tenant_id_key UNIQUE (tenant_id, id);

CREATE TABLE developer_read_grant (
  account_id uuid NOT NULL REFERENCES developer_read_primary (account_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  -- selection 绑定 generation：删掉再重装同一公司授权，旧 selection 不会自动复活。
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (account_id, tenant_id, company_id),
  CONSTRAINT developer_read_grant_company_fk
    FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id)
);

-- 任何 UPDATE（含 upsert 重装）都换 generation，防止旧上下文复用。
CREATE FUNCTION developer_read_grant_rotate_generation() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  NEW.generation := gen_random_uuid();
  NEW.granted_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION developer_read_grant_rotate_generation() FROM PUBLIC;
CREATE TRIGGER developer_read_grant_rotate_generation
  BEFORE UPDATE ON developer_read_grant
  FOR EACH ROW EXECUTE FUNCTION developer_read_grant_rotate_generation();

CREATE TABLE developer_read_selection (
  session_id uuid PRIMARY KEY REFERENCES admin_session (id) ON DELETE CASCADE,
  -- 选择绑定当前主账号；主账号被删除/重新指定时随 FK 一起失效。
  account_id uuid NOT NULL REFERENCES developer_read_primary (account_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenant (id),
  company_id uuid,
  selection_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  -- 选中公司时记录当时授权行的 generation；NULL 表示只选了户。
  grant_generation uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT developer_read_selection_company_fk
    FOREIGN KEY (account_id, tenant_id, company_id)
    REFERENCES developer_read_grant (account_id, tenant_id, company_id) ON DELETE CASCADE,
  CONSTRAINT developer_read_selection_company_generation_check CHECK (
    (company_id IS NULL AND grant_generation IS NULL)
    OR (company_id IS NOT NULL AND grant_generation IS NOT NULL)
  )
);

REVOKE ALL ON TABLE developer_read_primary, developer_read_grant, developer_read_selection
  FROM PUBLIC, qingdan_app, qingdan_tenant_writer;

CREATE FUNCTION developer_read_context(
  p_account uuid,
  p_session uuid,
  p_op text,
  p_tenant uuid,
  p_company uuid,
  p_selection uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_session_account uuid;
  v_selection public.developer_read_selection%ROWTYPE;
  v_selection_id uuid;
  v_generation uuid;
  v_items jsonb;
BEGIN
  IF p_op IS NULL OR p_op NOT IN ('tenants', 'tenant', 'companies', 'company', 'clear', 'assert') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_account IS NULL OR p_session IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- 锁序固定：session -> account -> primary -> selection -> grant。
  IF p_op IN ('tenant', 'company', 'clear') THEN
    SELECT s.account_id INTO v_session_account
      FROM public.admin_session s
     WHERE s.id = p_session
       AND s.account_id = p_account
       AND s.revoked_at IS NULL
       AND s.expires_at > clock_timestamp()
     FOR UPDATE;
  ELSE
    SELECT s.account_id INTO v_session_account
      FROM public.admin_session s
     WHERE s.id = p_session
       AND s.account_id = p_account
       AND s.revoked_at IS NULL
       AND s.expires_at > clock_timestamp()
     FOR SHARE;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.admin_account a
   WHERE a.id = p_account
     AND a.status = 'active'
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.developer_read_primary pr
   WHERE pr.account_id = p_account
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_op = 'tenants' THEN
    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('id', t.id, 'name', t.name)
               ORDER BY t.name, t.id
             ),
             '[]'::jsonb
           )
      INTO v_items
      FROM public.tenant t
     WHERE t.status = '启用'
       AND EXISTS (
         SELECT 1
           FROM public.developer_read_grant g
           JOIN public.company c ON (c.tenant_id,c.id)=(g.tenant_id,g.company_id) AND c.status='启用'
          WHERE g.account_id = p_account
            AND g.tenant_id = t.id
       );
    RETURN jsonb_build_object('items', v_items);
  END IF;

  -- 所有返回该户数据的操作都复核当前租户状态，不只在选择时检查。
  IF p_op <> 'clear' THEN
    PERFORM 1 FROM public.tenant WHERE id=p_tenant AND status='启用' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
  END IF;
  IF p_op = 'tenant' THEN
    IF p_tenant IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    PERFORM 1
      FROM public.developer_read_grant g
      JOIN public.company c ON (c.tenant_id,c.id)=(g.tenant_id,g.company_id) AND c.status='启用'
     WHERE g.account_id = p_account
       AND g.tenant_id = p_tenant
     LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_selection
      FROM public.developer_read_selection
     WHERE session_id = p_session
     FOR UPDATE;

    IF FOUND THEN
      IF v_selection.account_id IS DISTINCT FROM p_account
         OR v_selection.selection_id IS DISTINCT FROM p_selection THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      -- 同户重选且尚未选公司：幂等返回，不无谓轮换。
      IF v_selection.tenant_id = p_tenant AND v_selection.company_id IS NULL THEN
        RETURN jsonb_build_object(
          'selectionId', v_selection.selection_id,
          'tenantId', v_selection.tenant_id,
          'companyId', NULL
        );
      END IF;

      UPDATE public.developer_read_selection
         SET tenant_id = p_tenant,
             company_id = NULL,
             grant_generation = NULL,
             selection_id = gen_random_uuid(),
             updated_at = now()
       WHERE session_id = p_session
       RETURNING selection_id INTO v_selection_id;
    ELSE
      -- 新会话：p_selection 与「当前选择」都为 NULL；一旦落库就必须带当前 token。
      IF p_selection IS NOT NULL THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
      END IF;

      INSERT INTO public.developer_read_selection(session_id, account_id, tenant_id)
      VALUES (p_session, p_account, p_tenant)
      RETURNING selection_id INTO v_selection_id;
    END IF;

    RETURN jsonb_build_object(
      'selectionId', v_selection_id,
      'tenantId', p_tenant,
      'companyId', NULL
    );
  END IF;

  IF p_op = 'companies' THEN
    IF p_tenant IS NULL OR p_selection IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_selection
      FROM public.developer_read_selection
     WHERE session_id = p_session
     FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_selection.account_id IS DISTINCT FROM p_account
       OR v_selection.tenant_id IS DISTINCT FROM p_tenant
       OR v_selection.selection_id IS DISTINCT FROM p_selection THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT coalesce(
             jsonb_agg(
               jsonb_build_object('id', c.id, 'name', c.name)
               ORDER BY c.name, c.id
             ),
             '[]'::jsonb
           )
      INTO v_items
      FROM public.developer_read_grant g
      JOIN public.company c
        ON c.id = g.company_id
       AND c.tenant_id = g.tenant_id
     WHERE g.account_id = p_account
       AND g.tenant_id = p_tenant AND c.status='启用';
    RETURN jsonb_build_object('items', v_items);
  END IF;

  IF p_op IN ('company','assert') THEN
    PERFORM 1 FROM public.company WHERE (tenant_id,id)=(p_tenant,p_company) AND status='启用' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
  END IF;
  IF p_op = 'company' THEN
    IF p_tenant IS NULL OR p_company IS NULL OR p_selection IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_selection
      FROM public.developer_read_selection
     WHERE session_id = p_session
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_selection.account_id IS DISTINCT FROM p_account
       OR v_selection.tenant_id IS DISTINCT FROM p_tenant
       OR v_selection.selection_id IS DISTINCT FROM p_selection THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT g.generation INTO v_generation
      FROM public.developer_read_grant g
     WHERE g.account_id = p_account
       AND g.tenant_id = p_tenant
       AND g.company_id = p_company
     FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- 轮换 selectionId：同一标签页的旧 token 立即失效。
    UPDATE public.developer_read_selection
       SET company_id = p_company,
           grant_generation = v_generation,
           selection_id = gen_random_uuid(),
           updated_at = now()
     WHERE session_id = p_session
     RETURNING selection_id INTO v_selection_id;

    RETURN jsonb_build_object(
      'selectionId', v_selection_id,
      'tenantId', p_tenant,
      'companyId', p_company
    );
  END IF;

  IF p_op = 'clear' THEN
    IF p_selection IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_selection
      FROM public.developer_read_selection
     WHERE session_id = p_session
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_selection.account_id IS DISTINCT FROM p_account
       OR v_selection.selection_id IS DISTINCT FROM p_selection THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- 删除行即回到「无选择」；旧 token 无行可匹配，自然失效。
    DELETE FROM public.developer_read_selection WHERE session_id = p_session;
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- assert：供另一个固定只读函数在同一事务内锁定并确认上下文。
  IF p_tenant IS NULL OR p_company IS NULL OR p_selection IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_selection
    FROM public.developer_read_selection
   WHERE session_id = p_session
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_selection.account_id IS DISTINCT FROM p_account
     OR v_selection.tenant_id IS DISTINCT FROM p_tenant
     OR v_selection.company_id IS DISTINCT FROM p_company
     OR v_selection.selection_id IS DISTINCT FROM p_selection THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- 必须仍命中同一 generation 的有效授权；锁到事务结束，撤销不能在本事务中途穿透。
  PERFORM 1
    FROM public.developer_read_grant g
   WHERE g.account_id = p_account
     AND g.tenant_id = p_tenant
     AND g.company_id = p_company
     AND g.generation = v_selection.grant_generation
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION developer_read_context(uuid, uuid, text, uuid, uuid, uuid)
  FROM PUBLIC, qingdan_app, qingdan_tenant_writer;

-- 已验签商户和模拟支付单在建立租户上下文前，仅需定位租户。
CREATE FUNCTION public.payment_company_tenant(uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT c.tenant_id FROM public.company AS c WHERE c.id = $1 $$;
REVOKE ALL ON FUNCTION public.payment_company_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.payment_company_tenant(uuid) TO qingdan_app;

CREATE FUNCTION public.payment_request_tenant(text) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT r.tenant_id FROM public.payment_request AS r WHERE r.provider_order_no = $1 LIMIT 2 $$;
REVOKE ALL ON FUNCTION public.payment_request_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.payment_request_tenant(text) TO qingdan_app;

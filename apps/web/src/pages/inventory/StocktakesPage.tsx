import { useQuery } from '@tanstack/react-query';
import { allows } from '../../lib/access';
import { useActiveCompany } from '../../layouts/company-switcher';
import { authApi, authKeys } from '../auth/auth-api';
import { StocktakesPanel } from '../reversals/StocktakesPanel';

/**
 * 库存盘点页（#143）。
 *
 * 复用冲正页的 I 盘点分栏，避免同一套 D47/D67/D71 规则维护两份：
 * - 差异方向与盘盈/盘亏权限拆分；
 * - 创建、详情、强 If-Match 审批；
 * - 审批后刷新批次与流水。
 */
export function StocktakesPage() {
  const { companyId } = useActiveCompany();
  const me = useQuery({
    queryKey: authKeys.me,
    queryFn: authApi.me,
  });
  const companyIds = me.data?.companyIds ?? [];
  const effectiveCompanyId = companyIds.includes(companyId)
    ? companyId
    : (companyIds[0] ?? '');

  return (
    <section className="page-body">
      <StocktakesPanel
        standalone
        canIncrease={allows(me.data?.scope, 'stocktake', 'create')}
        canDecrease={allows(me.data?.scope, 'stocktake', 'delete')}
        canApprove={allows(me.data?.scope, 'stocktake', 'approve')}
        companyIds={companyIds}
        companyId={effectiveCompanyId}
        onCompanyChange={() => undefined}
      />
    </section>
  );
}

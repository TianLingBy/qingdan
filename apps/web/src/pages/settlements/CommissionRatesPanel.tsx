import type { CommissionRate, CommissionRateCreateInput } from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../../api/client';
import { ListEmpty, ListError, ListLoading } from '../../components/ListStates';
import { fetchEmployees } from '../../api/platform';
import { buildEmployeeNameMap, shortIdLabel } from '../../lib/employee-directory';
import { Alert, Button, Card, CardHeader } from '../../ui';
import { useCompanyLabel } from '../../lib/company-directory';
import {
  commissionRateQueryKeys,
  commissionRatesApi,
  describeCommissionRateError,
  formatRatePercent,
  percentToRate,
  todayIsoDate,
} from './commission-rates-api';

/**
 * 提成比例配置面板（结算单 C 页的从属入口；#214 / D77 / D36）。
 *
 * 为什么挂在 C 单页而不是单开一页：提成是 C 单的派生数字（D36 以 C 单为单位、不跨单归并），
 * 22 页 IA 里没有「提成配置」这一页（prototype-v0 §2 把提成并进 C 单）。
 *
 * 四条边界：
 * 1. **公司只能选自己已授权的**：下拉取 `GET /auth/me` 的 `companyIds`，不用公司目录全量——
 *    前端多给一个选项，用户点下去只会拿到 403，等于骗人（D15）。
 * 2. **员工按所选公司过滤**：员工必须先绑定到该公司（`employee.companies`），
 *    否则服务端回 422（D80）；这里提前收窄，别让人白填一遍。
 * 3. **比例按百分比输入、按 decimal 提交**：界面 `5`（%），请求体 `0.05`，换算走定点（D54）。
 * 4. **只读不猜**：列表、比例、生效日全部渲染服务端返回值；不重算提成，不动算法（D36 快照）。
 */

/** 员工选项查询键（与姓名簿分开：这里要把 403 暴露出来给用户看）。 */
const COMMISSION_EMPLOYEE_OPTIONS_KEY = ['employees', 'commission-options'] as const;

interface CommissionRatesPanelProps {
  /** 当前身份已授权公司（`/auth/me` 的 `companyIds`）。 */
  readonly companyIds: readonly string[];
  readonly canCreate: boolean;
  readonly canDelete: boolean;
}

export function CommissionRatesPanel({
  companyIds,
  canCreate,
  canDelete,
}: CommissionRatesPanelProps) {
  const queryClient = useQueryClient();
  const companyLabel = useCompanyLabel();

  const [companyId, setCompanyId] = useState<string>(companyIds[0] ?? '');
  const [employeeFilter, setEmployeeFilter] = useState('');
  const [formEmployeeId, setFormEmployeeId] = useState('');
  const [formPercent, setFormPercent] = useState('');
  const [formEffectiveFrom, setFormEffectiveFrom] = useState(() => todayIsoDate());
  const [formError, setFormError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 授权公司可能在面板打开后才回填（`/auth/me` 还在加载），补一次默认值。
  useEffect(() => {
    if (companyId === '' && companyIds[0] !== undefined) setCompanyId(companyIds[0]);
  }, [companyIds, companyId]);

  const filters = useMemo(
    () => ({
      companyId: companyId === '' ? undefined : companyId,
      employeeId: employeeFilter === '' ? undefined : employeeFilter,
    }),
    [companyId, employeeFilter],
  );

  const list = useQuery({
    queryKey: commissionRateQueryKeys.list(filters),
    queryFn: () => commissionRatesApi.list(filters),
    enabled: companyId !== '',
  });

  /**
   * 员工名册：既要给「提成归属人」渲染姓名，也要给新增表单提供选项。
   * 读员工要组织域权限（`employee.read`）——老板有，财务未必有，所以 `isError` 要能看见，
   * 不能像姓名簿那样静默吞掉，否则表单会显示成「没有员工」而不是「没权限」。
   */
  const employeesQuery = useQuery({
    queryKey: COMMISSION_EMPLOYEE_OPTIONS_KEY,
    queryFn: () => fetchEmployees(),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const employees = employeesQuery.data?.items ?? [];
  const nameMap = useMemo(() => buildEmployeeNameMap(employees), [employees]);
  const employeeLabel = (id: string | null): string => {
    if (id === null) return '—';
    return nameMap.get(id) ?? shortIdLabel(id);
  };

  /** 该公司下可配置的员工（员工必须已绑定公司，否则服务端 422，D80）。 */
  const companyEmployees = useMemo(
    () =>
      employees.filter((employee) =>
        employee.companies.some((binding) => binding.companyId === companyId),
      ),
    [employees, companyId],
  );

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['commission-rates', 'list'] });

  const create = useMutation({
    mutationFn: (input: CommissionRateCreateInput) => commissionRatesApi.create(input),
    onSuccess: (rate) => {
      setFormPercent('');
      setFormError(null);
      setPanelError(null);
      setNotice(
        `已为「${employeeLabel(rate.employeeId)}」配置 ${formatRatePercent(rate.rate)}，自 ${rate.effectiveFrom} 起生效。`,
      );
      void invalidate();
    },
    onError: (error) => setFormError(describeCommissionRateError(error)),
  });

  const remove = useMutation({
    mutationFn: (rate: CommissionRate) => commissionRatesApi.remove(rate.id),
    onSuccess: (rate) => {
      setPanelError(null);
      setNotice(
        `已删除「${employeeLabel(rate.employeeId)}」${formatRatePercent(rate.rate)}（${rate.effectiveFrom} 生效的那条）。已结算单不受影响。`,
      );
      void invalidate();
    },
    onError: (error) => {
      // 404 = 别人先删了：结果和目标一致，刷新掉这一行，别让用户对着一条幻影点第二次。
      if (error instanceof ApiError && error.code === 'NOT_FOUND') void invalidate();
      setPanelError(describeCommissionRateError(error));
    },
  });

  const submit = () => {
    if (companyId === '') {
      setFormError('请先选择公司（当前账号没有可用公司）');
      return;
    }
    if (formEmployeeId === '') {
      setFormError('请选择提成归属人');
      return;
    }
    const rate = percentToRate(formPercent);
    if (rate === null) {
      setFormError('提成比例请填 0–100 的百分比，最多 4 位小数（例：5、7.5、0.125）');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(formEffectiveFrom)) {
      setFormError('请选择生效日（含当日）');
      return;
    }
    setFormError(null);
    setNotice(null);
    create.mutate({ companyId, employeeId: formEmployeeId, rate, effectiveFrom: formEffectiveFrom });
  };

  const askRemove = (rate: CommissionRate) => {
    const message = `确认删除「${employeeLabel(rate.employeeId)}」${formatRatePercent(rate.rate)}（${rate.effectiveFrom} 起生效）这条配置吗？\n\n已结算的 C 单不受影响；之后新结算的 C 单会按剩下的配置计算。`;
    if (globalThis.confirm?.(message) === false) return;
    setNotice(null);
    remove.mutate(rate);
  };

  const rows = list.data?.items ?? [];
  const noCompany = companyIds.length === 0;

  return (
    <Card className="commission-panel">
      <CardHeader title="提成比例配置" />
      <div className="commission-panel-body">
        {noCompany ? (
          <Alert kind="warn">
            当前账号没有可用公司，无法查询或配置提成比例。
          </Alert>
        ) : null}

        <div className="commission-row">
          <label className="commission-field">
            <span>公司</span>
            <select
              value={companyId}
              onChange={(event) => {
                setCompanyId(event.target.value);
                setEmployeeFilter('');
                setFormEmployeeId('');
                setNotice(null);
                setPanelError(null);
              }}
              disabled={companyIds.length <= 1}
              className="commission-control"
            >
              {noCompany ? <option value="">没有可用公司</option> : null}
              {companyIds.map((id) => (
                <option key={id} value={id}>
                  {companyLabel(id)}
                </option>
              ))}
            </select>
          </label>

          <label className="commission-field">
            <span>归属人筛选</span>
            <select
              value={employeeFilter}
              onChange={(event) => setEmployeeFilter(event.target.value)}
              disabled={employeesQuery.isError}
              className="commission-control"
            >
              <option value="">全部归属人</option>
              {companyEmployees.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employee.name}（{employee.employeeNo}）
                </option>
              ))}
            </select>
          </label>
        </div>

        {employeesQuery.isError ? (
          <Alert kind="warn">
            无法加载员工名册：当前身份没有 employee.read 权限。
          </Alert>
        ) : null}

        {canCreate ? (
          <div className="commission-create">
            <label className="commission-field">
              <span>提成归属人</span>
              <select
                value={formEmployeeId}
                onChange={(event) => setFormEmployeeId(event.target.value)}
                disabled={employeesQuery.isError || companyEmployees.length === 0}
                className="commission-control commission-control-wide"
              >
                <option value="">
                  {companyEmployees.length === 0 ? '该公司下没有可配置的员工' : '请选择员工'}
                </option>
                {companyEmployees.map((employee) => (
                  <option key={employee.id} value={employee.id}>
                    {employee.name}（{employee.employeeNo}）
                  </option>
                ))}
              </select>
            </label>

            <label className="commission-field">
              <span>提成比例（%）</span>
              <span className="commission-percent">
                <input
                  value={formPercent}
                  onChange={(event) => setFormPercent(event.target.value)}
                  inputMode="decimal"
                  placeholder="5"
                  className="commission-control commission-control-num"
                />
                <span className="commission-unit">%</span>
              </span>
            </label>

            <label className="commission-field">
              <span>生效日（含当日）</span>
              <input
                type="date"
                value={formEffectiveFrom}
                onChange={(event) => setFormEffectiveFrom(event.target.value)}
                className="commission-control"
              />
            </label>

            <Button
              variant="pri"
              onClick={submit}
              disabled={create.isPending || noCompany || companyEmployees.length === 0}
            >
              {create.isPending ? '提交中…' : '保存配置'}
            </Button>
          </div>
        ) : (
          <p className="commission-hint">
            需要 commission.create 权限；当前身份只能查看。
          </p>
        )}

        {formError ? <Alert kind="bad">{formError}</Alert> : null}
        {panelError ? <Alert kind="bad">{panelError}</Alert> : null}
        {notice ? <Alert kind="ok">{notice}</Alert> : null}

        <div className="commission-table-wrap">
          {companyId === '' ? (
            <ListEmpty title="请先选择公司。" />
          ) : list.isPending ? (
            <ListLoading label="正在加载配置…" rows={2} />
          ) : list.error ? (
            <ListError
              title="提成配置加载失败"
              error={list.error}
              message={describeCommissionRateError(list.error)}
              onRetry={() => void list.refetch()}
            />
          ) : rows.length === 0 ? (
            <ListEmpty title="该公司还没有提成配置。" />
          ) : (
            <table className="commission-table">
              <thead>
                <tr>
                  <th>公司</th>
                  <th>提成归属人</th>
                  <th>提成比例</th>
                  <th>生效日</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((rate) => (
                  <tr key={rate.id}>
                    <td title={rate.companyId}>{companyLabel(rate.companyId)}</td>
                    <td className="commission-strong" title={rate.employeeId}>
                      {employeeLabel(rate.employeeId)}
                    </td>
                    <td className="mono commission-strong">
                      {formatRatePercent(rate.rate)}
                    </td>
                    <td>{rate.effectiveFrom}</td>
                    <td>
                      {canDelete ? (
                        <Button
                          variant="danger"
                          onClick={() => askRemove(rate)}
                          disabled={remove.isPending}
                        >
                          删除
                        </Button>
                      ) : (
                        <span className="commission-hint">无删除权限</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Card>
  );
}

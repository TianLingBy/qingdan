import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createEmployee,
  fetchCompanyCandidates,
  fetchPositionCandidates,
  type EmployeeSummary,
} from '../../api/platform';
import { Alert, Button, Field, FormGrid, Hint, Input, Modal, ModalActs, Select } from '../../ui';
import {
  EMPTY_EMPLOYEE_CREATE_DRAFT,
  companyCandidateLabel,
  describeCandidateEmpty,
  describeCandidateLoadError,
  describeEmployeeCreateError,
  employeeCreateCandidateQueryKey,
  employeeCreatePayload,
  reconcileEmployeeCreateDraft,
  selectableCompanyCandidates,
  selectablePositionCandidates,
  validateEmployeeCreateDraft,
  type EmployeeCreateDraft,
  type EmployeeCreateFieldErrors,
} from './employee-create';

export interface EmployeeCreateModalProps {
  readonly tenantId: string;
  readonly employeeId: string;
  readonly authorizedCompanyIds: readonly string[];
  readonly onClose: () => void;
  readonly onCreated: (employee: EmployeeSummary) => void;
}

/**
 * 新增员工弹窗（#649）：本人确认后只提交契约四字段。
 *
 * 守卫：
 * - 候选缓存按当前租户 + 员工隔离；每次打开 / 重开都强制重新读取并等待结果，刷新中或失败
 *   绝不展示或提交旧缓存选项；
 * - 公司与岗位候选各自读取**全部分页**；任一读取失败 / 为空都不允许提交；
 * - 最新候选淘汰掉已选公司/岗位时，移除失效选择并提示重选，其他有效字段保留；
 * - 提交前同步核对所选公司和岗位均属于最新有效候选；提交中同步 ref + 状态双锁，防重复点击 / 回车；
 * - 字段错误 / 服务端冲突在表单内提示并保留草稿，手机号冲突可直接改号重试；
 * - 取消 / 关闭不写任何数据；成功只报工号并清稿。
 */
export function EmployeeCreateModal({
  tenantId,
  employeeId,
  authorizedCompanyIds,
  onClose,
  onCreated,
}: EmployeeCreateModalProps) {
  const [draft, setDraft] = useState<EmployeeCreateDraft>(EMPTY_EMPLOYEE_CREATE_DRAFT);
  const [fieldErrors, setFieldErrors] = useState<EmployeeCreateFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const companyQuery = useQuery({
    queryKey: employeeCreateCandidateQueryKey({ tenantId, employeeId }, 'companies'),
    queryFn: fetchCompanyCandidates,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  });
  const positionQuery = useQuery({
    queryKey: employeeCreateCandidateQueryKey({ tenantId, employeeId }, 'positions'),
    queryFn: fetchPositionCandidates,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  });

  // 有旧缓存也不能直接当有效候选：必须等本次挂载后的刷新结果落地。
  const companyLoading =
    companyQuery.isPending || companyQuery.isFetching || !companyQuery.isFetchedAfterMount;
  const positionLoading =
    positionQuery.isPending || positionQuery.isFetching || !positionQuery.isFetchedAfterMount;
  const companyReady = companyQuery.isSuccess && !companyLoading;
  const positionReady = positionQuery.isSuccess && !positionLoading;
  const candidatesReady = companyReady && positionReady;
  const candidateLoading = companyLoading || positionLoading;

  const companies = useMemo(
    () =>
      companyReady ? selectableCompanyCandidates(companyQuery.data ?? [], authorizedCompanyIds) : [],
    [companyReady, companyQuery.data, authorizedCompanyIds],
  );
  const positions = useMemo(
    () => (positionReady ? selectablePositionCandidates(positionQuery.data ?? []) : []),
    [positionReady, positionQuery.data],
  );

  const candidateIssues: string[] = [];
  if (!companyLoading) {
    if (companyQuery.isError) {
      candidateIssues.push(describeCandidateLoadError('company', companyQuery.error));
    } else if (companyReady && companies.length === 0) {
      candidateIssues.push(describeCandidateEmpty('company'));
    }
  }
  if (!positionLoading) {
    if (positionQuery.isError) {
      candidateIssues.push(describeCandidateLoadError('position', positionQuery.error));
    } else if (positionReady && positions.length === 0) {
      candidateIssues.push(describeCandidateEmpty('position'));
    }
  }

  const candidateBlocked = candidateLoading || candidateIssues.length > 0;
  const companyBlocked = !companyReady || companies.length === 0;
  const positionBlocked = !positionReady || positions.length === 0;

  // 候选刷新成功后：清理已失效选择并提示重选，不动姓名/手机号及仍有效的字段。
  useEffect(() => {
    if (!candidatesReady) return;
    const reconciliation = reconcileEmployeeCreateDraft(draft, companies, positions);
    if (!reconciliation.changed) return;
    setDraft(reconciliation.draft);
    setFieldErrors((previous) => ({ ...previous, ...reconciliation.fieldErrors }));
    setFormError(null);
  }, [candidatesReady, companies, positions, draft]);

  const updateField = <K extends keyof EmployeeCreateDraft>(
    key: K,
    value: EmployeeCreateDraft[K],
  ) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setFormError(null);
    setFieldErrors((previous) => {
      if (previous[key] === undefined) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const handleCancel = () => {
    if (submittingRef.current) return;
    onClose();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current) return;
    if (candidateBlocked) return;
    // 提交前再按本次渲染拿到的“最新有效候选”同步核对，绝不把旧选择提交出去。
    const reconciliation = reconcileEmployeeCreateDraft(draft, companies, positions);
    if (reconciliation.changed) {
      setDraft(reconciliation.draft);
      setFieldErrors((previous) => ({ ...previous, ...reconciliation.fieldErrors }));
      setFormError(null);
      return;
    }
    const errors = validateEmployeeCreateDraft(draft);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const payload = employeeCreatePayload(draft);
    submittingRef.current = true;
    setSubmitting(true);
    setFormError(null);
    try {
      const created = await createEmployee(payload);
      submittingRef.current = false;
      setSubmitting(false);
      setDraft(EMPTY_EMPLOYEE_CREATE_DRAFT);
      setFieldErrors({});
      onCreated(created);
    } catch (error) {
      submittingRef.current = false;
      setSubmitting(false);
      const view = describeEmployeeCreateError(error);
      if (view.phoneError) {
        setFieldErrors((previous) => ({ ...previous, phone: view.phoneError ?? undefined }));
        setFormError('手机号冲突，请修改手机号后重试；当前填写内容已保留。');
      } else {
        setFormError(view.message);
      }
    }
  };

  const companyPlaceholder = companyLoading
    ? '公司读取中…'
    : companyQuery.isError
      ? '公司候选不可用'
      : companies.length === 0
        ? '没有可选公司'
        : '请选择公司';
  const positionPlaceholder = positionLoading
    ? '岗位读取中…'
    : positionQuery.isError
      ? '岗位候选不可用'
      : positions.length === 0
        ? '没有可选岗位'
        : '请选择岗位';

  return (
    <Modal
      title="新增员工"
      subtitle="填写姓名、11 位手机号，明确选择公司和岗位后确认提交；工号由服务端自动生成。"
      onClose={submitting ? undefined : handleCancel}
    >
      <form onSubmit={(event) => void handleSubmit(event)} noValidate>
        <FormGrid>
          <Field label="姓名" required error={fieldErrors.name}>
            <Input
              name="name"
              value={draft.name}
              onChange={(value) => updateField('name', value)}
              placeholder="1-64 个字"
              disabled={submitting}
              error={Boolean(fieldErrors.name)}
            />
          </Field>
          <Field label="手机号" required error={fieldErrors.phone}>
            <Input
              name="phone"
              value={draft.phone}
              onChange={(value) => updateField('phone', value)}
              placeholder="11 位手机号"
              disabled={submitting}
              error={Boolean(fieldErrors.phone)}
            />
          </Field>
          <Field label="公司" required error={fieldErrors.companyIds}>
            <Select
              ariaLabel="公司"
              value={draft.companyIds[0] ?? ''}
              onChange={(value) => updateField('companyIds', value ? [value] : [])}
              options={[
                { value: '', label: companyPlaceholder },
                ...companies.map((company) => ({
                  value: company.id,
                  label: companyCandidateLabel(company),
                })),
              ]}
              disabled={submitting || companyBlocked}
            />
          </Field>
          <Field label="岗位" required error={fieldErrors.positionIds}>
            <Select
              ariaLabel="岗位"
              value={draft.positionIds[0] ?? ''}
              onChange={(value) => updateField('positionIds', value ? [value] : [])}
              options={[
                { value: '', label: positionPlaceholder },
                ...positions.map((position) => ({
                  value: position.id,
                  label: position.name,
                })),
              ]}
              disabled={submitting || positionBlocked}
            />
          </Field>
        </FormGrid>

        {candidateLoading && (
          <Hint>正在读取可选公司和岗位（自动读取全部分页），读取完成前不能提交。</Hint>
        )}
        {candidateIssues.length > 0 && (
          <Alert kind="warn">
            <div>{candidateIssues.join(' ')}</div>
            <Button
              variant="sm"
              disabled={submitting}
              onClick={() => {
                void Promise.all([companyQuery.refetch(), positionQuery.refetch()]);
              }}
            >
              重试读取候选
            </Button>
          </Alert>
        )}
        {formError && <Alert kind="bad">{formError}</Alert>}

        <ModalActs>
          <Button disabled={submitting} onClick={handleCancel}>
            取消
          </Button>
          <Button type="submit" variant="pri" disabled={submitting || candidateBlocked}>
            {submitting ? '提交中…' : '确认提交'}
          </Button>
        </ModalActs>
      </form>
    </Modal>
  );
}

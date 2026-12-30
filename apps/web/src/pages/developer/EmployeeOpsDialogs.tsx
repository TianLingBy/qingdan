import type { DeveloperEmployeeLoginRecord } from '@qingdan/contracts';
import { formatShanghaiDateTime } from '../../lib/date';
import { Alert, Button, LoadingState, Modal, ModalActs, Status } from '../../ui';
import { DeveloperStepUp, isStepUpCodeValid } from './DeveloperStepUp';
import {
  loginRecordStatusLabel,
  loginRecordStatusTone,
  type EmployeeOpsProblemView,
  type EmployeePasswordIssueTarget,
} from './developer-employee-ops';

/**
 * #659 第五阶段 C：员工登录记录 / 临时密码签发确认 / 一次性交付弹窗。
 *
 * 安全边界：
 * - 交付明文只存在本组件 props 的本次内存对象中，不写入表单控件、URL、Query cache、
 *   全局状态或持久化；关闭/取消/卸载/切换目标由父页面立即清空；
 * - 所有错误只展示纯逻辑生成的固定安全文案；
 * - 确认弹窗无输入框/表单，打开与取消不会触发请求，必须显式点击确认按钮。
 */

export interface EmployeeLoginRecordsTarget {
  readonly identityId: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly employeeId: string;
  readonly employeeName: string;
  readonly phoneMasked: string;
}

export interface EmployeePasswordDelivery {
  readonly identityId: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly employeeId: string;
  readonly employeeName: string;
  readonly phoneMasked: string;
  /** 签发后的新版本。 */
  readonly version: number;
  readonly temporaryPassword: string;
  readonly expiresAt: string;
}

export function EmployeeLoginRecordsDialog({
  target,
  records,
  loading,
  error,
  onRetry,
  onClose,
}: {
  readonly target: EmployeeLoginRecordsTarget;
  readonly records: readonly DeveloperEmployeeLoginRecord[] | undefined;
  readonly loading: boolean;
  readonly error: EmployeeOpsProblemView | null;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  return (
    <Modal
      title="员工登录记录"
      subtitle={`客户：${target.tenantName} · 员工：${target.employeeName}（${target.phoneMasked}）`}
      onViewportCancel={onClose}
    >
      {loading ? (
        <LoadingState rows={3} />
      ) : error !== null ? (
        <>
          <Alert kind="bad">
            <div>{error.title}</div>
            <div className="muted">{error.desc}</div>
          </Alert>
          <div className="dev-emp__dialog-actions">
            <Button variant="sm" onClick={onRetry}>
              重试读取记录
            </Button>
          </div>
        </>
      ) : !records || records.length === 0 ? (
        <p className="dev-cust__note">暂无成功登录记录。</p>
      ) : (
        <ul className="dev-emp__records" aria-label="员工成功登录记录">
          {records.map((record, index) => (
            <li key={`${record.issuedAt}-${index}`} className="dev-emp__record">
              <span className="dev-emp__time">{formatShanghaiDateTime(record.issuedAt)}</span>
              <Status kind={loginRecordStatusTone(record.status)}>
                {loginRecordStatusLabel(record.status)}
              </Status>
            </li>
          ))}
        </ul>
      )}
      <p className="dev-cust__note">
        仅显示真实员工会话签发时间与会话状态；已撤销、已过期仍计入历史成功登录。不包含会话标识、IP 或设备信息。
      </p>
      <ModalActs>
        <Button onClick={onClose}>关闭</Button>
      </ModalActs>
    </Modal>
  );
}

export function EmployeePasswordIssueConfirmDialog({
  target,
  pending,
  stepUpCode,
  onStepUpCodeChange,
  stepUpError,
  onCancel,
  onConfirm,
}: {
  readonly target: EmployeePasswordIssueTarget;
  readonly pending: boolean;
  readonly stepUpCode: string;
  readonly onStepUpCodeChange: (raw: string) => void;
  readonly stepUpError: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <Modal
      title="签发临时密码"
      subtitle={`客户：${target.tenantName} · 员工：${target.employeeName}（${target.phoneMasked}）`}
      onViewportCancel={() => {
        if (!pending) onCancel();
      }}
    >
      <Alert kind="warn">
        <div>高影响操作：请核对客户、员工、掩码手机号与当前版本后再显式确认。</div>
      </Alert>
      <ul className="dev-emp__impact">
        <li>客户：{target.tenantName}</li>
        <li>员工：{target.employeeName}（{target.phoneMasked}）</li>
        <li>员工当前版本：v{target.version}</li>
      </ul>
      <p className="dev-cust__note">
        确认后将立即作废该员工的旧密码与旧业务会话；临时密码固定 24 小时有效，
        首次登录必须强制修改密码；明文仅成功后在本次交付弹窗展示一次，关闭即销毁，
        请通过安全渠道交付。系统不会自动重试或自动再签发。
      </p>
      <DeveloperStepUp
        target={{
          action: '签发员工临时密码',
          target: `客户：${target.tenantName} · 员工：${target.employeeName}（${target.phoneMasked}）`,
          detail: `员工当前版本：v${target.version}（强 If-Match）；原请求体仅提交 confirm:true，临时密码固定 24 小时有效。`,
        }}
        code={stepUpCode}
        onChange={onStepUpCodeChange}
        error={stepUpError}
        pending={pending}
      />
      <ModalActs>
        <Button onClick={onCancel} disabled={pending}>
          取消
        </Button>
        <Button
          variant="pri"
          onClick={onConfirm}
          disabled={pending || !isStepUpCodeValid(stepUpCode)}
        >
          {pending ? '签发中…' : '确认签发临时密码'}
        </Button>
      </ModalActs>
    </Modal>
  );
}

export function EmployeePasswordDeliveryDialog({
  delivery,
  onClose,
}: {
  readonly delivery: EmployeePasswordDelivery;
  readonly onClose: () => void;
}) {
  return (
    <Modal
      title="临时密码已签发"
      subtitle={`客户：${delivery.tenantName} · 员工：${delivery.employeeName}（${delivery.phoneMasked}）`}
      onViewportCancel={onClose}
    >
      <Alert kind="warn">
        <div>临时密码仅本次展示一次，关闭后无法再次查看。</div>
        <div className="muted">
          请勿截图、转发到不安全渠道或留在共享设备；请通过安全渠道交付给员工，首次登录必须修改密码。
        </div>
      </Alert>
      <dl className="dev-emp__delivery">
        <div>
          <dt>客户</dt>
          <dd>{delivery.tenantName}</dd>
        </div>
        <div>
          <dt>员工</dt>
          <dd>
            {delivery.employeeName}（{delivery.phoneMasked}）
          </dd>
        </div>
        <div>
          <dt>临时密码</dt>
          <dd>
            <code
              className="dev-emp__secret"
              data-testid="employee-temporary-password"
              aria-label="临时密码（仅本次展示）"
            >
              {delivery.temporaryPassword}
            </code>
          </dd>
        </div>
        <div>
          <dt>到期时间</dt>
          <dd>{formatShanghaiDateTime(delivery.expiresAt)}</dd>
        </div>
        <div>
          <dt>员工新版本</dt>
          <dd>v{delivery.version}</dd>
        </div>
      </dl>
      <p className="dev-cust__note">
        旧密码与旧业务会话已立即作废；员工在到期前使用该临时密码首次登录后必须修改密码。
        已收妥并关闭后，本临时密码不会再次展示。
      </p>
      <ModalActs>
        <Button variant="pri" onClick={onClose}>
          已收妥，关闭
        </Button>
      </ModalActs>
    </Modal>
  );
}

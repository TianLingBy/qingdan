import type { ReactNode } from 'react';

/**
 * ui/form（#510 PR-2）：稿子的表单零件。
 *
 * 真实稿子结构（design/v3.0/index.html 的 openXxx 模板 + app-v30.css）：
 *   <div class="modal">
 *     <h3>标题</h3><p>一行说明</p>
 *     <div class="fm">
 *       <label>标签<input …></label>          ← .fm > label >（文字 + 控件）
 *       <label class="w">跨两列</label>
 *     </div>
 *     <div class="acts">取消 / 提交</div>       ← .modal .acts 右对齐
 *   </div>
 * 输入框由 `.fm input` 命中，**没有单独的 .ipt 类**；下拉单独 `.sel`。
 */

export interface FieldProps {
  readonly label: string;
  readonly wide?: boolean;
  readonly required?: boolean;
  readonly error?: string;
  readonly children: ReactNode;
}

export function Field({ label, wide, required, error, children }: FieldProps) {
  return (
    <label className={wide ? 'w' : undefined}>
      <span>
        {label}
        {required && <b aria-hidden> *</b>}
      </span>
      {children}
      {error && <small>{error}</small>}
    </label>
  );
}

/** 表单栅格；稿子 .fm 默认两列，跨列用 Field 的 wide。 */
export function FormGrid({ children }: { readonly children: ReactNode }) {
  return <div className="fm">{children}</div>;
}

export interface InputProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly error?: boolean;
  readonly name?: string;
}

/** 输入框：类名由 `.fm input` 生效；错误态加 `.err`（稿子 .fm input.err 有抖动动画）。 */
export function Input({ value, onChange, placeholder, type = 'text', disabled, error, name }: InputProps) {
  return (
    <input
      className={error ? 'err' : undefined}
      type={type}
      name={name}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

export interface SelectProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly disabled?: boolean;
  /**
   * 无障碍名（`aria-label`）。工具条上常并排两个下拉（公司 / 岗位），
   * 光靠 `class="sel"` 无法区分，读屏与单测都需要一个名字。
   */
  readonly ariaLabel?: string;
}

export function Select({ value, onChange, options, disabled, ariaLabel }: SelectProps) {
  return (
    <select
      className="sel"
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  );
}

export function TextArea({ value, onChange, placeholder, rows = 3 }: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly rows?: number;
}) {
  return <textarea rows={rows} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />;
}

export interface ModalProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  readonly onClose?: () => void;
  readonly onViewportCancel?: () => void;
}

function openInViewport(node: HTMLDialogElement | null) {
  if (node && !node.open) node.showModal();
}

/** 模态：稿子结构 = .modal > h3 + p + 内容 + .acts。 */
export function Modal({ title, subtitle, children, actions, onClose, onViewportCancel }: ModalProps) {
  const content = (
    <>
      <h3>{title}</h3>
      {subtitle && <p>{subtitle}</p>}
      {children}
      {actions && <div className="acts">{actions}</div>}
      {onClose && (
        <button type="button" className="ib" aria-label="关闭" onClick={onClose}>
          ✕
        </button>
      )}
    </>
  );
  if (onViewportCancel) {
    return <dialog ref={openInViewport} className="modal on viewport-form-modal" aria-label={title}
      onCancel={(event) => { event.preventDefault(); onViewportCancel(); }}>{content}</dialog>;
  }
  return <div className="modal on" role="dialog" aria-modal="true" aria-label={title}>{content}</div>;
}

/** 模态底部按钮行（稿子 .modal .acts，右对齐）。 */
export function ModalActs({ children }: { readonly children: ReactNode }) {
  return <div className="acts">{children}</div>;
}

/**
 * 通用提示条：走 `.alert` + `.alert-{kind}`（app-v30-ext.css）。
 *
 * 不要挂 `.lg-alert` —— 那个类默认 `display: none`，只在登录表单
 * `[data-state="error"]` 下才显示（见 app-v30.css），组件放进弹窗 /
 * 列表页时会被整块隐藏（#565 公司改名 409 的「重试」就是这么消失的）。
 */
export function Alert({ children, kind = 'warn' }: { readonly children: ReactNode; readonly kind?: 'warn' | 'bad' | 'ok' }) {
  return <div className={`alert alert-${kind}`} role="alert">{children}</div>;
}

export function Hint({ children }: { readonly children: ReactNode }) {
  return <p className="hint">{children}</p>;
}

export function ReasonField({ value, onChange, placeholder = '请填写原因（必填）' }: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
}) {
  return (
    <Field label="原因" wide required>
      <TextArea value={value} onChange={onChange} placeholder={placeholder} />
    </Field>
  );
}

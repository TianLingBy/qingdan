import type { ReactNode } from 'react';

/**
 * ui/form（#510 PR-2）：稿子的表单零件（.fm/.field/.sel/.modal/.lg-alert）。
 * 只吃语义 props，颜色/尺寸全部走稿子类与 tokens，不写 Tailwind/十六进制。
 */

export interface FieldProps {
  readonly label: string;
  readonly required?: boolean;
  readonly error?: string;
  readonly children: ReactNode;
}

export function Field({ label, required, error, children }: FieldProps) {
  return (
    <label className="fm-field">
      <span className="fm-label">
        {label}
        {required && <b aria-hidden> *</b>}
      </span>
      {children}
      {error && <small className="fm-error">{error}</small>}
    </label>
  );
}

export function FormGrid({ children, cols = 2 }: { readonly children: ReactNode; readonly cols?: 2 | 3 }) {
  return <div className={cols === 3 ? 'fm c3' : 'fm'}>{children}</div>;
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

export function Input({ value, onChange, placeholder, type = 'text', disabled, error, name }: InputProps) {
  return (
    <input
      className={error ? 'ipt err' : 'ipt'}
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
}

export function Select({ value, onChange, options, disabled }: SelectProps) {
  return (
    <select className="sel" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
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
  return (
    <textarea className="ipt" rows={rows} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
  );
}

export interface ModalProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  readonly onClose?: () => void;
}

export function Modal({ title, subtitle, children, actions, onClose }: ModalProps) {
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
      <div className="card-h">
        <div>
          <h3>{title}</h3>
          {subtitle && <small>{subtitle}</small>}
        </div>
        {onClose && <button type="button" className="ib" aria-label="关闭" onClick={onClose}>✕</button>}
      </div>
      <div className="modal-b">{children}</div>
      {actions && <div className="modalActs">{actions}</div>}
    </div>
  );
}

export function ModalActs({ children }: { readonly children: ReactNode }) {
  return <div className="modalActs">{children}</div>;
}

export function Alert({ children, kind = 'warn' }: { readonly children: ReactNode; readonly kind?: 'warn' | 'bad' | 'ok' }) {
  return <div className={`lg-alert ${kind}`} role="alert">{children}</div>;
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
    <Field label="原因" required>
      <TextArea value={value} onChange={onChange} placeholder={placeholder} />
    </Field>
  );
}

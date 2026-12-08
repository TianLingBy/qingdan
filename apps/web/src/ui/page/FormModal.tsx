import type { ReactNode } from 'react';
import { Button } from '../primitive';
import { Field, FormGrid, Modal, ModalActs } from '../form';
import type { InputProps, SelectProps } from '../form';

/**
 * ui/page/FormModal（#511）：模态表单骨架。
 *
 * 结构（稿子 openStk / openPO 一类模板）：
 *   .modal > h3（标题）+ p（一行说明）+ .fm（字段栅格）+ .acts（取消 / 提交）
 * 校验提示由 fields[].error 传入；提交中 disabled。
 */

export interface FormFieldSpec {
  readonly key: string;
  readonly label: string;
  readonly wide?: boolean;
  readonly required?: boolean;
  readonly error?: string;
  readonly control: 'input' | 'select' | 'textarea';
  readonly input?: Omit<InputProps, 'error'>;
  readonly select?: SelectProps;
  readonly textarea?: { readonly value: string; readonly onChange: (value: string) => void; readonly placeholder?: string; readonly rows?: number };
}

export interface FormModalProps {
  readonly viewportModal?: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly fields: readonly FormFieldSpec[];
  /** 字段之外的自定义内容（提示块等）。 */
  readonly extra?: ReactNode;
  readonly submitLabel?: string;
  readonly cancelLabel?: string;
  readonly submitting?: boolean;
  readonly submitDisabled?: boolean;
  readonly onSubmit?: () => void;
  readonly onCancel?: () => void;
}

export function FormModal({
  viewportModal,
  title,
  subtitle,
  fields,
  extra,
  submitLabel = '提交',
  cancelLabel = '取消',
  submitting,
  submitDisabled,
  onSubmit,
  onCancel,
}: FormModalProps) {
  return (
    <Modal title={title} subtitle={subtitle} onViewportCancel={viewportModal ? () => { if (!submitting) onCancel?.(); } : undefined}>
      <FormGrid>
        {fields.map((field) => (
          <Field key={field.key} label={field.label} wide={field.wide} required={field.required} error={field.error}>
            {field.control === 'input' && field.input && (
              <input
                className={field.error ? 'err' : undefined}
                type={field.input.type ?? 'text'}
                name={field.input.name}
                value={field.input.value}
                placeholder={field.input.placeholder}
                disabled={field.input.disabled}
                onChange={(event) => field.input?.onChange(event.target.value)}
              />
            )}
            {field.control === 'select' && field.select && (
              <select
                className="sel"
                value={field.select.value}
                disabled={field.select.disabled}
                onChange={(event) => field.select?.onChange(event.target.value)}
              >
                {field.select.options.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            )}
            {field.control === 'textarea' && field.textarea && (
              <textarea
                rows={field.textarea.rows ?? 3}
                value={field.textarea.value}
                placeholder={field.textarea.placeholder}
                onChange={(event) => field.textarea?.onChange(event.target.value)}
              />
            )}
          </Field>
        ))}
      </FormGrid>

      {extra}

      <ModalActs>
        <Button onClick={onCancel}>{cancelLabel}</Button>
        <Button variant="pri" disabled={submitting || submitDisabled} onClick={onSubmit}>
          {submitting ? '提交中…' : submitLabel}
        </Button>
      </ModalActs>
    </Modal>
  );
}

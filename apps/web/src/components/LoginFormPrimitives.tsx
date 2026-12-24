import type { FormHTMLAttributes, ReactNode } from 'react';

/** 登录/改密表单壳：复用 `.lg-form` 样式，避免页面组件直接手写设计稿原语类名。 */
export function LoginFormShell({
  children,
  ...props
}: FormHTMLAttributes<HTMLFormElement> & { readonly 'data-state'?: string }) {
  return (
    <form className="lg-form" {...props}>
      {children}
    </form>
  );
}

/** 登录/改密表单字段壳：复用 `.lg-field` 样式。 */
export function LoginFieldShell({ children }: { readonly children: ReactNode }) {
  return <div className="lg-field">{children}</div>;
}

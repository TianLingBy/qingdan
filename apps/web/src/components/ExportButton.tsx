import { Icon } from './icons/Icon';

export function ExportButton({
  disabled,
  title,
  onClick,
}: {
  readonly disabled: boolean;
  readonly title: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="btn"
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      <Icon name="dl" className="ic" />
      导出
    </button>
  );
}

import { staleVersionConflictText } from '../lib/write-error';

export interface StaleConflictNoticeProps {
  readonly version: number;
  readonly onReloadLatest: () => void;
  readonly onKeepDraft: () => void;
  readonly busy?: boolean;
}

/** 编辑保存撞版本冲突时的显式选择：重新读取最新版本，或明确基于最新版本继续用草稿。 */
export function StaleConflictNotice({
  version,
  onReloadLatest,
  onKeepDraft,
  busy = false,
}: StaleConflictNoticeProps) {
  return (
    <div className="alert alert-warn" role="alert" data-stale-conflict="true">
      <p>{staleVersionConflictText(version)}</p>
      <div className="row-acts">
        <button type="button" className="btn" onClick={onReloadLatest} disabled={busy}>
          重新读取最新版本（替换草稿）
        </button>
        <button type="button" className="btn pri" onClick={onKeepDraft} disabled={busy}>
          保留我的草稿，基于最新版本 v{version} 继续
        </button>
      </div>
    </div>
  );
}

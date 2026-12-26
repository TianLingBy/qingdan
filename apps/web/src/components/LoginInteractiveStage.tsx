import { useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from 'react';
import {
  MeteorBackdrop,
  type MeteorBackdropTone,
  type MeteorBurstOrigin,
} from './MeteorBackdrop';

/**
 * 登录页全屏交互背景舞台（员工 /login 与开发者 /developer/login 共用）。
 *
 * - 底层挂升级版 `MeteorBackdrop`（指针视差 + 160px 光晕连线 + 亮暗色自适应）；
 * - 点击空白背景（非卡片/按钮/输入框）在落点扩散涟漪并洒出一拨克制流星；
 * - 聚焦任意输入框时自动进入 `quiet` 静默态，不抢输入注意力；
 * - `tone`（neutral / error / success）与表单状态联动，触发柔和语义色反馈。
 */
export interface LoginInteractiveStageProps {
  readonly className?: string;
  readonly tone?: MeteorBackdropTone;
  readonly children: ReactNode;
}

export function LoginInteractiveStage({
  className,
  tone = 'neutral',
  children,
}: LoginInteractiveStageProps) {
  const [quiet, setQuiet] = useState(false);
  const [burstOrigin, setBurstOrigin] = useState<MeteorBurstOrigin | null>(null);
  const seqRef = useRef(0);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    // 只在空白背景区域触发点击反馈，避免点按钮/输入时误撒流星。
    if (target.closest('button, input, select, textarea, a, label, [data-lg-card]')) return;
    seqRef.current += 1;
    setBurstOrigin({ x: event.clientX, y: event.clientY, seq: seqRef.current });
  };

  const handleFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.matches('input, textarea, select')) setQuiet(true);
  };

  const handleBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as HTMLElement | null;
    if (!next || !next.matches('input, textarea, select')) setQuiet(false);
  };

  const stageClass = className ? `lg-interactive-stage ${className}` : 'lg-interactive-stage';

  return (
    <div
      className={stageClass}
      onPointerDown={handlePointerDown}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      <MeteorBackdrop active interactive quiet={quiet} tone={tone} burstOrigin={burstOrigin} />
      {children}
    </div>
  );
}

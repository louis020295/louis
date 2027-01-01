import React from 'react';
import { Bell } from 'lucide-react';
import type { GreenLightAlertEvent } from '../utils/greenLightAlert.ts';
import { formatGreenLightGrade } from '../utils/greenLightAlert.ts';

interface GreenLightAlertToastProps {
  event: GreenLightAlertEvent | null;
  extraCount?: number;
  onView: (symbol: string) => void;
  onDismiss: () => void;
}

export const GreenLightAlertToast: React.FC<GreenLightAlertToastProps> = ({
  event,
  extraCount = 0,
  onView,
  onDismiss,
}) => {
  if (!event) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-[70] flex justify-center px-3">
      <div className="pointer-events-auto flex w-full max-w-[720px] flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-300/55 bg-emerald-950/90 px-4 py-2.5 text-xs text-emerald-50 shadow-[0_0_28px_rgba(16,185,129,0.45)] backdrop-blur-xl">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-emerald-300/50 bg-emerald-400/15 text-emerald-200 shadow-[0_0_14px_rgba(52,211,153,0.55)]">
            <Bell className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="font-bold tracking-wide text-emerald-100">
              🟢 發現綠燈訊號：{event.symbol} ({formatGreenLightGrade(event.grade)} 級)
            </div>
            <div className="truncate text-[11px] text-emerald-200/80">
              {extraCount > 0
                ? `另有 ${extraCount} 支新綠燈，先查看這一支`
                : '由非綠燈轉為綠燈，點擊即可切換到該幣種'}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onView(event.symbol)}
            className="rounded-full border border-emerald-200/50 bg-emerald-400/20 px-3 py-1 text-[11px] font-semibold text-emerald-50 hover:bg-emerald-400/30 cursor-pointer"
          >
            立即查看
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="text-[11px] text-emerald-200/80 hover:text-emerald-50 cursor-pointer"
          >
            關閉
          </button>
        </div>
      </div>
    </div>
  );
};

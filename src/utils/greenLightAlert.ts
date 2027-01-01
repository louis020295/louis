import type { PlaybookGrade, TrafficLightStatus } from '../types/market.ts';

export const GREEN_LIGHT_ALERT_STORAGE_KEY = 'green-light-alert-enabled';
export const GREEN_LIGHT_COOLDOWN_MS = 15 * 60 * 1000;

export interface GreenLightSnapshot {
  symbol: string;
  trafficLight: TrafficLightStatus | null;
  grade: PlaybookGrade | null;
}

export interface GreenLightAlertEvent {
  symbol: string;
  grade: PlaybookGrade;
  detectedAt: number;
}

let sharedGreenAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedGreenAudioContext || sharedGreenAudioContext.state === 'closed') {
    sharedGreenAudioContext = new AudioCtx();
  }
  return sharedGreenAudioContext;
}

export async function unlockGreenLightAudio(): Promise<void> {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    try {
      await ctx.resume();
    } catch {
      // Autoplay policies can keep audio locked until a later gesture.
    }
  }
}

function scheduleTone(
  ctx: AudioContext,
  frequency: number,
  startAt: number,
  durationSec: number
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(frequency, startAt);
  osc.frequency.exponentialRampToValueAtTime(frequency * 1.18, startAt + durationSec * 0.55);
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.exponentialRampToValueAtTime(0.11, startAt + 0.018);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + durationSec + 0.02);
}

export function playGreenLightChime(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    scheduleTone(ctx, 932, now, 0.13);
    scheduleTone(ctx, 1396, now + 0.16, 0.16);
  } catch {
    // Ignore synthesis failures so a blocked audio device never breaks the scan loop.
  }
}

export function formatGreenLightGrade(grade: PlaybookGrade | null | undefined): string {
  if (grade === 'A+' || grade === 'A' || grade === 'B') return grade;
  return 'A/A+';
}

export function buildGreenLightNoticeTitle(symbol: string, grade: PlaybookGrade | null | undefined): string {
  return `🟢 發現綠燈訊號：${symbol} (${formatGreenLightGrade(grade)} 級)｜點擊查看`;
}

export async function requestGreenLightNotifyPermission(): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  try {
    const perm = await Notification.requestPermission();
    return perm === 'granted';
  } catch {
    return false;
  }
}

export function showGreenLightDesktopNotification(
  event: GreenLightAlertEvent,
  onClick: (symbol: string) => void
): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    const notice = new Notification(buildGreenLightNoticeTitle(event.symbol, event.grade), {
      body: '點擊查看該幣種盤勢與執行判決',
      tag: `green-light-${event.symbol}`,
    });
    notice.onclick = () => {
      try {
        window.focus();
      } catch {
        // Some browsers block programmatic focus from notification handlers.
      }
      onClick(event.symbol);
      notice.close();
    };
  } catch {
    // Notification constructors can fail in embedded previews.
  }
}

export function collectGreenLightTransitions(args: {
  previousLights: Map<string, TrafficLightStatus | null>;
  snapshots: GreenLightSnapshot[];
  seeded: boolean;
  now: number;
  cooldownUntil: Map<string, number>;
}): {
  nextLights: Map<string, TrafficLightStatus | null>;
  alerts: GreenLightAlertEvent[];
} {
  const nextLights = new Map<string, TrafficLightStatus | null>();
  const alerts: GreenLightAlertEvent[] = [];

  for (const snap of args.snapshots) {
    const current = snap.trafficLight;
    nextLights.set(snap.symbol, current);
    if (!args.seeded) continue;
    const previous = args.previousLights.has(snap.symbol)
      ? args.previousLights.get(snap.symbol) ?? null
      : null;
    if (current !== 'GREEN' || previous === 'GREEN') continue;
    const cooldownUntil = args.cooldownUntil.get(snap.symbol) ?? 0;
    if (args.now < cooldownUntil) continue;
    alerts.push({
      symbol: snap.symbol,
      grade: snap.grade ?? 'NONE',
      detectedAt: args.now,
    });
  }

  return { nextLights, alerts };
}

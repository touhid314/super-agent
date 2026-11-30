import type { UsageWindow } from './types';

/** Provider timestamps may be Unix seconds, Unix milliseconds, or an ISO date. */
export function resetTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
  const ts = numeric !== undefined ? (numeric < 1e12 ? numeric * 1000 : numeric) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

/** The provider's reported reset expires the old window even before another usage query succeeds. */
export function settleWindow(w: UsageWindow, now = Date.now()): UsageWindow {
  return w.resetsAt !== undefined && Number.isFinite(w.resetsAt) && w.resetsAt <= now ? { ...w, percent: 0, resetsAt: undefined } : w;
}

/** Show the reset that restores access; otherwise show the next reported refresh. */
export function nextReset(windows: UsageWindow[], now = Date.now()): number | undefined {
  const active = windows.filter((w) => !w.other && Number.isFinite(w.resetsAt) && w.resetsAt! > now);
  const exhausted = active.filter((w) => w.percent >= 100);
  const times = (exhausted.length ? exhausted : active).map((w) => w.resetsAt!);
  return times.length ? (exhausted.length ? Math.max(...times) : Math.min(...times)) : undefined;
}

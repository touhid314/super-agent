export function resetsIn(ts?: number, now = Date.now()): string {
  if (!Number.isFinite(ts)) return '';
  if (ts! <= now) return 'reset time reached';
  const m = Math.ceil((ts! - now) / 60000);
  if (m < 60) return `resets in ${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `resets in ${h}h ${m % 60}m` : `resets in ${Math.floor(h / 24)}d ${h % 24}h`;
}

export function resetTitle(ts?: number): string | undefined {
  return Number.isFinite(ts) ? `Resets ${new Date(ts!).toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})` : undefined;
}

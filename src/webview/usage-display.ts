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

/** Hover text for the provider's free full resets: what they are and when the next one expires. */
export function creditsTitle(c: { available: number; nextExpiresAt?: number; title?: string }): string {
  const what = c.title ?? 'Full reset (Weekly + 5 hr)';
  const exp = Number.isFinite(c.nextExpiresAt) ? `; next expires ${new Date(c.nextExpiresAt!).toLocaleString()}` : '';
  return `${c.available} free reset${c.available === 1 ? '' : 's'} granted by the provider: ${what}${exp}. Redeem in the Codex app.`;
}

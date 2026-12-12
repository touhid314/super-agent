import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyWindows, claudeWindows, codexUsage, codexResetCredits, parseResetCredits, UsageService } from '../src/core/agents/usage';
import { nextReset, resetTimestamp, settleWindow } from '../src/core/usage-windows';
import { resetsIn, resetTitle } from '../src/webview/usage-display';
import type { ConfigStore } from '../src/core/store/config';

const homes: string[] = [];
const tempHome = () => { const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-')); homes.push(home); return home; };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }); });

function codexHome(lines: unknown[]): string {
  const home = tempHome();
  const dir = path.join(home, 'sessions', '2026', '11', '01');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return home;
}

const acc = (home: string) => ({ id: 'c', kind: 'codex' as const, label: 'c', home, role: 'worker' as const, createdAt: 0 });

describe('codex usage', () => {
  it('reads each login independently of copied sessions and never displays expired quota as full', async () => {
    vi.useFakeTimers();
    const home = codexHome([{ payload: { rate_limits: { primary: { used_percent: 0, window_minutes: 300 } } } }]);
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'test', account_id: 'unique' } }));
    const account = acc(home);
    const service = new UsageService({ account: () => account } as unknown as ConfigStore, { all: () => [] }, () => {});
    const reset = Date.now() + 60000;
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 100, reset_at: reset / 1000 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 91, reset_after_seconds: 86400 }
    } }) }).mockResolvedValue({ ok: false, status: 503 });
    vi.stubGlobal('fetch', fetchMock);
    await service.refresh('c');
    expect(fetchMock.mock.calls[0][0]).toBe('https://chatgpt.com/backend-api/wham/usage');
    expect(fetchMock.mock.calls[0][1].headers['ChatGPT-Account-Id']).toBe('unique');
    expect(service.load('c')).toBe(100);
    expect(service.resetAt('c')).toBe(reset);
    await service.refresh('c');
    expect(service.all().c.windows[0].resetsAt).toBe(reset);
    vi.advanceTimersByTime(61000);
    expect(service.all().c.windows.map(w => w.label)).toEqual(['week']);
    expect(service.load('c')).toBe(91);
  });

  it('shows a workspace block even when the normal quota is unused', async () => {
    const home = tempHome();
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'test' } }));
    const service = new UsageService({ account: () => acc(home) } as unknown as ConfigStore, { all: () => [] }, () => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      rate_limit_reached_type: 'workspace_member_credits_depleted',
      rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 3600 } }
    }) }));
    await service.refresh('c');
    expect(service.load('c')).toBe(100);
    expect(service.all().c.windows[0].label).toBe('access');
    expect(service.resetAt('c')).toBeUndefined();
  });

  it('reads the latest rate limits from the session log', () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const home = codexHome([
      { type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1, window_minutes: 300, resets_at: future } } } },
      { type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 4, window_minutes: 300, resets_at: future }, secondary: { used_percent: 41, window_minutes: 10080, resets_at: future }, plan_type: 'plus' } } },
    ]);
    const u = codexUsage(acc(home));
    expect(u.plan).toBe('plus');
    expect(u.windows).toEqual([
      { label: '5h', percent: 4, resetsAt: future * 1000 },
      { label: 'week', percent: 41, resetsAt: future * 1000 },
    ]);
  });

  it('treats a window whose reset time passed as fresh', () => {
    const past = Math.floor(Date.now() / 1000) - 60;
    const home = codexHome([{ payload: { rate_limits: { primary: { used_percent: 97, window_minutes: 300, resets_at: past } } } }]);
    expect(codexUsage(acc(home)).windows[0].percent).toBe(0);
  });

  it('copes with accounts that never ran', () => {
    const home = tempHome();
    expect(codexUsage(acc(home)).windows).toEqual([]);
  });

  it('keeps the last report when a newer event is null or has no windows', () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const home = codexHome([
      { payload: { rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: future } } } },
      { payload: { rate_limits: {} } }, { payload: { rate_limits: null } },
    ]);
    expect(codexUsage(acc(home)).windows[0]).toEqual({ label: '5h', percent: 100, resetsAt: future * 1000 });
  });

  it('finds reset data in the previous session when a new session has not reported usage yet', () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const home = codexHome([{ payload: { rate_limits: { primary: { used_percent: 45, resets_at: future } } } }]);
    const file = path.join(home, 'sessions', '2026', '11', '01', 'new.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta' }) + '\n');
    fs.utimesSync(file, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
    expect(codexUsage(acc(home)).windows[0].resetsAt).toBe(future * 1000);
  });
});

describe('reset times across providers', () => {
  const future = Date.parse('2099-11-03T00:18:14Z');
  it('accepts seconds, milliseconds and ISO dates, and rejects invalid resets', () => {
    for (const value of [future, future / 1000, String(future / 1000), '2099-11-03T00:18:14Z']) expect(resetTimestamp(value)).toBe(future);
    for (const value of [null, undefined, '', 0, -1, Infinity, 'unknown']) expect(resetTimestamp(value)).toBeUndefined();
  });
  it('reads Claude session/weekly resets in both response formats, including Sonnet', () => {
    expect(claudeWindows({ limits: [{ kind: 'session', percent: 100, resets_at: future / 1000 }] })[0]).toEqual({ label: '5h', percent: 100, resetsAt: future });
    const windows = claudeWindows({ five_hour: { utilization: 25, resets_at: new Date(future).toISOString() }, seven_day_sonnet: { utilization: 90, resets_at: future } });
    expect(windows.map((w) => [w.label, w.resetsAt])).toEqual([['5h', future], ['week (Sonnet)', future]]);
  });
  it('keeps Antigravity resets when the CLI returns Unix seconds', () => {
    expect(agyWindows([{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0, reset_time: future / 1000 }] }])[0].resetsAt).toBe(future);
  });
  it('shows the reset that restores access when multiple windows are exhausted', () => {
    const now = Date.now();
    const windows = [{ label: '5h', percent: 100, resetsAt: now + 60000 }, { label: 'week', percent: 100, resetsAt: now + 120000 }, { label: 'other', percent: 100, resetsAt: now + 300000, other: true }];
    expect(nextReset(windows, now)).toBe(now + 120000);
    expect(nextReset(windows.map((w) => ({ ...w, percent: 20 })), now)).toBe(now + 60000);
    expect(settleWindow(windows[0], now + 60000)).toEqual({ label: '5h', percent: 0, resetsAt: undefined });
    expect(nextReset(windows, now + 300000)).toBeUndefined();
  });
  it('formats live countdowns and exact local reset times without NaN or a false zero-minute countdown', () => {
    const now = Date.now();
    expect(resetsIn(now + 1000, now)).toBe('resets in 1m');
    expect(resetsIn(now + 3660000, now)).toBe('resets in 1h 1m');
    expect(resetsIn(now, now)).toBe('reset time reached');
    expect(resetsIn(NaN, now)).toBe('');
    expect(resetTitle(future)).toContain('2099');
    expect(resetTitle(NaN)).toBeUndefined();
  });
  it('retains a known reset after a failed Claude check and clears expired usage in snapshots', async () => {
    vi.useFakeTimers();
    const home = tempHome();
    const future = Date.now() + 60000;
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-only' } }));
    const account = { ...acc(home), kind: 'claude' as const };
    const config = { accounts: [account], account: () => account } as unknown as ConfigStore;
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ five_hour: { utilization: 100, resets_at: future } }) }).mockResolvedValueOnce({ ok: false, status: 429 });
    vi.stubGlobal('fetch', fetchMock);
    const service = new UsageService(config, { all: () => [] }, () => {});
    await service.refresh(account.id, true);
    await service.refresh(account.id, true);
    expect(service.all()[account.id].windows[0].resetsAt).toBe(future);
    expect(service.all()[account.id].note).toContain('429');
    vi.advanceTimersByTime(60000);
    expect(service.all()[account.id].windows[0].percent).toBe(0);
    expect(service.load(account.id)).toBe(0);
    expect(service.resetAt(account.id)).toBeUndefined();
  });
});

describe('Antigravity /usage', () => {
  const groups = [
    { name: 'Gemini Models', description: 'Models within this group: Gemini Flash, Gemini Pro', buckets: [
      { window: 'weekly', remaining_fraction: 0.83, reset_time: '2099-11-03T00:18:14Z' },
      { window: '5h', remaining_fraction: 0.99, reset_time: '2099-11-02T10:09:52Z' },
    ] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS', buckets: [{ window: '5h', remaining_fraction: 0.4, reset_time: '2099-11-02T11:11:56Z' }] },
    { name: 'Gemini 4 Argon', description: 'For paid Pro plans, Argon quota is separate.', buckets: [{ window: 'weekly', remaining_fraction: 0.77 }] },
  ];
  it('turns each group limit into a window, with reset times', () => {
    const w = agyWindows(groups);
    expect(w.map((x) => [x.label, x.percent, !!x.other])).toEqual([
      ['week · Gemini', 17, false],
      ['5h · Gemini', 1, false],
      ['5h · Claude and GPT', 60, false],
      ['week · Gemini 4 Argon', 23, false],
    ]);
    expect(w[0].resetsAt).toBe(Date.parse('2099-11-03T00:18:14Z'));
  });
  it("marks groups for models the account isn't using, so they don't count as its load", () => {
    expect(agyWindows(groups, 'gemini-3.8-flash').map((x) => !!x.other)).toEqual([false, false, true, true]);
    expect(agyWindows(groups, 'claude-sonnet-4-6').map((x) => !!x.other)).toEqual([true, true, false, true]);
    expect(agyWindows(groups, 'gemini-4-argon').map((x) => !!x.other)).toEqual([true, true, true, false]);
  });
});

describe('codex free reset credits', () => {
  it('counts available, unexpired credits and the soonest expiry', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    const c = parseResetCredits({
      credits: [
        { status: 'available', is_supported_by_plan: true, expires_at: '2026-12-12T21:56:27Z', title: 'Full reset (Weekly + 5 hr)' },
        { status: 'available', is_supported_by_plan: true, expires_at: '2026-12-01T22:38:42Z', title: 'Full reset (Weekly + 5 hr)' },
        { status: 'redeemed', expires_at: '2026-12-20T00:00:00Z' },
        { status: 'available', expires_at: '2026-11-29T00:00:00Z' },
        { status: 'available', is_supported_by_plan: false, expires_at: '2026-12-20T00:00:00Z' },
      ],
    }, now);
    expect(c.available).toBe(2);
    expect(c.nextExpiresAt).toBe(Date.parse('2026-12-01T22:38:42Z'));
    expect(c.title).toBe('Full reset (Weekly + 5 hr)');
  });
  it('treats a missing list as none', () => {
    expect(parseResetCredits({}).available).toBe(0);
  });
});


describe('Codex reset credit requests', () => {
  it('uses only the selected account login and a read-only request', async () => {
    const home = tempHome();
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'selected-account-token', account_id: 'selected-account-id' } }));
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ credits: [{ status: 'available', expires_at: '2099-01-01T00:00:00Z' }] }) });
    vi.stubGlobal('fetch', fetchMock);
    expect((await codexResetCredits(acc(home)))?.available).toBe(1);
    expect(fetchMock).toHaveBeenCalledWith('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer selected-account-token', 'ChatGPT-Account-Id': 'selected-account-id' }) }));
    expect(fetchMock.mock.calls[0][1].method).toBeUndefined();
  });
  it('does not query reset credits for API-key or unsigned-in accounts', async () => {
    const home = tempHome();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await codexResetCredits(acc(home))).toBeUndefined();
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'old-subscription-login' } }));
    expect(await codexResetCredits({ ...acc(home), auth: 'apiKey' })).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account, AccountUsage, JobState, UsageWindow } from '../types';
import type { ConfigStore } from '../store/config';
import { log } from '../log';
import { accountEnv, commandLine, resolveCli } from './cli';
import { resetTimestamp, settleWindow as settle } from '../usage-windows';

const HOME = os.homedir();
const CLAUDE_MIN_INTERVAL_MS = 2 * 60000;
const CLAUDE_BACKOFF_MS = 10 * 60000;
const CODEX_CREDITS_INTERVAL_MS = 10 * 60000;

/**
 * Usage limits per account.
 * - Codex: live account quota, independent of resumed session logs; free full resets from its account's read-only endpoint.
 * - Claude: the same OAuth usage endpoint Claude Code's /usage screen reads, with the account's own login.
 * - Antigravity: the CLI's own `/usage` command (local, no model call): per model group, 5-hour and weekly limits.
 */
export class UsageService {
  private usage = new Map<string, AccountUsage>();
  private revision = new Map<string, number>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** Claude usage requests: when each account was last asked, and until when to back off after a 429. */
  private fetchedAt = new Map<string, number>();
  private backoffUntil = new Map<string, number>();
  /** Codex free reset credits per account, and when they were last fetched. */
  private credits = new Map<string, NonNullable<AccountUsage['resetCredits']>>();
  private creditsAt = new Map<string, number>();

  constructor(
    private config: ConfigStore,
    private store: { all(): JobState[] },
    private onChange: () => void,
  ) {}

  all(): Record<string, AccountUsage> {
    return Object.fromEntries([...this.usage].map(([id, u]) => [id, { ...u, windows: u.windows.filter(w => this.config.account(id)?.kind !== 'codex' || !w.resetsAt || w.resetsAt > Date.now()).map((w) => settle(w)) }]));
  }

  /** Highest usage across an account's windows (0-100); unknown = 0. */
  load(id: string): number {
    const u = this.usage.get(id);
    return u ? Math.max(0, ...u.windows.filter((w) => !w.other).map((w) => settle(w).percent)) : 0;
  }

  /** When the account's exhausted (100%) limit window resets, if the provider told us. */
  resetAt(id: string): number | undefined {
    // (A window whose reset time has passed counts as reset, even before the next check.)
    const resets = (this.usage.get(id)?.windows ?? []).map((w) => settle(w)).filter((w) => !w.other && w.percent >= 100 && w.resetsAt).map((w) => w.resetsAt!);
    return resets.length ? Math.max(...resets) : undefined;
  }

  /** `force`: the user asked (refresh button), so skip the request throttle and the 429 back-off. */
  async refreshAll(force = false): Promise<void> {
    await Promise.all(this.config.accounts.map((a) => this.refresh(a.id, force)));
  }

  /** Debounced refresh after an agent run finishes on this account. */
  soon(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => void this.refresh(id), 3000));
  }

  async refresh(id: string, force = false): Promise<void> {
    const acc = this.config.account(id);
    if (!acc) return;
    if (acc.kind === 'claude' && !force) {
      // Claude's numbers come from Anthropic's usage endpoint, which answers 429 when asked too often
      // (a refresh after every run adds up fast with helpers): ask at most every few minutes, and back off on 429.
      const now = Date.now();
      if (now < (this.backoffUntil.get(id) ?? 0) || now - (this.fetchedAt.get(id) ?? 0) < CLAUDE_MIN_INTERVAL_MS) return;
      this.fetchedAt.set(id, now);
    }
    // The refresh button: an expired Claude login only renews when Claude Code makes a request, so make the
    // smallest one (one Haiku "OK", no tools, nothing saved) and let Claude Code renew and save its own token.
    if (acc.kind === 'claude' && force && claudeTokenExpired(acc)) await renewClaudeLogin(acc);
    const revision = (this.revision.get(id) ?? 0) + 1;
    this.revision.set(id, revision);
    let u: Omit<AccountUsage, 'runsToday'>;
    try {
      u = acc.kind === 'codex' ? await liveCodexUsage(acc) : acc.kind === 'claude' ? await claudeUsage(acc) : await agyUsage(acc);
    } catch (err) {
      u = { windows: [], note: `Usage unavailable: ${(err as Error).message}` };
    }
    if (acc.kind === 'codex') {
      if (acc.auth === 'apiKey' && !u.windows.length && !this.usage.get(id)?.windows.length) {
        // Resumed logs can be copied from another login. Never present them as a live reading.
        const local = codexUsage(acc);
        u = { ...local, windows: local.windows.filter(w => w.resetsAt && w.resetsAt > Date.now()),
          note: 'Usage unavailable. Session estimates may belong to a different login.' };
      }
      const now = Date.now();
      if (force || now - (this.creditsAt.get(id) ?? 0) >= CODEX_CREDITS_INTERVAL_MS) {
        this.creditsAt.set(id, now);
        const credits = await codexResetCredits(acc).catch((err) => {
          log('usage', `${acc.label}: reset credits unavailable: ${(err as Error).message}`);
          return undefined;
        });
        if (credits) this.credits.set(id, credits);
      }
      const credits = this.credits.get(id);
      if (credits) u = { ...u, resetCredits: credits };
    }
    if (this.revision.get(id) !== revision) return;
    if (u.note) log('usage', `${acc.label}: ${u.note}`);
    if (u.note?.includes('HTTP 429')) this.backoffUntil.set(id, Date.now() + CLAUDE_BACKOFF_MS);
    const prev = this.usage.get(id);
    if (!u.windows.length && /^(Usage unavailable|Login token expired|Antigravity did not report|No usage reported)/.test(u.note ?? '') && prev?.windows.length) {
      // One failed check shouldn't blank the panel: keep the last numbers we had.
      this.usage.set(id, { ...prev, note: u.note, windows: acc.kind === 'codex' ? prev.windows : prev.windows.map((w) => settle(w)), resetCredits: u.resetCredits ?? prev.resetCredits, runsToday: this.runsToday(id) });
      this.onChange();
      return;
    }
    this.usage.set(id, { ...u, runsToday: this.runsToday(id) });
    this.onChange();
  }

  private runsToday(id: string): number {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    let n = 0;
    for (const j of this.store.all()) {
      for (const r of j.masterRuns) if (r.accountId === id && r.startedAt >= start.getTime()) n++;
      for (const t of j.tasks) for (const r of t.runs) if (r.accountId === id && r.startedAt >= start.getTime()) n++;
    }
    return n;
  }
}

const windowLabel = (minutes?: number) =>
  !minutes ? 'limit' : minutes <= 360 ? `${Math.round(minutes / 60)}h` : minutes >= 10000 ? 'week' : `${Math.round(minutes / 1440)}d`;

function* newestFiles(dir: string, depth = 4): Generator<string> {
  // Session logs live in sessions/YYYY/MM/DD/*.jsonl; walk newest-named folders first.
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
  if (depth === 0 || entries.some((e) => e.isFile() && e.name.endsWith('.jsonl'))) {
    const files = entries.filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => path.join(dir, e.name));
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    yield* files;
  }
  if (depth === 0) return;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    yield* newestFiles(path.join(dir, e.name), depth - 1);
  }
}

export function codexUsage(acc: Account): Omit<AccountUsage, 'runsToday'> {
  const home = acc.home ?? path.join(HOME, '.codex');
  let checked = 0;
  let measuredAt: number | undefined;
  // A new session (or a null/partial event) need not contain quota yet. Keep looking for the last report.
  for (const file of newestFiles(path.join(home, 'sessions'))) {
    if (++checked > 20) break;
    const stat = fs.statSync(file);
    measuredAt ??= stat.mtimeMs;
    const fd = fs.openSync(file, 'r');
    const len = Math.min(stat.size, 512 * 1024);
    const buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, stat.size - len);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const rl = findKey(JSON.parse(line), 'rate_limits') as any;
        if (!rl) continue;
        const windows: UsageWindow[] = [];
        for (const k of ['primary', 'secondary'] as const) {
          const w = rl[k];
          if (w && typeof w.used_percent === 'number') {
            windows.push(settle({ label: windowLabel(w.window_minutes), percent: w.used_percent, resetsAt: resetTimestamp(w.resets_at) }));
          }
        }
        if (windows.length) return { windows, plan: rl.plan_type ?? undefined, measuredAt: stat.mtimeMs };
      } catch {
        /* partial line at the read boundary */
      }
    }
  }
  return { windows: [], note: checked ? 'No usage reported yet' : 'No Codex runs yet on this account', measuredAt };
}

/**
 * Free full resets OpenAI grants a Codex account ("Full reset (Weekly + 5 hr)"), from the same endpoint the Codex
 * app reads, with the account's own ChatGPT login. Undefined when the account has no ChatGPT login (API key).
 */
export async function codexResetCredits(acc: Account): Promise<AccountUsage['resetCredits']> {
  const data = await codexRead(acc, 'rate-limit-reset-credits');
  return data ? parseResetCredits(data) : undefined;
}

async function codexRead(acc: Account, endpoint: 'usage' | 'rate-limit-reset-credits') {
  if (acc.auth === 'apiKey') return undefined;
  const home = acc.home ?? path.join(HOME, '.codex');
  let tokens: { access_token?: string; account_id?: string } | undefined;
  try {
    tokens = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'))?.tokens;
  } catch {
    return undefined;
  }
  if (!tokens?.access_token) return undefined;
  const res = await fetch('https://chatgpt.com/backend-api/wham/' + endpoint, {
    redirect: 'error',
    headers: { Authorization: `Bearer ${tokens.access_token}`, ...(tokens.account_id ? { 'ChatGPT-Account-Id': tokens.account_id } : {}), originator: 'codex_cli_rs' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function liveCodexUsage(acc: Account): Promise<Omit<AccountUsage, 'runsToday'>> {
  const data = await codexRead(acc, 'usage') as any;
  const limits = data?.rate_limit;
  const windows: UsageWindow[] = [];
  const measuredAt = Date.now();
  for (const w of [limits?.primary_window, limits?.secondary_window]) {
    if (!Number.isFinite(w?.used_percent)) continue;
    const resetsAt = resetTimestamp(w.reset_at) ??
      (Number.isFinite(w.reset_after_seconds) ? measuredAt + w.reset_after_seconds * 1000 : undefined);
    if (resetsAt && resetsAt <= measuredAt) continue;
    windows.push({ label: windowLabel(w.limit_window_seconds / 60),
      percent: Math.min(100, Math.max(0, w.used_percent)), resetsAt });
  }
  const model = acc.model && data?.model_usage?.[acc.model];
  // A model or workspace credit block can exist even with unused regular quota.
  if (model?.available === false || ((limits?.allowed === false || limits?.limit_reached || data?.rate_limit_reached_type)
      && !windows.some(w => w.percent >= 100))) {
    windows.unshift({ label: 'access', percent: 100, resetsAt: resetTimestamp(model?.available_at) });
  }
  if (!windows.length) throw new Error('No current Codex limits reported');
  return { windows, measuredAt, plan: data.plan_type };

}

export function parseResetCredits(data: any, now = Date.now()): NonNullable<AccountUsage['resetCredits']> {
  const live = (Array.isArray(data?.credits) ? data.credits : []).filter((c: any) => {
    const exp = Date.parse(c?.expires_at);
    return c?.status === 'available' && c?.is_supported_by_plan !== false && !(exp <= now);
  });
  const expiries = live.map((c: any) => Date.parse(c.expires_at)).filter((t: number) => Number.isFinite(t));
  return { available: live.length, nextExpiresAt: expiries.length ? Math.min(...expiries) : undefined, title: live[0]?.title || undefined };
}

function findKey(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in (obj as Record<string, unknown>)) return (obj as Record<string, unknown>)[key];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const f = findKey(v, key);
    if (f !== undefined) return f;
  }
  return undefined;
}

let agyPath: string | null | undefined;

/** Antigravity's quota from its `/usage` command (answered locally by the CLI: no model call, no tokens). */
export async function agyUsage(acc: Account): Promise<Omit<AccountUsage, 'runsToday'>> {
  if (acc.auth === 'apiKey') return { windows: [], note: 'Pay-as-you-go (Gemini API key)' };
  agyPath ??= resolveCli('antigravity').path;
  if (!agyPath) return { windows: [], note: 'Antigravity is not installed' };
  const out = await new Promise<string>((resolve, reject) =>
    execFile(agyPath!, ['-p', '/usage', '--output-format', 'stream-json'], { cwd: os.tmpdir(), env: accountEnv(acc), timeout: 60000, windowsHide: true }, (err, stdout) =>
      err && !stdout ? reject(err) : resolve(String(stdout)),
    ),
  );
  const data = out
    .split(/\r?\n/)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return undefined;
      }
    })
    .find((e) => e?.event === 'command_result' && e.command?.name === 'usage')?.command?.data;
  if (!data?.groups) return { windows: [], note: 'Antigravity did not report its quota' };
  return { windows: agyWindows(data.groups, acc.model), measuredAt: Date.now() };
}

/**
 * Antigravity's limits as usage windows ("5h · Gemini", "week · Claude and GPT"). Groups for models this account isn't
 * using are marked `other`: a group applies when one of the models it lists (or its own name) is in the model id.
 */
export function agyWindows(groups: any[], model?: string): UsageWindow[] {
  const words = (s: string) => s.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
  const mine = new Set(words(model ?? ''));
  const uses = (g: any) => {
    if (!mine.size) return true; // CLI default model: count every limit
    const listed = /:\s*(.+)$/.exec(String(g.description ?? ''))?.[1].split(',') ?? [];
    return [...listed, String(g.name ?? '')].some((m) => {
      const w = words(m);
      return w.length > 0 && w.every((x) => mine.has(x));
    });
  };
  return groups.flatMap((g) => {
    const group = String(g.name ?? '').replace(/\s+models$/i, '');
    const other = !uses(g);
    return (g.buckets ?? [])
      .filter((b: any) => typeof b.remaining_fraction === 'number')
      .map((b: any) =>
        settle({
          label: `${b.window === 'weekly' ? 'week' : b.window ?? 'limit'} · ${group}`,
          percent: Math.round((1 - b.remaining_fraction) * 1000) / 10,
          resetsAt: resetTimestamp(b.reset_time),
          ...(other ? { other } : {}),
        }),
      );
  });
}

function claudeCredentials(acc: Account): any {
  try {
    return JSON.parse(fs.readFileSync(path.join(acc.home ?? path.join(HOME, '.claude'), '.credentials.json'), 'utf8'))?.claudeAiOauth;
  } catch {
    return undefined;
  }
}

function claudeTokenExpired(acc: Account): boolean {
  const oauth = claudeCredentials(acc);
  return !!oauth?.accessToken && !!oauth.expiresAt && oauth.expiresAt < Date.now();
}

function renewClaudeLogin(acc: Account): Promise<void> {
  const cli = resolveCli('claude').path;
  if (!cli) return Promise.resolve();
  log('usage', `${acc.label}: login token expired, asking Claude Code to renew it`);
  const args = ['-p', 'Reply with OK.', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config', '--tools', ''];
  return new Promise((resolve) => {
    // claude.exe takes the empty `--tools` argument directly; an npm .cmd shim needs a shell (and quoting).
    const direct = process.platform !== 'win32' || /\.exe$/i.test(cli);
    const file = direct ? cli : `${commandLine(cli, args.slice(0, -1))} ""`;
    execFile(file, direct ? args : [], { shell: !direct, cwd: os.tmpdir(), env: accountEnv(acc), timeout: 60000, windowsHide: true }, (err) => {
      const why = err ? ` (${err.message.split('\n')[0]})` : '';
      log('usage', `${acc.label}: ${claudeTokenExpired(acc) ? `login still expired${why}` : 'login renewed'}`);
      resolve();
    });
  });
}

export async function claudeUsage(acc: Account): Promise<Omit<AccountUsage, 'runsToday'>> {
  const oauth = claudeCredentials(acc);
  if (!oauth?.accessToken) return { windows: [], note: 'Not signed in' };
  const plan = oauth.subscriptionType as string | undefined;
  if (oauth.expiresAt && oauth.expiresAt < Date.now()) {
    return { windows: [], plan, note: 'Login token expired — press ↻ to renew it' };
  }
  const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return { windows: [], plan, note: `Usage unavailable (HTTP ${res.status})` };
  const data = (await res.json()) as any;
  return { windows: claudeWindows(data), plan, measuredAt: Date.now() };
}

export function claudeWindows(data: any): UsageWindow[] {
  const windows: UsageWindow[] = [];
  if (Array.isArray(data.limits) && data.limits.length) {
    for (const l of data.limits) {
      if (typeof l.percent !== 'number') continue;
      const label = l.kind === 'session' ? '5h' : l.kind === 'weekly' ? 'week' : String(l.kind ?? 'limit').replace(/_/g, ' ');
      windows.push(settle({ label, percent: l.percent, resetsAt: resetTimestamp(l.resets_at) }));
    }
  } else {
    const pairs: [string, string][] = [['five_hour', '5h'], ['seven_day', 'week'], ['seven_day_opus', 'week (Opus)'], ['seven_day_sonnet', 'week (Sonnet)']];
    for (const [k, label] of pairs) {
      const w = data[k];
      if (w && typeof w.utilization === 'number') windows.push(settle({ label, percent: w.utilization, resetsAt: resetTimestamp(w.resets_at) }));
    }
  }
  return windows;
}

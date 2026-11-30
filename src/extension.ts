import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createTranscriber } from './core/voice/audio';
import path from 'node:path';
import * as vscode from 'vscode';
import { AccountService } from './core/agents/accounts';
import { CLI_META, ensureAgyBrowser, quote, setAccountApiKey } from './core/agents/cli';
import { AccountPool } from './core/agents/pool';
import { HotAgents, askSummary } from './core/agents/hot';
import { killOrphans } from './core/agents/orphans';
import { CommandCatalog, parseCommand } from './core/agents/commands';
import { installClis } from './core/agents/installer';
import { cancelRun, cancelAll, runAgent } from './core/agents/runner';
import { UsageService } from './core/agents/usage';
import { ConfigStore } from './core/store/config';
import { paths, projectDir } from './core/store/paths';
import { AGENT_KINDS, type Account, type AgentKind } from './core/types';
import { ChangeTracker, UNDO_TURNS } from './engine/changes';
import { CliUpdater } from './core/agents/updater';
import { Engine } from './engine/engine';
import { FileStore, TelegramRelay, uniqueIn } from './telegram';
import { configureLog, log as trace } from './core/log';
import { browserCommand, fileTarget, folderCommand } from './links';
import { markdownImages } from './markdown-images';
import { createVoice } from './voice';
import { listModels, modelInfo, type ModelOption } from './engine/models';
import type { Thread } from './engine/types';
import { buildExport, exportFileName, render, type ExportFormat } from './engine/export';

let engine: Engine | undefined;
/** Agent (CLI) names, as shown in hovers and the Telegram bot. */
const AGENT_NAME: Record<AgentKind, string> = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' };
/** "A, B and C". */
const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
/** Reasoning effort levels (`default`: the CLI's own). */
const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

export function activate(context: vscode.ExtensionContext): void {
  // Electron hosts leak this into child processes, which would turn Node-based CLIs into plain node.
  delete process.env.ELECTRON_RUN_AS_NODE;

  const config = new ConfigStore();
  const pool = new AccountPool();
  const accounts = new AccountService(config, pool, (title, hint, command, env) => {
    // Sign-in / install happen in a VS Code terminal with only this account's variables set.
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined && process.env[k] !== v) extra[k] = v;
    const win = process.platform === 'win32';
    const term = vscode.window.createTerminal({ name: title, env: extra, shellPath: win ? 'cmd.exe' : '/bin/bash' });
    term.show();
    term.sendText(win ? `echo ${hint.replace(/[&|<>^]/g, '')} & ${command}` : `printf '%s\\n' ${quote(hint)}; ${command}`);
  });
  accounts.refreshClis();
  accounts.bootstrap();
  if (config.droppedShared.length) {
    // Older versions used the CLIs' default logins, which change whenever anything else on the PC signs in there.
    const names = config.droppedShared.map((a) => a.label).join(', ');
    void vscode.window
      .showWarningMessage(
        `Super Agent removed ${names}: it used the CLI's shared login, so signing in anywhere else on this PC switched its account. Add it again and sign in; it then keeps a login of its own. Your CLI login itself is unchanged.`,
        'Add account',
      )
      .then((pick) => pick && vscode.commands.executeCommand('superAgent.addAccount'));
  }

  let view: vscode.WebviewView | undefined;
  // Created once the engine exists; state pushes before that just report it as off.
  let telegram: TelegramRelay | undefined;
  // Each account's selectable models (Codex: its models cache; Claude: live list; Antigravity: `agy models`).
  // Declared early: usage refreshes can push state before the rest of activation has run.
  const modelOptions: Record<string, ModelOption[]> = {};
  const log = vscode.window.createOutputChannel('Super Agent');
  context.subscriptions.push(log);
  // Everything Super Agent decides goes to ~/.super-agent/logs/ (and this output channel), to trace issues.
  trace('ext', 'activated', { log: configureLog(paths.data, (line) => log.appendLine(line)) });
  const post = (msg: unknown) => void view?.webview.postMessage(msg);
  // The prompt box's mic: speech to text on the local machine (Whisper).
  const voice = createVoice({ dataDir: paths.data, model: () => config.settings.voiceModel || 'base.en', cwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, post });
  context.subscriptions.push({ dispose: voice.dispose });
  // (Work waiting for usage to come back may be able to run now.)
  const usage = new UsageService(config, { all: () => [] } as never, () => (pushState(), engine?.usageChanged()));

  const decorations = new AgentDecorations();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'superAgent.focus';
  status.show();

  const cwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const activityTimers = new Map<string, NodeJS.Timeout>();
  // Agents stay running between messages (no 2–4 s CLI start per turn); each team member is kept warm.
  const hot = new HotAgents(paths.data);
  context.subscriptions.push({ dispose: () => hot.dispose() });
  // Agents an earlier session left running (it ended without stopping them) would keep editing on their own, next to
  // this window's agents in the same conversation: stop them.
  void killOrphans(paths.data).then((n) => n && log.appendLine(`Stopped ${n} agent process(es) left running by an earlier session.`));
  let warmedAt = 0;
  const warmTeam = () => {
    const folder = cwd();
    if (!folder || config.settings.hotAgents === false || Date.now() - warmedAt < 10000) return;
    warmedAt = Date.now();
    // (Signed-out accounts aren't kept ready: nothing can run on them until they sign in again.)
    const team = config.accounts.filter((a) => a.role !== 'off' && pool.get(a.id).login !== 'signed-out').flatMap((account) => {
      const cliPath = accounts.cliPath(account.kind);
      return cliPath ? [{ account, cliPath }] : [];
    });
    hot.warm(team, { cwd: folder, autonomy: config.settings.autonomy, browser: true });
  };

  // Agent CLIs: updated when a provider says one is too old, and once a day in the background (when idle).
  const updater = new CliUpdater((k) => accounts.cliPath(k), {
    before: (k) => hot.pause(k),
    after: (k) => {
      accounts.refreshClis();
      catalog.clear(); // a new version may have other commands
      hot.resume(k);
      warmedAt = 0;
      warmTeam();
    },
  });
  const updatesFile = path.join(paths.data, 'cli-updates.json');
  const backgroundUpdates = () => {
    if (config.settings.autoUpdateClis === false) return;
    let last: Partial<Record<AgentKind, number>> = {};
    try {
      last = JSON.parse(fs.readFileSync(updatesFile, 'utf8'));
    } catch {
      /* first time */
    }
    const kinds = [...new Set(config.accounts.filter((a) => a.role !== 'off').map((a) => a.kind))];
    for (const k of kinds) {
      if (Date.now() - (last[k] ?? 0) < 24 * 3600000 || hot.busy(k) || !accounts.cliPath(k)) continue;
      last[k] = Date.now();
      fs.writeFileSync(updatesFile, JSON.stringify(last));
      void updater.update(k);
    }
  };
  const updateTimer = setTimeout(backgroundUpdates, 2 * 60000);
  const updateInterval = setInterval(backgroundUpdates, 60 * 60000);
  context.subscriptions.push({ dispose: () => (clearTimeout(updateTimer), clearInterval(updateInterval)) });

  const changes = new ChangeTracker(paths.data);
  engine = new Engine({
    config,
    pool,
    dataDir: paths.data,
    changes,
    updateCli: (k) => updater.update(k),
    cliPath: (k: AgentKind) => accounts.cliPath(k),
    runAgent: (req) => (config.settings.hotAgents === false ? runAgent(req) : hot.run(req)).finally(() => usage.soon(req.account.id)),
    cancelRun: (id) => void (hot.cancel(id) || cancelRun(id)),
    steer: (id, text, label) => hot.steer(id, text, label),
    usageLoad: (id) => usage.load(id),
    usageResetAt: (id) => usage.resetAt(id),
    refreshUsage: (id) => usage.refresh(id, true),
    autonomy: () => config.settings.autonomy,
    mediaDelivery: () => !!telegram?.mediaEnabled,
    onChange: () => pushState(),
    onOutput: (threadId, text) => {
      post({ type: 'output', threadId, text });
      // The turn's activity (what it did and said) for the panel, at most every 150 ms per thread.
      if (!activityTimers.has(threadId))
        activityTimers.set(threadId, setTimeout(() => {
          activityTimers.delete(threadId);
          post({ type: 'activity', threadId, items: engine?.liveActivity(threadId) ?? [], startedAt: engine?.get(threadId)?.work?.startedAt });
        }, 150));
      telegram?.onOutput(threadId, text);
    },
    onFinished: (t, outcome) => onFinished(t, outcome),
    onApproval: (t) => onApproval(t),
  });
  const eng = engine;

  // ---------------------------------------------------------------- slash commands
  // Each lead's own commands (built-ins, the user's commands, skills, plugins), asked of its CLI; ours come first.
  const catalog = new CommandCatalog();
  /** The commands of whoever would run a command in this thread (its conversation's agent, else the lead). */
  const leadCommands = async (threadId?: string) => {
    const a = eng.commandAccountFor(threadId);
    const folder = cwd();
    return a && folder ? { account: a, list: await catalog.list(a, accounts.cliPath(a.kind), folder) } : undefined;
  };
  /** Runs a command typed in the panel: ours here, the lead's in its conversation; false when it isn't a command. */
  async function runCommand(threadId: string | undefined, text: string, folder: string): Promise<Thread | 'handled' | undefined> {
    const cmd = parseCommand(text);
    if (cmd?.name === 'btw') {
      if (cmd.args) return eng.sendBtw(threadId, cmd.args, folder);
      void vscode.window.showInformationMessage('Usage: /btw <question>');
      return 'handled';
    }
    const found = cmd && (await leadCommands(threadId));
    const known = found?.list.find((c) => c.name === cmd!.name);
    if (!cmd || !found || !known) return undefined;
    if (known.source === 'cli') return eng.sendCommand(threadId, text, folder);
    const a = found.account;
    if (cmd.name === 'new' || cmd.name === 'clear') post({ type: 'newThread' });
    else if (cmd.name === 'export') {
      const fmt = cmd.args.toLowerCase();
      void exportConversation(threadId, fmt === 'json' ? 'json' : /^(md|markdown)$/.test(fmt) ? 'markdown' : undefined);
    } else if (cmd.name === 'model') {
      // No model given: the same picker as the model chip.
      if (!cmd.args) void pickModel(a.id);
      else {
        accounts.update(a.id, { model: cmd.args === 'default' ? undefined : cmd.args });
        void vscode.window.showInformationMessage(`${a.label} now uses ${cmd.args === 'default' ? 'its CLI default model' : cmd.args}.`);
      }
    } else if (cmd.name === 'effort') {
      const level = cmd.args.toLowerCase();
      if (!EFFORTS.includes(level)) void pickEffort(a.id);
      else {
        accounts.update(a.id, { effort: level === 'default' ? undefined : level });
        void vscode.window.showInformationMessage(`${a.label} now uses ${level === 'default' ? 'its CLI default' : level} reasoning effort.`);
      }
    }
    pushState();
    return 'handled';
  }

  /**
   * Saves a conversation (with its helper threads) as Markdown or JSON. No thread given: the one open in the panel,
   * else you pick one. No format given: you pick one.
   */
  async function exportConversation(threadId?: string, format?: ExportFormat): Promise<void> {
    let t = threadId ? eng.get(threadId) : undefined;
    t ??= eng.get(context.workspaceState.get<string>('superAgent.openThread') ?? '');
    // A helper's thread is part of its lead's conversation: export the whole conversation.
    while (t?.parentId && eng.get(t.parentId)) t = eng.get(t.parentId)!;
    if (!t || !t.messages.length) {
      const items = eng.threads
        .filter((x) => !x.parentId && x.messages.length > 0)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((x) => ({ label: x.title, description: new Date(x.updatedAt).toLocaleString(), id: x.id }));
      if (!items.length) return void vscode.window.showInformationMessage('No conversations to export yet.');
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Which conversation do you want to export?' });
      if (!pick) return;
      t = eng.get(pick.id);
      if (!t) return;
    }
    if (!format) {
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'Markdown', description: 'Readable document (.md)', format: 'markdown' as const },
          { label: 'JSON', description: 'Structured data (.json)', format: 'json' as const },
        ],
        { placeHolder: `Export "${t.title}" as…` },
      );
      if (!pick) return;
      format = pick.format;
    }
    const name = exportFileName(t.title, format);
    const dir = cwd() ?? t.cwd;
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(dir, name)),
      filters: format === 'json' ? { JSON: ['json'] } : { Markdown: ['md'] },
      saveLabel: 'Export',
    });
    if (!target) return;
    try {
      const body = render(buildExport(eng.threads, t.id, (id) => eng.label(id)), format);
      await vscode.workspace.fs.writeFile(target, Buffer.from(body, 'utf8'));
    } catch (err) {
      return void vscode.window.showErrorMessage(`Couldn't export the conversation: ${(err as Error).message}`);
    }
    const open = await vscode.window.showInformationMessage(`Exported "${t.title}" to ${path.basename(target.fsPath)}.`, 'Open');
    if (open) void vscode.window.showTextDocument(target, { preview: true });
  }

  // An agent that already replied carries on by itself (its background task woke it): show it as a new turn.
  hot.onWake = (w) => void eng.wake(w.account.id, w.sessionId);
  // …and while it waits for that work, its thread says so.
  hot.onBackground = (b) => eng.backgroundTasks(b.account.id, b.sessionId, b.tasks);
  // Usage refreshes push state, so they start only once the engine exists.
  void usage.refreshAll();
  const usageTimer = setInterval(() => void usage.refreshAll(), 5 * 60000);

  function onFinished(t: Thread, outcome: 'done' | 'failed'): void {
    // Only your own threads chime: a helper finishing isn't the work being done (its lead carries on).
    if (config.settings.soundOnDone && !t.helperFile && !t.parentId) post({ type: 'chime', kind: outcome === 'done' ? 'done' : 'failed' });
    void telegram?.onFinished(t, outcome).catch((e) => log.appendLine(`Telegram: ${e.message}`));
  }

  /** An agent waits for you to allow something: the card is on its thread; with the panel hidden, ask here too. */
  function onApproval(t: Thread): void {
    const a = t.approval;
    if (!a) return;
    void telegram?.onApproval(t).catch((e) => log.appendLine(`Telegram: ${e.message}`));
    if (config.settings.soundOnDone) post({ type: 'chime', kind: 'task' });
    if (view?.visible) return;
    const who = t.leadId ? modelName(t.leadId) : 'An agent';
    const what = askSummary(a);
    void vscode.window
      .showWarningMessage(`${who} asks to ${what.length > 160 ? `${what.slice(0, 160)}…` : what}${a.reason ? ` (${a.reason})` : ''}`, 'Allow', 'Allow for this session', 'Deny')
      .then((pick) => {
        if (pick) eng.answerApproval(t.id, a.id, pick === 'Allow' ? 'accept' : pick === 'Deny' ? 'decline' : 'acceptForSession');
      });
  }

  // ---------------------------------------------------------------- Telegram relay
  const TOKEN_KEY = 'superAgent.telegramToken';
  const modelName = (id?: string) => {
    const a = config.accounts.find((x) => x.id === id);
    return a ? modelInfo(a, modelOptions[a.id] ?? []).name : 'Agent';
  };
  // Shared by all VS Code windows: pairing code, paired chat, bot name.
  const tgStore = new FileStore(path.join(paths.data, 'telegram.json'));
  const relay = new TelegramRelay({
    engine: eng,
    store: tgStore,
    lockFile: path.join(paths.data, 'telegram.lock'),
    cwd,
    attachmentDir: () => {
      const folder = cwd();
      if (!folder) return undefined;
      const dir = path.join(projectDir(folder), 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    agentName: modelName,
    voice: createTranscriber(paths.data, () => config.settings.voiceModel || 'base.en'),
    isLeadCommand: async (threadId, name) => !!(await leadCommands(threadId))?.list.some((c) => c.name === name && c.source === 'cli'),
    team: {
      members: () =>
        config.accounts.map((a) => {
          const st = pool.get(a.id);
          const windows = usage.all()[a.id]?.windows ?? [];
          const out = st.login === 'signed-out' ? 'signed out' : (st.cooldownUntil ?? 0) > Date.now() || usage.load(a.id) >= 100 ? 'out of usage for now' : undefined;
          return {
            id: a.id,
            agent: AGENT_NAME[a.kind],
            model: modelName(a.id),
            account: a.label.replace(/^[^·]+·\s*/, ''),
            onTeam: a.role !== 'off',
            lead: a.role === 'master',
            busy: (st.busyRuns ?? 0) > 0,
            out,
            usage: windows.length ? `${windows.map((w) => `${w.label} ${Math.round(100 - w.percent)}%`).join(' · ')} left` : undefined,
          };
        }),
      toggle: (id) => {
        accounts.toggleTeam(id);
        pushState();
      },
      makeLead: (id) => {
        accounts.setMaster(id);
        pushState();
      },
      models: async (id) => {
        const a = config.accounts.find((x) => x.id === id);
        if (!a) return [];
        if (!modelOptions[id]?.length) modelOptions[id] = await listModels(a, accounts.cliPath(a.kind)).catch(() => []);
        return modelOptions[id].map((o) => ({ id: o.id, name: o.name, current: a.model === o.id }));
      },
      setModel: (id, model) => {
        accounts.update(id, { model });
        pushState();
      },
    },
    log: (line) => log.appendLine(line),
    onChange: () => pushState(),
  });
  telegram = relay;
  const BOT_KEY = 'telegram.bot';
  /** Turned off with one tap (token and pairing kept): shared, so every VS Code window stops answering the bot. */
  const PAUSED_KEY = 'telegram.paused';
  let telegramError: string | undefined;
  let telegramToken: string | undefined;
  void context.secrets.get(TOKEN_KEY).then(async (token) => {
    telegramToken = token;
    if (!token) return;
    // The QR code needs the bot's @name (older versions kept it per window).
    if (!tgStore.get(BOT_KEY)) tgStore.update(BOT_KEY, await relay.verify(token).catch(() => undefined));
    if (!tgStore.get(PAUSED_KEY)) relay.start(token);
  });

  /** What the panel's Telegram card shows (the same in every window, from the shared store). */
  function telegramView() {
    const bot = tgStore.get<string>(BOT_KEY);
    const running = relay.state !== 'off' && relay.state !== 'error';
    const paired = relay.chatId !== undefined;
    const code = relay.pairCode;
    if (telegramToken && tgStore.get(PAUSED_KEY)) return { state: 'paused', bot, paired };
    return {
      state: !running ? relay.state : !paired ? 'pairing' : relay.state === 'standby' ? 'standby' : 'on',
      bot,
      paired,
      code: running && !paired ? code : undefined,
      // Scanning this opens the bot and sends "/start CODE", which pairs your chat.
      pairLink: running && !paired && bot && code ? `https://t.me/${bot}?start=${code}` : undefined,
      error: telegramError ?? relay.error,
    };
  }
  // Pairing can complete in another window; keep this panel's card current.
  let lastTelegram = '';
  const telegramTimer = setInterval(() => {
    // Turned off or back on in another window: follow it.
    const paused = !!tgStore.get(PAUSED_KEY);
    if (paused && relay.state !== 'off') relay.stop();
    else if (!paused && telegramToken && relay.state === 'off') relay.start(telegramToken);
    const now = JSON.stringify(telegramView());
    if (now !== lastTelegram) {
      lastTelegram = now;
      pushState();
    }
  }, 3000);

  async function connectTelegram(raw: string): Promise<void> {
    const token = raw.trim();
    telegramError = undefined;
    if (!/^\d+:[\w-]{20,}$/.test(token)) {
      telegramError = 'That does not look like a bot token. It looks like 123456789:AAH… (BotFather sends it after /newbot).';
      return pushState();
    }
    let bot: string;
    try {
      bot = await relay.verify(token);
    } catch (e) {
      telegramError = `Telegram did not accept that token (${(e as Error).message}).`;
      return pushState();
    }
    if ((await context.secrets.get(TOKEN_KEY)) !== token) relay.unpair();
    await context.secrets.store(TOKEN_KEY, token);
    telegramToken = token;
    tgStore.update(BOT_KEY, bot);
    tgStore.update(PAUSED_KEY, undefined);
    relay.start(token);
    pushState();
  }

  /** One tap: stop answering the bot (and streaming to it), keeping the token and the paired chat. */
  function pauseTelegram(): void {
    tgStore.update(PAUSED_KEY, true);
    relay.stop();
    pushState();
  }

  /** One tap: answer the bot again, with the same pairing. */
  function resumeTelegram(): void {
    tgStore.update(PAUSED_KEY, undefined);
    telegramError = undefined;
    if (telegramToken) relay.start(telegramToken);
    pushState();
  }

  /** Removes the bot entirely (token and pairing): needed only to switch to another bot. */
  async function forgetTelegram(): Promise<void> {
    relay.stop();
    relay.unpair();
    telegramError = undefined;
    telegramToken = undefined;
    await context.secrets.delete(TOKEN_KEY);
    tgStore.update(BOT_KEY, undefined);
    tgStore.update(PAUSED_KEY, undefined);
    pushState();
  }

  const showTelegram = () => {
    void vscode.commands.executeCommand('superAgent.team.focus');
    setTimeout(() => post({ type: 'showTelegram' }), 300);
  };

  function pushState(): void {
    warmTeam(); // cheap when everyone is already warm; picks up new accounts, models and settings
    engine?.teamChanged(); // a teammate turned on or came back: running leads hear of it at once
    const working = eng.working;
    status.text = working ? `$(sync~spin) Super Agent: ${working} working` : '$(organization) Super Agent';
    status.tooltip = config.accounts
      .filter((a) => a.role !== 'off')
      .map((a) => {
        const u = usage.all()[a.id];
        const left = u?.windows.map((w) => `${w.label} ${Math.round(100 - w.percent)}% left`).join(', ');
        return `${a.label}${a.role === 'master' ? ' (preferred lead)' : ''}${left ? ` · ${left}` : ''}`;
      })
      .join('\n');
    decorations.update(eng, (id) => eng.label(id));
    // VS Code shows this as "Super Agent: Team Of n" in the panel's top bar.
    if (view) view.title = `Team of ${config.accounts.filter((a) => a.role !== 'off').length}`;
    post({
      type: 'state',
      state: {
        accounts: config.accounts,
        status: pool.all(),
        usage: usage.all(),
        clis: accounts.clis,
        threads: eng.threads.map((t) => ({ ...t, messages: t.messages.slice(-150) })),
        fileUris: fileUris(eng.threads.flatMap((t) => t.messages.flatMap((m) => m.attachments ?? []))),
        markdownImages: view ? Object.fromEntries(eng.threads.map(t => [t.id, markdownImages(
          t.messages.slice(-150).map(m => m.text), t.cwd,
          [path.join(paths.data, 'work'), ...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)],
          file => view!.webview.asWebviewUri(vscode.Uri.file(file)).toString(),
        )])) : {},
        workspace: cwd() ?? null,
        soundOnDone: config.settings.soundOnDone,
        autonomy: config.settings.autonomy,
        telegram: telegram ? telegramView() : { state: 'off' },
        models: Object.fromEntries(config.accounts.map((a) => [a.id, modelInfo(a, modelOptions[a.id] ?? [])])),
      },
    });
  }
  pool.onChange(() => pushState());

  const geminiKeyName = (id: string) => `superAgent.geminiApiKey.${id}`;
  const refreshModels = async () => {
    for (const a of config.accounts) modelOptions[a.id] = await listModels(a, accounts.cliPath(a.kind)).catch(() => []);
    pushState();
  };
  void (async () => {
    const keyAccounts = config.accounts.filter((a) => a.kind === 'antigravity' && a.auth === 'apiKey');
    if (keyAccounts.length) {
      for (const a of keyAccounts) setAccountApiKey(a.id, await context.secrets.get(geminiKeyName(a.id)));
      accounts.refreshAll();
      accounts.ensureMaster();
      pushState();
    }
    await refreshModels();
  })();

  /** Webview URLs for attached files, so images show as thumbnails. */
  function fileUris(files: string[]): Record<string, string> {
    return view ? Object.fromEntries(files.map((f) => [f, view!.webview.asWebviewUri(vscode.Uri.file(f)).toString()])) : {};
  }

  // Attachments are copied into the workspace so every agent (sandboxed or not) can read them.
  function attachmentDir(): string | undefined {
    const folder = cwd();
    if (!folder) {
      void vscode.window.showWarningMessage('Open a folder first: attachments are kept with the project for the agents.');
      return undefined;
    }
    const dir = path.join(projectDir(folder), 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async function attachFiles(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Attach', defaultUri: cwd() ? vscode.Uri.file(cwd()!) : undefined });
    const dir = picked?.length ? attachmentDir() : undefined;
    if (!picked || !dir) return;
    const files = picked.map((u) => {
      const dest = uniqueIn(dir, u.fsPath);
      fs.copyFileSync(u.fsPath, dest);
      return dest;
    });
    post({ type: 'attached', files, uris: fileUris(files) });
  }

  function pasteFile(name: string, data: string): void {
    const dir = attachmentDir();
    if (!dir || typeof data !== 'string') return;
    const dest = uniqueIn(dir, name || `pasted-${Date.now()}.png`);
    fs.writeFileSync(dest, Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64'));
    post({ type: 'attached', files: [dest], uris: fileUris([dest]) });
  }

  // Antigravity keeps one MCP list per PC; add the browser there once (off the activation path).
  function registerAgyBrowser(): void {
    const agy = accounts.cliPath('antigravity');
    if (agy && config.accounts.some((a) => a.kind === 'antigravity')) setTimeout(() => ensureAgyBrowser(agy), 3000);
  }
  registerAgyBrowser(); // every agent always has a browser

  /** Signing out (confirmed): the CLI forgets this login; the account stays listed, ready to sign in again. */
  async function signOutAccount(a: Account): Promise<void> {
    const how = a.kind === 'antigravity' ? ' Antigravity can only sign out in its own window: one opens, type /logout there.' : '';
    const ok = await vscode.window.showWarningMessage(`Sign out of ${a.label}?${how}`, { modal: true }, 'Sign out');
    if (ok !== 'Sign out') return;
    hot.closeAccount(a.id);
    try {
      await accounts.signOut(a.id);
    } catch (e) {
      void vscode.window.showErrorMessage(`Couldn't sign out: ${(e as Error).message}`);
    }
    pushState();
  }

  /** Removing (confirmed): gone from Super Agent; a login Super Agent created goes with it, your own CLI login stays. */
  async function removeAccount(a: Account): Promise<void> {
    const detail =
      a.auth === 'apiKey'
        ? 'Its saved Gemini API key is removed from Super Agent.'
        : a.home === null
          ? `Super Agent stops using it. ${CLI_META[a.kind].name} itself stays signed in (it's your own login); sign out first if you want that too.`
          : 'Its sign-in, which Super Agent created, is deleted with it.';
    const ok = await vscode.window.showWarningMessage(`Remove ${a.label} from Super Agent?`, { modal: true, detail }, 'Remove');
    if (ok !== 'Remove') return;
    hot.closeAccount(a.id);
    if (a.auth === 'apiKey') {
      setAccountApiKey(a.id, undefined);
      await context.secrets.delete(geminiKeyName(a.id));
    }
    accounts.remove(a.id);
    pushState();
  }

  async function promptGeminiApiKey(title: string): Promise<string | undefined> {
    const raw = await vscode.window.showInputBox({
      title,
      prompt: 'Paste your GEMINI_API_KEY from Google AI Studio (aistudio.google.com)',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (!v.trim() ? 'Enter a Gemini API key.' : undefined),
    });
    return raw?.trim() || undefined;
  }

  async function updateApiKey(a: Account): Promise<void> {
    const key = await promptGeminiApiKey(`Update Gemini API key (${a.label})`);
    if (!key) return;
    await context.secrets.store(geminiKeyName(a.id), key);
    setAccountApiKey(a.id, key);
    hot.closeAccount(a.id);
    accounts.refreshStatus(a.id);
    modelOptions[a.id] = await listModels(a, accounts.cliPath(a.kind)).catch(() => []);
    pushState();
  }

  async function pickModel(id: string): Promise<void> {
    const a = config.accounts.find((x) => x.id === id);
    if (!a) return;
    if (!modelOptions[id]?.length) modelOptions[id] = await listModels(a, accounts.cliPath(a.kind)).catch(() => []);
    const current = modelInfo(a, modelOptions[id]);
    const signedOut = pool.get(id).login === 'signed-out';
    const items: (vscode.QuickPickItem & { id?: string })[] = [
      { label: `$(dashboard) Reasoning effort: ${a.effort ?? 'CLI default'}`, description: 'change', id: '__effort' },
      { label: `${!a.model ? '$(check) ' : ''}CLI default`, description: current.isDefault ? current.name : '', id: '' },
      ...modelOptions[id].map((o) => ({ label: `${a.model === o.id ? '$(check) ' : ''}${o.name}`, description: o.id, detail: o.description, id: o.id })),
      // The account itself.
      { label: 'Account', kind: vscode.QuickPickItemKind.Separator },
      a.auth === 'apiKey'
        ? { label: '$(key) Update API key', description: a.label, id: '__apiKey' }
        : signedOut
          ? { label: '$(sign-in) Sign in', description: a.label, id: '__signIn' }
          : { label: '$(sign-out) Sign out', description: a.label, id: '__signOut' },
      { label: '$(trash) Remove from Super Agent', description: a.label, id: '__remove' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: `Model for ${a.label}`, matchOnDescription: true });
    if (!pick || pick.id === undefined) return;
    if (pick.id === '__apiKey') return updateApiKey(a);
    if (pick.id === '__signIn') return accounts.signIn(id);
    if (pick.id === '__signOut') return signOutAccount(a);
    if (pick.id === '__remove') return removeAccount(a);
    if (pick.id === '__effort') return pickEffort(id);
    accounts.update(id, { model: pick.id });
    pushState();
  }

  async function pickEffort(id: string): Promise<void> {
    const a = config.accounts.find((x) => x.id === id);
    if (!a) return;
    const levels = ['', ...EFFORTS.filter((l) => l !== 'default')];
    const e = await vscode.window.showQuickPick(
      levels.map((l) => ({ label: `${(a.effort ?? '') === l ? '$(check) ' : ''}${l || 'CLI default'}`, id: l })),
      { placeHolder: `Reasoning effort for ${a.label}` },
    );
    if (e) accounts.update(id, { effort: e.id || undefined });
    pushState();
  }

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'superAgent.team',
      {
        resolveWebviewView(v) {
          view = v;
          // Workspace folders and Super Agent's project folders too (attachments are kept there, see projectDir), so
          // attached images can be shown as thumbnails.
          v.webview.options = {
            enableScripts: true,
            localResourceRoots: [
              vscode.Uri.joinPath(context.extensionUri, 'media'),
              vscode.Uri.file(path.join(paths.data, 'work')),
              ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri),
            ],
          };
          v.webview.html = html(v.webview, context.extensionUri);
          v.webview.onDidReceiveMessage((m) => handle(m));
          v.onDidDispose(() => (view = undefined));
          pushState();
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.window.registerFileDecorationProvider(decorations),
    status,
    vscode.commands.registerCommand('superAgent.focus', () => vscode.commands.executeCommand('superAgent.team.focus')),
    vscode.commands.registerCommand('superAgent.newThread', () => post({ type: 'newThread' })),
    vscode.commands.registerCommand('superAgent.history', async () => {
      // Only conversations you started: helpers' threads are part of their lead's (opened from its work view).
      // Each: its title, when it started and when it was last used (most recently used first).
      const at = (ms: number) => {
        const d = new Date(ms);
        const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        if (d.toDateString() === new Date().toDateString()) return `today ${time}`;
        return `${d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })}, ${time}`;
      };
      const renameButton = { iconPath: new vscode.ThemeIcon('edit'), tooltip: 'Rename thread' };
      const deleteButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete thread' };
      const items = () => eng.threads
        .filter((t) => !t.parentId && t.messages.length > 0)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => ({
          label: `${t.status === 'working' ? '$(sync~spin) ' : t.status === 'waiting' ? '$(clock) ' : ''}${t.title}`,
          description: `started ${at(t.createdAt)} · last used ${at(t.updatedAt)}`,
          id: t.id,
          buttons: [renameButton, deleteButton],
        }));
      const picker = vscode.window.createQuickPick<ReturnType<typeof items>[number]>();
      picker.items = items();
      picker.placeholder = picker.items.length ? 'Open, rename or delete a thread' : 'No threads yet';
      const listeners = [
        picker.onDidAccept(() => {
          const selected = picker.selectedItems[0];
          if (selected && eng.get(selected.id)) post({ type: 'selected', threadId: selected.id });
          picker.hide();
        }),
        picker.onDidTriggerItemButton(async ({ item, button }) => {
          picker.hide();
          if (button === renameButton) await renameThread(item.id);
          else if (button === deleteButton) await deleteThread(item.id);
        }),
      ];
      picker.onDidHide(() => { listeners.forEach((x) => x.dispose()); picker.dispose(); });
      picker.show();
    }),
    vscode.commands.registerCommand('superAgent.exportThread', (threadId?: unknown) => exportConversation(typeof threadId === 'string' ? threadId : undefined)),
    vscode.commands.registerCommand('superAgent.addAccount', () => addAccount()),
    vscode.commands.registerCommand('superAgent.stopAll', () => eng.threads.forEach((t) => eng.stop(t.id))),
    vscode.commands.registerCommand('superAgent.connectTelegram', showTelegram),
    vscode.commands.registerCommand('superAgent.telegram', showTelegram),
    { dispose: () => clearInterval(usageTimer) },
    { dispose: () => relay.stop() },
    { dispose: () => clearInterval(telegramTimer) },
  );

  async function renameThread(threadId: string): Promise<void> {
    const t = eng.get(threadId);
    if (!t) return;
    const name = await vscode.window.showInputBox({
      title: 'Rename thread', value: t.title, prompt: 'Choose a name for this conversation',
      validateInput: (value) => !value.trim() ? 'Enter a thread name.' : value.trim().length > 120 ? 'Use 120 characters or fewer.' : undefined,
    });
    if (name !== undefined && eng.get(threadId)) eng.renameThread(threadId, name);
  }

  async function deleteThread(threadId: string): Promise<void> {
    const t = eng.get(threadId);
    if (!t) return;
    const answer = await vscode.window.showWarningMessage(`Delete "${t.title}"?`, {
      modal: true,
      detail: 'This permanently removes the conversation and its helper threads from Super Agent, and stops any agents working on them. Your project files are kept.',
    }, 'Delete thread');
    if (answer !== 'Delete thread' || !eng.get(threadId)) return;
    const before = eng.threads.map((x) => x.id);
    eng.deleteThread(threadId);
    const deleted = before.filter((id) => !eng.get(id));
    if (deleted.includes(context.workspaceState.get<string>('superAgent.openThread') ?? '')) {
      void context.workspaceState.update('superAgent.openThread', undefined);
    }
    post({ type: 'threadsDeleted', ids: deleted });
  }

  // ---------------------------------------------------------------- agent CLIs: first-run setup
  let installing: Promise<void> | undefined;
  /** Installs these CLIs in the background (each maker's own installer), with progress; one batch at a time. */
  function installMissing(kinds: AgentKind[]): Promise<void> {
    if (installing) return installing.then(() => installMissing(kinds.filter((k) => !accounts.cliPath(k))));
    if (!kinds.length) return Promise.resolve();
    const names = list(kinds.map((k) => AGENT_NAME[k]));
    installing = Promise.resolve(
      vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Super Agent: installing ${names}…` }, async () => {
        const results = await installClis(kinds, (k) => (accounts.refreshClis(), !!accounts.cliPath(k)));
        warmedAt = 0;
        warmTeam();
        pushState();
        const done = results.filter((r) => r.ok).map((r) => AGENT_NAME[r.kind]);
        if (done.length) void vscode.window.showInformationMessage(`${list(done)} installed. Add an account with + in the Super Agent panel to sign in.`);
        for (const r of results.filter((x) => !x.ok)) {
          const pick = await vscode.window.showWarningMessage(`Couldn't install ${AGENT_NAME[r.kind]}: ${r.error}`, 'Install in a terminal');
          if (pick) accounts.installCli(r.kind); // shows the installer's own output, and anything it asks
        }
      }),
    ).finally(() => (installing = undefined));
    return installing;
  }

  // First run (and later starts, until you choose): offer to install the agent CLIs that are missing.
  const missing = AGENT_KINDS.filter((k) => !accounts.cliPath(k));
  if (missing.length && !context.globalState.get<boolean>('superAgent.skipCliSetup')) {
    const names = list(missing.map((k) => AGENT_NAME[k]));
    void vscode.window
      .showInformationMessage(
        `Super Agent's team runs on Codex, Claude Code and Antigravity. ${names} ${missing.length === 1 ? 'is' : 'are'} not installed yet. Install ${missing.length === 1 ? 'it' : 'them'} now? (Official installers, no admin rights needed.)`,
        'Install',
        'Not now',
        "Don't ask again",
      )
      .then((pick) => {
        if (pick === 'Install') void installMissing(missing);
        else if (pick === "Don't ask again") void context.globalState.update('superAgent.skipCliSetup', true);
      });
  }

  /** Adds an account of `kind`, asking which agent first when none is given. */
  async function addAccount(kind?: AgentKind): Promise<void> {
    const kinds: { label: string; agent: AgentKind }[] = [
      { label: 'Codex (OpenAI)', agent: 'codex' },
      { label: 'Claude Code (Anthropic)', agent: 'claude' },
      { label: 'Antigravity (Google)', agent: 'antigravity' },
    ];
    const pick = kind ? { agent: kind } : await vscode.window.showQuickPick(kinds, { placeHolder: 'Which agent account do you want to add?' });
    if (!pick) return;
    if (pick.agent === 'antigravity') {
      const method = await vscode.window.showQuickPick(
        [
          {
            label: '$(account) Sign in with account',
            description: 'Google account or Vertex AI',
            detail: "Consumer OAuth in third-party apps is unsupported; GEMINI_API_KEY or Vertex AI is Google's officially supported path.",
            auth: 'account' as const,
          },
          {
            label: '$(key) API key',
            description: 'GEMINI_API_KEY (Google AI Studio)',
            detail: 'Runs Antigravity CLI with your Gemini API key. Stored in VS Code secret storage.',
            auth: 'apiKey' as const,
          },
        ],
        {
          title: 'Add Antigravity',
          placeHolder: 'How would you like to authenticate Antigravity?',
        },
      );
      if (!method) return;
      if (method.auth === 'apiKey') {
        const key = await promptGeminiApiKey('Add Antigravity (Gemini API key)');
        if (!key) return;
        try {
          const acc = accounts.add('antigravity', '', 'apiKey');
          await context.secrets.store(geminiKeyName(acc.id), key);
          setAccountApiKey(acc.id, key);
          accounts.refreshStatus(acc.id);
          if (!accounts.cliPath('antigravity')) void installMissing(['antigravity']).then(() => (registerAgyBrowser(), refreshModels()));
          else {
            registerAgyBrowser();
            void refreshModels();
          }
        } catch (err) {
          void vscode.window.showErrorMessage(String((err as Error).message));
        }
        pushState();
        return;
      }
    }
    try {
      const acc = accounts.add(pick.agent, '');
      if (accounts.cliPath(pick.agent)) accounts.signIn(acc.id);
      // Its CLI isn't installed yet: install it, then sign in right away.
      else void installMissing([pick.agent]).then(() => accounts.cliPath(pick.agent) && accounts.signIn(acc.id));
    } catch (err) {
      void vscode.window.showErrorMessage(String((err as Error).message));
    }
    pushState();
  }

  function handle(m: any): void {
    const folder = cwd();
    switch (m.type) {
      case 'ready': {
        pushState();
        // Reopen the conversation that was open in this workspace (a window reload clears the panel's own state).
        const open = context.workspaceState.get<string>('superAgent.openThread');
        if (open && eng.get(open)) post({ type: 'selected', threadId: open });
        return;
      }
      case 'selectedChanged':
        return void context.workspaceState.update('superAgent.openThread', typeof m.threadId === 'string' ? m.threadId : undefined);
      case 'showHistory':
        return void vscode.commands.executeCommand('superAgent.history');
      case 'pickModel':
        return void pickModel(m.id);
      case 'clientError': {
        const line = `[${new Date().toISOString()}] ${m.message}\n${m.stack ?? ''}\n\n`;
        log.appendLine(line);
        try {
          fs.appendFileSync(path.join(paths.data, 'vscode-errors.log'), line);
        } catch {
          /* best effort */
        }
        return;
      }
      case 'send':
        if (!folder) {
          void vscode.window.showWarningMessage('Open a folder first: Super Agent agents work in the open workspace folder.');
          return;
        }
      {
        const files = Array.isArray(m.attachments) ? (m.attachments as string[]) : [];
        const text = String(m.text ?? '');
        void (async () => {
          // A slash command (no attachments): the lead's goes to its CLI as typed, ours runs here.
          const ran = !files.length ? await runCommand(m.threadId, text, folder).catch(() => undefined) : undefined;
          if (ran === 'handled') return;
          const t = ran ?? eng.send(m.threadId, text, folder, files, m.mode === 'queue' ? 'queue' : 'now');
          post({ type: 'selected', threadId: t.id });
          // Synced with Telegram while it's on: the chat sees your message, then the agent's progress and reply.
          void telegram?.onPanelMessage(t, text, files).catch((e) => log.appendLine(`Telegram: ${e.message}`));
        })();
        return;
      }
      case 'listCommands':
        // The panel's / menu: whose commands they are (shown with them) and the list.
        void leadCommands(typeof m.threadId === 'string' ? m.threadId : undefined).then((r) =>
          post({ type: 'commands', threadId: m.threadId ?? null, kind: r?.account.kind, label: r ? modelName(r.account.id) : undefined, list: r?.list ?? [] }),
        );
        return;
      case 'attach':
        return void attachFiles();
      case 'voiceStart':
        return void voice.start();
      case 'voiceStop':
        return void voice.stop(m.cancel === true);
      case 'pasteFile':
        return pasteFile(m.name, m.data);
      case 'telegramConnect':
        return void connectTelegram(String(m.token ?? ''));
      case 'telegramPause':
        return pauseTelegram();
      case 'telegramResume':
        return resumeTelegram();
      case 'telegramForget':
        return void forgetTelegram();
      case 'openLink': {
        if (typeof m.url !== 'string') return;
        // Web links (Telegram setup, links in answers) open in the browser right away. VS Code's openExternal asks
        // "Do you want Code to open the external website?" for untrusted domains, so it's only the fallback: on a
        // remote host (the browser is on the user's machine, which only VS Code can reach) or if the OS opener fails.
        if (/^https?:\/\/\S+$/i.test(m.url)) return openInBrowser(m.url);
        // File links in answers: open existing files in the editor, at the cited lines; reveal folders.
        const t = fileTarget(m.url, cwd());
        if (!t || !fs.existsSync(t.file)) return;
        const uri = vscode.Uri.file(t.file);
        if (fs.statSync(t.file).isDirectory()) return openFolder(t.file);
        if (/\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(t.file)) return void vscode.commands.executeCommand('vscode.open', uri);
        const selection = t.line ? new vscode.Range(t.line - 1, 0, (t.endLine ?? t.line) - 1, 0) : undefined;
        return void vscode.window.showTextDocument(uri, { preview: true, selection });
      }
      case 'setAutonomy':
        if (m.value === 'standard' || m.value === 'auto' || m.value === 'full') config.saveSettings({ autonomy: m.value });
        return pushState();
      case 'approve':
        return eng.answerApproval(m.threadId, m.id, m.answer);
      case 'stop':
        return eng.stop(m.threadId);
      case 'setLead':
        return eng.setLead(m.threadId, m.accountId);
      case 'renameThread':
        return void (typeof m.threadId === 'string' && renameThread(m.threadId));
      case 'deleteThread':
        return void (typeof m.threadId === 'string' && deleteThread(m.threadId));
      case 'toggleTeam':
        accounts.toggleTeam(m.id);
        return pushState();
      case 'setMaster':
        accounts.setMaster(m.id);
        return pushState();
      case 'signIn': {
        const a = config.account(m.id);
        return a?.auth === 'apiKey' ? void updateApiKey(a) : accounts.signIn(m.id);
      }
      case 'addAccount':
        return void addAccount(AGENT_KINDS.includes(m.kind) ? m.kind : undefined);
      case 'undoChanges':
      case 'redoChanges': {
        const found = eng.changesAt(m.threadId, m.at);
        if (!found) return;
        const redo = m.type === 'redoChanges';
        void changes.has(found.cwd, found.changes).then(async (kept) => {
          if (!kept) {
            eng.markExpired(m.threadId, m.at);
            void vscode.window.showWarningMessage(`Only the last ${UNDO_TURNS} turns in a workspace can be undone; this one is too old.`);
          } else {
            const err = await changes.undo(found.cwd, found.changes, redo);
            if (err) void vscode.window.showWarningMessage(err);
            else eng.markUndone(m.threadId, m.at, !redo);
          }
          pushState(); // also ends the button's busy state
        });
        return;
      }
      case 'openDiff': {
        // The file before the turn (left, read-only copy) against how it is now (right).
        const found = eng.changesAt(m.threadId, m.at);
        if (!found || found.changes.expired || typeof m.path !== 'string' || !found.changes.files.some((f) => f.path === m.path)) return;
        const now = path.join(found.cwd, m.path);
        void changes.has(found.cwd, found.changes).then(async (kept) => {
          if (!kept) return void (eng.markExpired(m.threadId, m.at), pushState());
          const old = await changes.before(found.cwd, found.changes, m.path);
          const left = path.join(paths.data, 'diff', `${found.changes.before.slice(0, 12)}-${found.changes.files.findIndex((f) => f.path === m.path)}-${path.basename(m.path)}`);
          fs.mkdirSync(path.dirname(left), { recursive: true });
          fs.writeFileSync(left, old ?? '');
          const right = fs.existsSync(now) ? vscode.Uri.file(now) : vscode.Uri.file(left + '.deleted');
          if (!fs.existsSync(now)) fs.writeFileSync(right.fsPath, '');
          void vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(left), right, `${path.basename(m.path)} (before ↔ now)`, { preview: true });
        });
        return;
      }
      case 'refreshUsage':
        return void usage.refreshAll(true).finally(() => post({ type: 'usageRefreshed' }));
      case 'openFile':
        // Only files the user attached in this workspace.
        if (typeof m.path === 'string' && /[\\/]\.super-agent[\\/](work[\\/][^\\/]+[\\/])?attachments[\\/]/.test(m.path) && fs.existsSync(m.path))
          void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.path));
        return;
      case 'openLog': {
        const t = eng.get(m.threadId);
        if (t?.lastLog) void vscode.window.showTextDocument(vscode.Uri.file(t.lastLog), { preview: true });
        return;
      }
      case 'toggleSound':
        config.saveSettings({ soundOnDone: !config.settings.soundOnDone });
        return pushState();
    }
  }
}

export function deactivate(): void {
  cancelAll();
  engine?.dispose();
}

/** Marks files changed while agents work (VS Code's own explorer shows them with the agent's name). */
class AgentDecorations implements vscode.FileDecorationProvider {
  private emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private marks = new Map<string, string>();
  private watcher = vscode.workspace.createFileSystemWatcher('**/*');
  private who = '';

  constructor() {
    const mark = (uri: vscode.Uri) => {
      if (!this.who || /[\\/](\.git|node_modules|\.super-agent)[\\/]/.test(uri.fsPath)) return;
      this.marks.set(uri.toString(), this.who);
      this.emitter.fire(uri);
    };
    this.watcher.onDidChange(mark);
    this.watcher.onDidCreate(mark);
  }

  update(engine: Engine, label: (id?: string) => string): void {
    const working = engine.threads.filter((t) => t.status === 'working');
    this.who = working.map((t) => label(t.leadId)).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const who = this.marks.get(uri.toString());
    return who ? { badge: '●', tooltip: `Changed by ${who} (Super Agent)`, color: new vscode.ThemeColor('charts.blue') } : undefined;
  }
}

function html(webview: vscode.Webview, root: vscode.Uri): string {
  const js = webview.asWebviewUri(vscode.Uri.joinPath(root, 'media', 'webview.js'));
  const css = webview.asWebviewUri(vscode.Uri.joinPath(root, 'media', 'webview.css'));
  const nonce = Math.random().toString(36).slice(2);
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<link rel="stylesheet" href="${css}"></head><body><div id="root"></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
}

/**
 * A folder link: shown in the system file manager, and selected in VS Code's explorer when it is in the workspace.
 * ("Reveal in explorer" alone did nothing for a folder outside the workspace.) On a remote host the file manager is
 * out of reach: a folder outside the workspace opens in a new VS Code window instead.
 */
function openFolder(dir: string): void {
  const uri = vscode.Uri.file(dir);
  const inWorkspace = !!vscode.workspace.getWorkspaceFolder(uri);
  if (inWorkspace) void vscode.commands.executeCommand('revealInExplorer', uri);
  const cmd = vscode.env.remoteName ? undefined : folderCommand(dir);
  const fallback = () => {
    if (!inWorkspace) void vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  };
  if (!cmd) return fallback();
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', fallback);
    child.unref();
  } catch {
    fallback();
  }
}

/** A web link, in the default browser: directly on this machine, through VS Code when the extension runs remotely. */
function openInBrowser(url: string): void {
  const viaVsCode = () => void vscode.env.openExternal(vscode.Uri.parse(url));
  const cmd = vscode.env.remoteName ? undefined : browserCommand(url);
  if (!cmd) return viaVsCode();
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', viaVsCode);
    child.unref();
  } catch {
    viaVsCode();
  }
}

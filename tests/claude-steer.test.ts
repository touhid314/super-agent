import { EventEmitter } from 'node:events';
import * as cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HotAgents } from '../src/core/agents/hot';
import type { RunRequest } from '../src/core/agents/runner';

vi.mock('node:child_process', { spy: true });

const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) c();
  vi.restoreAllMocks();
  await new Promise<void>((r) => setTimeout(r, 50)); // the run logs close
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const dirs: string[] = [];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** A hot Claude Code process that records what is written to it; `send` plays its stream-json output. */
function claude() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-steer-'));
  dirs.push(dir);
  const child = new EventEmitter() as any;
  const written: any[] = [];
  child.pid = 4242;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { on: vi.fn(), end: vi.fn(), writable: true, write: vi.fn((l: string) => written.push(JSON.parse(l))) };
  const killed = vi.fn(() => {
    if (child.exitCode !== null) return;
    child.exitCode = 1;
    child.emit('close', 1);
  });
  vi.spyOn(cp, 'spawn').mockReturnValue(child);
  vi.spyOn(cp, 'execFile').mockImplementation((() => killed()) as any);
  vi.spyOn(process, 'kill').mockImplementation((() => (killed(), true)) as any);
  const send = (m: object) => child.stdout.emit('data', Buffer.from(JSON.stringify(m) + '\n'));
  const req: RunRequest = {
    runId: 'run-1', account: { id: 'c', kind: 'claude', label: 'Claude', home: null, role: 'master', createdAt: 0 },
    cliPath: 'fake', mode: 'write', autonomy: 'full', cwd: dir, prompt: 'render the video',
    logFile: path.join(dir, 'run.log'), timeoutMs: 0, onText: vi.fn(),
  };
  const hot = new HotAgents(dir);
  cleanup.push(() => { killed(); hot.dispose(); });
  return { hot, req, send, written, killed, promise: hot.run(req) };
}

const echo = (text: string) => ({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
const result = (text: string) => ({ type: 'result', subtype: 'success', is_error: false, result: text });

describe('messages sent to a working Claude Code', () => {
  it('go into the running turn instead of stopping the process (and its background work)', async () => {
    const h = claude();
    await flush();
    h.send(echo('render the video'));
    expect(await h.hot.steer('run-1', 'use a black background')).toBe(true);
    expect(h.written.at(-1)).toEqual({ type: 'user', message: { role: 'user', content: 'use a black background' } });
    expect(h.killed).not.toHaveBeenCalled();
    h.send(echo('use a black background'));
    h.send(result('Rendered, with a black background.'));
    expect(await h.promise).toMatchObject({ code: 0, finalText: 'Rendered, with a black background.', cancelled: false });
    expect(h.killed).not.toHaveBeenCalled();
  });

  it('wait for the answer to a message that arrived as the previous answer was ending, keeping both', async () => {
    const h = claude();
    await flush();
    h.send(echo('render the video'));
    await h.hot.steer('run-1', 'also send me the path');
    let settled = false;
    void h.promise.then(() => { settled = true; });
    h.send(result('Rendered.'));
    await flush();
    expect(settled).toBe(false);
    h.send(echo('also send me the path'));
    h.send(result('It is in out/video.mp4.'));
    expect((await h.promise).finalText).toBe('Rendered.\n\nIt is in out/video.mp4.');
  });

  it('do not keep a stale background-task turn that ended before it took in the prompt', async () => {
    const h = claude();
    await flush();
    h.send(result('The earlier render was stopped.'));
    h.send(echo('render the video'));
    h.send(result('Rendered.'));
    expect((await h.promise).finalText).toBe('Rendered.');
  });

  it('are refused once the turn is over (the engine then queues them)', async () => {
    const h = claude();
    await flush();
    h.send(echo('render the video'));
    h.send(result('Rendered.'));
    await h.promise;
    expect(await h.hot.steer('run-1', 'too late')).toBe(false);
  });
});

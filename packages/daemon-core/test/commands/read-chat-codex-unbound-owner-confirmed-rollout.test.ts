import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeNativeHistory } from '../../src/providers/spec/native-history-executor.js';
import { __resetSentPromptRegistry, recordSentPrompt } from '../../src/providers/native-history/sent-prompt-registry.js';
import { __resetTranscriptClaimRegistry } from '../../src/providers/native-history/transcript-claim-registry.js';
import { reconcileNativeTaskCompleteStatus } from '../../src/commands/chat-commands-read-cli.js';
import { __resetUnboundBindProbeThrottleForTest } from '../../src/commands/chat-commands-read-bind.js';
import { handleReadChat, __getProviderSessionPinForTest, __resetProviderSessionPinsForTest } from '../../src/commands/chat-commands.js';
import {
  registerNativeTurnPeek, unregisterNativeTurnPeek, type NativeTurnState,
} from '../../src/shared/native-turn-registry.js';

// Live 2026-12-01: PTY-hosted codex coordinator finished at 15:49/15:50 but read_chat kept the
// frozen 15:46 screen + `generating` until the dashboard's chat_history bound the provider id.
const RUNTIME = 'synthetic-runtime-codex-unbound';
const UUID = '019ea15f-eeee-7133-8347-920def0c7907';
let root: string, workspace: string, source: any, provider: any, spawn: number, writes: ReturnType<typeof vi.fn>;

const NEW_PROMPT = 'SYNTHETIC_NEW_PROMPT please summarise the synthetic repository state';
const SCREEN = [
  { role: 'user', content: 'SYNTHETIC_OLD_PROMPT', kind: 'standard' },
  { role: 'assistant', content: 'SYNTHETIC_OLD_ANSWER', kind: 'standard' },
];

function helpers(screenStatus = 'generating', screenMessages: any[] = SCREEN, registryWorkspace: string | undefined = workspace) {
  const adapter = {
    cliType: 'codex-cli', cliName: 'Codex CLI', workingDir: workspace,
    getStatus: () => ({ status: screenStatus }),
    getScriptParsedStatus: () => ({ status: screenStatus, messages: screenMessages }),
    getRuntimeMetadata: () => ({ runtimeId: RUNTIME, runtimeKey: RUNTIME, spawnedAtMs: spawn, spawnedEnv: {} }),
    getPartialResponse: () => '', isProcessing: () => screenStatus === 'generating', isReady: () => true, updateRuntimeMeta: writes,
  };
  return {
    getCdp: () => null, getProvider: () => provider, getProviderScript: () => null,
    evaluateProviderScript: async () => null, getCliAdapter: () => adapter,
    currentSession: undefined, agentStream: null,
    ctx: { instanceManager: { getInstance: () => null }, sessionRegistry: {
      get: (id: string) => id === RUNTIME ? { sessionId: RUNTIME, providerType: 'codex-cli', transport: 'pty', workspace: registryWorkspace, spawnedAtMs: spawn } : undefined,
      setProviderSessionId: writes,
    } }, historyWriter: { appendNewMessages: () => {} },
  };
}

function writeRollout(final = true) {
  const born = new Date(spawn).toISOString();
  const rec = (role: string, text: string) => ({ type: 'response_item', timestamp: born, payload: { type: 'message', role, content: [{ text }] } });
  const lines: any[] = [
    { type: 'session_meta', payload: { id: UUID, cwd: workspace, timestamp: born } },
    rec('user', 'SYNTHETIC_OLD_PROMPT'), rec('assistant', 'SYNTHETIC_OLD_ANSWER'),
    rec('user', NEW_PROMPT), rec('assistant', 'SYNTHETIC_NEW_FINAL_ANSWER'),
  ];
  if (final) lines.push({ type: 'event_msg', payload: { type: 'task_complete' } });
  const file = path.join(root, `rollout-2026-12-01T15-49-00-${UUID}.jsonl`);
  fs.writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
  fs.utimesSync(file, new Date(), new Date());
}

function read(h: any, args: any = {}) {
  return handleReadChat(h, { agentType: 'codex-cli', targetSessionId: RUNTIME, workspace, tailLimit: 20, ...args });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-codex-unbound-'));
  workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  spawn = Date.now() - 1000; writes = vi.fn();
  source = { source: { kind: 'jsonl', path: root, file_pattern: 'rollout-*.jsonl', session_id_from: 'filename_uuid',
    message_filter: { where: "$.type == 'response_item' && $.payload.type == 'message'" },
    message_map: { role: '$.payload.role', content: '$.payload.content[0].text', timestamp_ms: '$.timestamp' } } };
  provider = { type: 'codex-cli', category: 'cli', nativeHistory: { mode: 'canonical', scripts: { readSession: 'readNativeHistory' } },
    historyBehavior: {}, scripts: { readNativeHistory: (input: any) => executeNativeHistory(source, input) } };
  __resetProviderSessionPinsForTest(); __resetUnboundBindProbeThrottleForTest(); __resetSentPromptRegistry(); __resetTranscriptClaimRegistry();
});
afterEach(() => {
  unregisterNativeTurnPeek(RUNTIME);
  __resetSentPromptRegistry(); __resetTranscriptClaimRegistry();
  fs.rmSync(root, { recursive: true, force: true });
});

const contents = (r: any) => (r.messages as any[]).map(m => m.content);

describe('read_chat for an unbound live codex session (shared owner-confirmed bind)', () => {
  it('binds the owner-confirmed workspace rollout, returns the newer final answer and idle in the SAME call', async () => {
    writeRollout();
    recordSentPrompt(RUNTIME, NEW_PROMPT);
    const result = await read(helpers());
    expect(contents(result)).toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(result.status).toBe('idle');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBe(UUID);
    expect(writes).toHaveBeenCalledWith(RUNTIME, UUID);
  });

  it('binds even when the registry has no workspace for the target (adapter cwd serves, as chat_history falls back)', async () => {
    writeRollout();
    recordSentPrompt(RUNTIME, NEW_PROMPT);
    const result = await read(helpers('generating', SCREEN, undefined), { workspace: undefined });
    expect(contents(result)).toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBe(UUID);
  });

  it('ignores a rollout the owner did not confirm (no recorded input for this instance)', async () => {
    writeRollout();
    const result = await read(helpers('idle'));
    expect(contents(result)).not.toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBeUndefined();
  });

  it('does not bind a rollout confirmed only by ANOTHER session\'s input', async () => {
    writeRollout();
    recordSentPrompt('synthetic-other-instance', NEW_PROMPT);
    const result = await read(helpers('idle'));
    expect(contents(result)).not.toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBeUndefined();
  });

  it('never trusts a confirmed rollout that belongs to another workspace', async () => {
    writeRollout();
    recordSentPrompt(RUNTIME, NEW_PROMPT);
    const foreign = path.join(root, 'foreign'); fs.mkdirSync(foreign);
    const file = fs.readdirSync(root).find(f => f.startsWith('rollout-'))!;
    const p = path.join(root, file);
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(JSON.stringify(workspace).slice(1, -1), JSON.stringify(foreign).slice(1, -1)));
    const result = await read(helpers('idle'));
    expect(contents(result)).not.toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBeUndefined();
  });

  it('throttles the unbound probe: one extra native scan per 15s window, not per poll', async () => {
    writeRollout();                                         // never owner-confirmed here
    const spy = vi.spyOn(provider.scripts, 'readNativeHistory');
    const now = vi.spyOn(Date, 'now');
    const t0 = Date.now();
    const callsFor = async (t: number) => {
      now.mockReturnValue(t);
      const before = spy.mock.calls.length;
      await read(helpers('idle'));
      return spy.mock.calls.length - before;
    };
    const first = await callsFor(t0);
    const inside = await callsFor(t0 + 5_000);
    const after = await callsFor(t0 + 16_000);
    now.mockRestore();
    expect(first).toBeGreaterThan(inside);                  // probe skipped inside the window
    expect(after).toBe(first);                              // and re-armed after it
    expect(__getProviderSessionPinForTest(RUNTIME)).toBeUndefined();
  });

  it('stops probing once bound (no rescan on later reads)', async () => {
    writeRollout();
    recordSentPrompt(RUNTIME, NEW_PROMPT);
    await read(helpers());
    expect(__getProviderSessionPinForTest(RUNTIME)).toBe(UUID);
    const spy = vi.spyOn(provider.scripts, 'readNativeHistory');
    const again = await read(helpers('idle'));
    expect(contents(again)).toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('reconcileNativeTaskCompleteStatus (task_complete vs stuck screen generating)', () => {
  const run = (state: NativeTurnState, messages: any[], status = 'generating', modal: any = null) => {
    registerNativeTurnPeek(RUNTIME, () => state, () => undefined);
    const selection: any = { status, messages, messageSource: {} };
    reconcileNativeTaskCompleteStatus(selection, { providerType: 'codex-cli', activeModal: modal, returnedMessages: messages } as any, RUNTIME);
    return selection;
  };
  it('flips a stuck generating screen to idle once the rollout shows task_complete', () => {
    const sel = run('closed', SCREEN);
    expect(sel.status).toBe('idle');
    expect(sel.messageSource.statusReconciled).toEqual({ from: 'generating', to: 'idle', reason: 'native_task_complete' });
  });
  it('keeps generating while the turn is open, unknown, awaiting approval, or the tail is a fresh user prompt', () => {
    const fresh = [...SCREEN, { role: 'user', content: 'SYNTHETIC_JUST_SENT', kind: 'standard' }];
    expect(run('open', SCREEN).status).toBe('generating');
    expect(run('unknown', SCREEN).status).toBe('generating');
    expect(run('closed', fresh).status).toBe('generating');
    expect(run('closed', SCREEN, 'generating', { buttons: ['Yes'] }).status).toBe('generating');
  });
});

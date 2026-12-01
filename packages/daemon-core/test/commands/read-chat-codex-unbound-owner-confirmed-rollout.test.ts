import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeNativeHistory } from '../../src/providers/spec/native-history-executor.js';
import { __resetSentPromptRegistry } from '../../src/providers/native-history/sent-prompt-registry.js';
import { __resetTranscriptClaimRegistry } from '../../src/providers/native-history/transcript-claim-registry.js';
import { reconcileNativeTaskCompleteStatus } from '../../src/commands/chat-commands-read-cli.js';
import { handleReadChat, __getProviderSessionPinForTest, __resetProviderSessionPinsForTest } from '../../src/commands/chat-commands.js';
import {
  registerNativeTurnPeek, unregisterNativeTurnPeek, type NativeTurnState,
} from '../../src/shared/native-turn-registry.js';

// Live 2026-12-01: PTY-hosted codex coordinator finished at 15:49/15:50 but read_chat kept the
// frozen 15:46 screen + `generating` until the dashboard's chat_history bound the provider id.
const RUNTIME = 'synthetic-runtime-codex-unbound';
const UUID = '019ea15f-eeee-7133-8347-920def0c7907';
let root: string, workspace: string, source: any, provider: any, spawn: number, writes: ReturnType<typeof vi.fn>;

const SCREEN = [
  { role: 'user', content: 'SYNTHETIC_OLD_PROMPT', kind: 'standard' },
  { role: 'assistant', content: 'SYNTHETIC_OLD_ANSWER', kind: 'standard' },
];

function helpers(screenStatus = 'generating', screenMessages: any[] = SCREEN) {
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
      get: (id: string) => id === RUNTIME ? { sessionId: RUNTIME, providerType: 'codex-cli', transport: 'pty', workspace, spawnedAtMs: spawn } : undefined,
      setProviderSessionId: writes,
    } }, historyWriter: { appendNewMessages: () => {} },
  };
}

function writeRollout(final = true) {
  const born = new Date(spawn - 3600_000).toISOString();
  const rec = (role: string, text: string) => ({ type: 'response_item', timestamp: born, payload: { type: 'message', role, content: [{ text }] } });
  const lines: any[] = [
    { type: 'session_meta', payload: { id: UUID, cwd: workspace, timestamp: born } },
    rec('user', 'SYNTHETIC_OLD_PROMPT'), rec('assistant', 'SYNTHETIC_OLD_ANSWER'),
    rec('user', 'SYNTHETIC_NEW_PROMPT'), rec('assistant', 'SYNTHETIC_NEW_FINAL_ANSWER'),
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
  __resetProviderSessionPinsForTest(); __resetSentPromptRegistry(); __resetTranscriptClaimRegistry();
});
afterEach(() => {
  unregisterNativeTurnPeek(RUNTIME);
  __resetSentPromptRegistry(); __resetTranscriptClaimRegistry();
  fs.rmSync(root, { recursive: true, force: true });
});

const contents = (r: any) => (r.messages as any[]).map(m => m.content);

describe('read_chat for an unbound live codex session', () => {
  it('keeps the owner-confirmed rollout (newer final answer), reports idle and pins the id', async () => {
    writeRollout();
    registerNativeTurnPeek(RUNTIME, () => 'closed' as NativeTurnState, () => UUID);
    const result = await read(helpers());
    expect(contents(result)).toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(result.status).toBe('idle');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBe(UUID);
  });

  it('ignores a rollout the owner did not confirm (no id from the turn hold)', async () => {
    writeRollout();
    const result = await read(helpers('idle'));
    expect(contents(result)).not.toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBeUndefined();
  });

  it('never trusts a confirmed id whose rollout belongs to another workspace', async () => {
    writeRollout();
    const foreign = path.join(root, 'foreign'); fs.mkdirSync(foreign);
    const file = fs.readdirSync(root).find(f => f.startsWith('rollout-'))!;
    const p = path.join(root, file);
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(JSON.stringify(workspace).slice(1, -1), JSON.stringify(foreign).slice(1, -1)));
    registerNativeTurnPeek(RUNTIME, () => 'closed' as NativeTurnState, () => UUID);
    const result = await read(helpers('idle'));
    expect(contents(result)).not.toContain('SYNTHETIC_NEW_FINAL_ANSWER');
    expect(__getProviderSessionPinForTest(RUNTIME)).toBeUndefined();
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

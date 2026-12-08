/**
 * Assistant-mode parity gate (docs/design/2026-10-07-assistant-layer.md §4.4):
 * `adhdev mcp --assistant` advertises exactly `ASSISTANT_TOOLS`
 * (@adhdev/mesh-shared), in order, every tool annotated, the write annotations
 * matching `ASSISTANT_WRITE_TOOLS`, and each tool calling
 * `ASSISTANT_TOOL_VERBS[tool]` with the caller's `assistantSessionId`.
 *
 * Mirrors worker-tools-parity.test.ts. Imports only mcp-server src and the
 * built @adhdev/mesh-shared dist — no daemon-core dist dependency.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ASSISTANT_SESSION_ID_ARG,
  ASSISTANT_SESSION_ID_ENV,
  ASSISTANT_TOOLS,
  ASSISTANT_TOOL_VERBS,
  ASSISTANT_VERB,
  ASSISTANT_WRITE_TOOLS,
  CANONICAL_MESH_TOOL_NAMES,
  WORKER_TOOLS,
} from '@adhdev/mesh-shared';

import {
  ALL_ASSISTANT_TOOL_SCHEMAS,
  callAssistantTool,
  readAssistantSessionIdFromEnv,
  resolveAssistantModeTools,
} from '../src/tools/assistant-tools.js';
import { handleAssistantToolCall } from '../src/assistant-server.js';
import { McpCliArgsError, parseArgs } from '../src/cli-args.js';
import { buildMcpHelpText } from '../src/help.js';

const EMPTY_ENV = {} as NodeJS.ProcessEnv;

/** Minimal valid arguments per tool, so the arg gate passes and the verb is reached. */
const MINIMAL_ARGS: Record<string, Record<string, unknown>> = {
  driver_list: {},
  driver_describe: { type: 'browser' },
  projects: {},
  environment: {},
  assistant_action: { authorization: 'cap', meshId: 'm', targetSessionId: 's', action: 'approve', button: 'Accept' },
  project_watch: { project: 'adhdev', action: 'list' },
  project_status: { project: 'adhdev' },
  workspace_check: { project: 'adhdev' },
  project_send: { project: 'adhdev', message: 'run the tests' },
  project_read: { project: 'adhdev' },
  project_add: { path: '/tmp/repo' },
  project_bootstrap: { action: 'status', requestId: 'fixture-request' },
  project_attach_remote: { project: 'adhdev', targetDaemonId: 'daemon_mach_target1' },
  discover_repos: {},
  memory: { action: 'add', target: 'user', text: 'reports in one line' },
  memory_search: { query: 'pull request size' },
  skill_view: { name: 'list' },
  skill_manage: { action: 'archive', name: 'old-skill' },
  project_note: { project: 'adhdev', action: 'record', text: 'oss commits in English' },
  launch_defaults: {},
  launch_defaults_set: { action: 'set', role: 'assistant', expectedRevision: 1, provider: 'claude-cli' },
  artifact_list: { project: 'adhdev' },
  artifact_read: { project: 'adhdev', artifact_id: 'art_0123456789abcdef' },
  decision_answer: { project: 'adhdev', itemId: 'dec_1', optionId: 'a', interpretedFrom: 'budget temp' },
  decision_request: { project: 'adhdev', question: 'Which database?', options: ['postgres', 'sqlite'] },
  session_control: { project: 'adhdev', role: 'coordinator', action: 'restart', interpretedFrom: 'restart the blog coordinator' },
  file_transfer: { project: 'adhdev', action: 'status' },
  project_move_host: { project: 'adhdev', op: 'status' },
  approval_policy: { action: 'get' },
  schedule: { action: 'list' },
  staged: { action: 'list' },
  remote_assistant: { action: 'get' },
  github_status: { project: 'adhdev', what: 'ci' },
};

function fakeTransport(reply: (type: string, args: Record<string, unknown>) => any = () => ({ success: true })) {
  const calls: Array<{ type: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    async command(type: string, args: Record<string, unknown> = {}) {
      calls.push({ type, args });
      return type === ASSISTANT_VERB.executionState ? { success: true, executionEnabled: true, executionAvailable: true } : reply(type, args);
    },
  };
}

// ─── Published list ────────────────────────────────────────────────────────

test('ListTools in --assistant mode equals ASSISTANT_TOOLS, in tuple order, every entry annotated', () => {
  const tools = resolveAssistantModeTools();
  assert.deepEqual(tools.map(t => t.name), [...ASSISTANT_TOOLS]);
  for (const tool of tools) {
    assert.ok(tool.annotations, `${tool.name} must carry behavior annotations`);
    assert.equal(tool.inputSchema.type, 'object');
    for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.${key}`);
    }
  }
});

test('write annotations match ASSISTANT_WRITE_TOOLS exactly; every other assistant tool is read-only', () => {
  const tools = resolveAssistantModeTools();
  const writes = tools.filter(t => !t.annotations.readOnlyHint).map(t => t.name).sort();
  assert.deepEqual(writes, [...ASSISTANT_WRITE_TOOLS].sort());
});

test('assistant shares only driver discovery and read-only artifact tools with mesh and worker tools', () => {
  const others = new Set<string>([...CANONICAL_MESH_TOOL_NAMES, ...WORKER_TOOLS]);
  assert.deepEqual(ASSISTANT_TOOLS.filter(name => others.has(name)).sort(), ['artifact_list', 'artifact_read', 'driver_describe', 'driver_list']);
  assert.equal(ASSISTANT_TOOLS.some(name => (name as string) === 'driver_invoke'), false);
  assert.equal(ASSISTANT_TOOLS.some(name => (name as string) === 'artifact_register'), false);
});

// ─── Startup assertion ─────────────────────────────────────────────────────

test('a schema that is not in ASSISTANT_TOOLS fails the startup assertion', () => {
  const bogus = { ...ALL_ASSISTANT_TOOL_SCHEMAS[0], name: 'bogus_assistant_tool' };
  assert.throws(
    () => resolveAssistantModeTools([...ALL_ASSISTANT_TOOL_SCHEMAS, bogus]),
    /schema not in ASSISTANT_TOOLS \[bogus_assistant_tool\]/,
  );
});

test('an ASSISTANT_TOOLS entry with no schema fails the startup assertion', () => {
  const withoutMemory = ALL_ASSISTANT_TOOL_SCHEMAS.filter(t => t.name !== 'memory');
  assert.throws(() => resolveAssistantModeTools(withoutMemory), /missing schema for \[memory\]/);
});

test('a duplicated schema fails the startup assertion', () => {
  assert.throws(
    () => resolveAssistantModeTools([...ALL_ASSISTANT_TOOL_SCHEMAS, ALL_ASSISTANT_TOOL_SCHEMAS[2]]),
    /defined twice/,
  );
});

// ─── Verb + session id forwarding ──────────────────────────────────────────

test('each tool calls ASSISTANT_TOOL_VERBS[tool] and forwards assistantSessionId', async () => {
  const tools = resolveAssistantModeTools();
  assert.deepEqual(Object.keys(MINIMAL_ARGS).sort(), [...ASSISTANT_TOOLS].sort(), 'fixture covers every tool');
  for (const name of ASSISTANT_TOOLS) {
    const transport = fakeTransport();
    const res = await handleAssistantToolCall(transport, tools, 'sess-assistant-1', name, MINIMAL_ARGS[name]);
    assert.equal(res.isError, undefined, `${name}: ${res.content[0]?.text}`);
    const toolCall = transport.calls.find(c => c.type === ASSISTANT_TOOL_VERBS[name]);
    assert.ok(toolCall, `${name} made no daemon call`);
    assert.equal(toolCall.type, ASSISTANT_TOOL_VERBS[name], `${name} must call its verb`);
    assert.equal(toolCall.args[ASSISTANT_SESSION_ID_ARG], 'sess-assistant-1', `${name} must forward the session id`);
    for (const [key, value] of Object.entries(MINIMAL_ARGS[name])) {
      assert.deepEqual(toolCall.args[key], value, `${name} passes ${key} through`);
    }
  }
});

test('assistantSessionId is omitted when the env var is absent, and a tool argument cannot set it', async () => {
  const tools = resolveAssistantModeTools();
  const transport = fakeTransport();
  await handleAssistantToolCall(transport, tools, undefined, 'projects', {});
  assert.equal(Object.prototype.hasOwnProperty.call(transport.calls[0].args, ASSISTANT_SESSION_ID_ARG), false);

  const forged = fakeTransport();
  const res = await handleAssistantToolCall(forged, tools, 'sess-real', 'projects', { [ASSISTANT_SESSION_ID_ARG]: 'sess-forged' });
  assert.equal(res.isError, true, 'undeclared assistantSessionId argument is rejected');
  assert.equal(forged.calls.length, 0);
});

test('readAssistantSessionIdFromEnv reads ADHDEV_ASSISTANT_SESSION_ID (trimmed, blank → undefined)', () => {
  assert.equal(ASSISTANT_SESSION_ID_ENV, 'ADHDEV_ASSISTANT_SESSION_ID');
  assert.equal(readAssistantSessionIdFromEnv({ [ASSISTANT_SESSION_ID_ENV]: '  sess-9 ' } as NodeJS.ProcessEnv), 'sess-9');
  assert.equal(readAssistantSessionIdFromEnv({ [ASSISTANT_SESSION_ID_ENV]: '   ' } as NodeJS.ProcessEnv), undefined);
  assert.equal(readAssistantSessionIdFromEnv(EMPTY_ENV), undefined);
});

test('argument gate: unknown key, bad enum value and missing required key never reach the daemon', async () => {
  const tools = resolveAssistantModeTools();
  for (const [name, args, pattern] of [
    ['memory', { action: 'add', target: 'user', txt: 'x' }, /Unknown parameter/],
    ['memory', { action: 'delete', target: 'user' }, /Invalid value for "action"/],
    ['project_send', { project: 'adhdev' }, /Missing required parameter.*"message"/],
    ['nonexistent_tool', {}, /Unknown tool/],
  ] as const) {
    const transport = fakeTransport();
    const res = await handleAssistantToolCall(transport, tools, 'sess', name, args as Record<string, unknown>);
    assert.equal(res.isError, true, name);
    assert.match(res.content[0].text, pattern);
    assert.equal(transport.calls.length, 0, `${name} must not reach the daemon`);
  }
});

test('project_send accepts the daemon\'s supplement and messageId and passes them through unchanged', async () => {
  const tools = resolveAssistantModeTools();
  const send = tools.find(t => t.name === 'project_send')!;
  for (const key of ['supplement', 'messageId'] as const) {
    assert.equal((send.inputSchema.properties[key] as { type?: string })?.type, 'string', `project_send.${key} is declared`);
  }
  assert.deepEqual(send.inputSchema.required, ['project', 'message'], 'supplement and messageId stay optional');
  assert.match(send.description, /duplicate/, 'the description documents the duplicate status');
  const args = { project: 'adhdev', message: '테스트 돌려줘', supplement: 'Context: CI was red yesterday.', messageId: 'turn3-1' };
  const transport = fakeTransport();
  const res = await handleAssistantToolCall(transport, tools, 'sess', 'project_send', args);
  assert.equal(res.isError, undefined, res.content[0]?.text);
  const call = transport.calls[0];
  assert.equal(call.type, ASSISTANT_TOOL_VERBS.project_send);
  for (const [key, value] of Object.entries(args)) assert.deepEqual(call.args[key], value, `passes ${key} through`);
});

test('a daemon refusal (or an unknown verb) is returned as an error with the daemon payload', async () => {
  const tools = resolveAssistantModeTools();
  const transport = fakeTransport((type) => type === ASSISTANT_VERB.projects
    ? { success: false, error: 'Unknown command: assistant_projects' }
    : { success: false });
  const res = await handleAssistantToolCall(transport, tools, 'sess', 'projects', {});
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Unknown command: assistant_projects/);
});

// ─── MCP-only relay attachment ─────────────────────────────────────────────

test('pending relays are attached as assistantEvents to a JSON tool response', async () => {
  const tools = resolveAssistantModeTools();
  const events = [{ project: 'adhdev', text: 'tests green' }];
  const transport = fakeTransport((type) => type === ASSISTANT_VERB.pendingRelays
    ? { success: true, assistantEvents: events }
    : { success: true, result: 'applied' });
  const res = await handleAssistantToolCall(transport, tools, 'sess-1', 'memory', MINIMAL_ARGS.memory);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.result, 'applied');
  assert.deepEqual(body.assistantEvents, events);
  const pull = transport.calls.find(c => c.type === ASSISTANT_VERB.pendingRelays);
  assert.equal(pull?.args[ASSISTANT_SESSION_ID_ARG], 'sess-1');
});

test('a failed relay pull (older daemon) attaches nothing and does not fail the tool', async () => {
  const tools = resolveAssistantModeTools();
  const transport = fakeTransport((type) => {
    if (type === ASSISTANT_VERB.pendingRelays) throw new Error('Unknown command: assistant_pending_relays');
    return { success: true, result: 'ok' };
  });
  const res = await handleAssistantToolCall(transport, tools, 'sess', 'skill_view', MINIMAL_ARGS.skill_view);
  assert.equal(res.isError, undefined);
  assert.deepEqual(JSON.parse(res.content[0].text), { success: true, result: 'ok' });
});

// ─── CLI flag ──────────────────────────────────────────────────────────────

test('--assistant selects assistant mode and drops an env-inherited meshId', () => {
  const parsed = parseArgs(['node', 'idx', '--mode', 'ipc', '--assistant'], { ADHDEV_MESH_ID: 'mesh_abc' } as NodeJS.ProcessEnv);
  assert.equal(parsed.assistant, true);
  assert.equal(parsed.mode, 'ipc');
  assert.equal(parsed.meshId, undefined);
  assert.equal(parsed.worker, undefined);
});

test('--worker wins over --assistant', () => {
  const parsed = parseArgs(['node', 'idx', '--assistant', '--worker'], EMPTY_ENV);
  assert.equal(parsed.worker, true);
  assert.equal(parsed.assistant, undefined);
});

test('--assistant with --repo-mesh is refused (index.ts exits 1)', () => {
  assert.throws(() => parseArgs(['node', 'idx', '--assistant', '--repo-mesh', 'mesh_abc'], EMPTY_ENV), McpCliArgsError);
  assert.throws(() => parseArgs(['node', 'idx', '--repo-mesh=mesh_abc', '--assistant'], EMPTY_ENV), /--assistant cannot be combined with --repo-mesh/);
});

test('help text lists the assistant tools from the contract tuple', () => {
  const line = buildMcpHelpText().split('\n').find(l => l.startsWith('Assistant tools:'));
  assert.ok(line, 'help text must carry an Assistant tools line');
  assert.equal(line!.replace(/^Assistant tools:\s*/, ''), ASSISTANT_TOOLS.join(', '));
});

// ─── Owner-decision tools (structured missions §6.3, §5.2) ─────────────────

test('decision_answer / decision_request are assistant-only: not in the coordinator or worker tool sets', () => {
  const others = new Set<string>([...CANONICAL_MESH_TOOL_NAMES, ...WORKER_TOOLS]);
  for (const name of ['decision_answer', 'decision_request']) {
    assert.ok((ASSISTANT_TOOLS as readonly string[]).includes(name), `${name} is an assistant tool`);
    assert.equal(others.has(name), false, `${name} must not be in the coordinator or worker sets`);
  }
  assert.equal(ASSISTANT_TOOL_VERBS.decision_answer, 'assistant_decision_answer');
  assert.equal(ASSISTANT_TOOL_VERBS.decision_request, 'assistant_decision_request');
  const writes = new Set<string>(ASSISTANT_WRITE_TOOLS);
  assert.ok(writes.has('decision_answer') && writes.has('decision_request'));
});

test('decision_answer: batch answers pass through whole, the assistant session credential rides along, interpretedFrom is in the schema', async () => {
  const tools = resolveAssistantModeTools();
  const schema = tools.find(t => t.name === 'decision_answer')!.inputSchema as any;
  assert.deepEqual(schema.required, ['project']);
  assert.deepEqual(schema.properties.answers.items.required, ['itemId', 'interpretedFrom']);
  assert.equal(schema.properties.answers.maxItems, 10);
  assert.ok(schema.properties.interpretedFrom && schema.properties.undo);

  const previous = process.env.ADHDEV_MCP_SESSION_CREDENTIAL;
  process.env.ADHDEV_MCP_SESSION_CREDENTIAL = 'mcp_sess_unit_test_credential';
  try {
    const transport = fakeTransport(() => ({ success: true, lines: ['✓ [dec_1] …', '✓ [dec_2] …'] }));
    const answers = [
      { itemId: 'dec_1', optionId: 'a', interpretedFrom: 'budget temp, npmrc as is' },
      { itemId: 'dec_2', optionId: 'a', interpretedFrom: 'budget temp, npmrc as is' },
    ];
    const res = await handleAssistantToolCall(transport, tools, 'sess-assistant-1', 'decision_answer', { project: 'adhdev', answers });
    assert.equal(res.isError, undefined);
    const call = transport.calls.find(c => c.type === 'assistant_decision_answer')!;
    assert.deepEqual(call.args.answers, answers);
    assert.equal(call.args.mcpSessionCredential, 'mcp_sess_unit_test_credential');
    assert.equal(call.args[ASSISTANT_SESSION_ID_ARG], 'sess-assistant-1');
    // a daemon refusal (e.g. no owner utterance) is surfaced as an error, not swallowed
    const refused = await handleAssistantToolCall(fakeTransport(() => ({ success: false, code: 'no_owner_utterance' })), tools, 'sess-assistant-1', 'decision_answer', { project: 'adhdev', answers });
    assert.equal(refused.isError, true);
    // unknown arguments are rejected up front
    const bad = await handleAssistantToolCall(fakeTransport(), tools, 'sess-assistant-1', 'decision_answer', { project: 'adhdev', answers, via: 'dashboard' });
    assert.equal(bad.isError, true);
  } finally {
    if (previous === undefined) delete process.env.ADHDEV_MCP_SESSION_CREDENTIAL;
    else process.env.ADHDEV_MCP_SESSION_CREDENTIAL = previous;
  }
});

test('project_send declares owner-upload attachments and always sends the env session credential', async () => {
  const tools = resolveAssistantModeTools();
  const send = tools.find(t => t.name === 'project_send')!;
  const att = send.inputSchema.properties.attachments as { type?: string; maxItems?: number; items?: { type?: string } };
  assert.equal(att?.type, 'array');
  assert.equal(att?.items?.type, 'string');
  assert.equal(att?.maxItems, 5);
  assert.deepEqual(send.inputSchema.required, ['project', 'message'], 'attachments stay optional');
  const prev = process.env.ADHDEV_MCP_SESSION_CREDENTIAL;
  process.env.ADHDEV_MCP_SESSION_CREDENTIAL = 'cred-xyz';
  try {
    const plain = fakeTransport();
    await callAssistantTool(plain, 'project_send', { project: 'adhdev', message: 'hi', mcpSessionCredential: 'forged' }, 'sess');
    assert.equal(plain.calls[0].args.mcpSessionCredential, 'cred-xyz', 'a text-only send still carries the env credential');
    assert.equal(plain.calls[0].args.assistantSessionId, 'sess');
    const empty = fakeTransport();
    await callAssistantTool(empty, 'project_send', { project: 'adhdev', message: 'hi', attachments: [] }, 'sess');
    assert.equal(empty.calls[0].args.mcpSessionCredential, 'cred-xyz', 'an empty attachment list still carries the env credential');
    const withImages = fakeTransport();
    const res = await handleAssistantToolCall(withImages, tools, 'sess', 'project_send', { project: 'adhdev', message: 'hi', messageId: 'm1', attachments: ['art_a'] });
    assert.equal(res.isError, undefined, res.content[0]?.text);
    assert.equal(withImages.calls[0].args.mcpSessionCredential, 'cred-xyz');
    assert.deepEqual(withImages.calls[0].args.attachments, ['art_a']);
    const bad = await handleAssistantToolCall(fakeTransport(), tools, 'sess', 'project_send', { project: 'adhdev', message: 'hi', attachments: ['a'], extra: 1 });
    assert.equal(bad.isError, true, 'unknown keys are still refused');
    delete process.env.ADHDEV_MCP_SESSION_CREDENTIAL;
    const missing = fakeTransport();
    await callAssistantTool(missing, 'project_send', { project: 'adhdev', message: 'hi', mcpSessionCredential: 'forged' }, 'sess');
    assert.equal(missing.calls[0].args.mcpSessionCredential, undefined, 'a missing env credential does not keep a forged argument');
  } finally {
    if (prev === undefined) delete process.env.ADHDEV_MCP_SESSION_CREDENTIAL; else process.env.ADHDEV_MCP_SESSION_CREDENTIAL = prev;
  }
});

test('session_control: assistant-only write tool; the session credential rides along; schema pins role/action', async () => {
  const others = new Set<string>([...CANONICAL_MESH_TOOL_NAMES, ...WORKER_TOOLS]);
  assert.equal(others.has('session_control'), false);
  assert.equal(ASSISTANT_TOOL_VERBS.session_control, 'assistant_session_control');
  assert.ok(new Set<string>(ASSISTANT_WRITE_TOOLS).has('session_control'));
  const tool = resolveAssistantModeTools().find(t => t.name === 'session_control')!;
  assert.deepEqual((tool.inputSchema as any).required, ['project', 'role', 'action']);
  assert.deepEqual((tool.inputSchema as any).properties.role.enum, ['coordinator', 'worker', 'assistant']);
  assert.deepEqual((tool.inputSchema as any).properties.action.enum, ['status', 'stop', 'restart', 'switch_provider']);
  assert.equal(tool.annotations.readOnlyHint, false);
  const calls: Array<{ verb: string; args: any }> = [];
  const prev = process.env.ADHDEV_MCP_SESSION_CREDENTIAL;
  process.env.ADHDEV_MCP_SESSION_CREDENTIAL = 'cred-1';
  try {
    await callAssistantTool({ command: async (verb: string, args: any) => { calls.push({ verb, args }); return { success: true }; } } as any,
      'session_control', { project: 'adhdev', role: 'worker', action: 'stop', sessionId: 'w1', interpretedFrom: 'stop w1' }, 'asst-1');
  } finally {
    if (prev === undefined) delete process.env.ADHDEV_MCP_SESSION_CREDENTIAL; else process.env.ADHDEV_MCP_SESSION_CREDENTIAL = prev;
  }
  assert.equal(calls[0]!.verb, 'assistant_session_control');
  assert.equal(calls[0]!.args.assistantSessionId, 'asst-1');
  assert.equal(calls[0]!.args.mcpSessionCredential, 'cred-1');
});

test('owner-words tools (staged, remote_assistant): write tools, credentialed, schemas pin the action shapes', async () => {
  const tools = resolveAssistantModeTools();
  const staged = tools.find(t => t.name === 'staged')!;
  const remote = tools.find(t => t.name === 'remote_assistant')!;
  assert.equal(ASSISTANT_TOOL_VERBS.staged, 'assistant_staged');
  assert.equal(ASSISTANT_TOOL_VERBS.remote_assistant, 'assistant_remote_assistant');
  for (const t of [staged, remote]) assert.equal(t.annotations.readOnlyHint, false);
  assert.deepEqual((staged.inputSchema as any).properties.action.enum, ['list', 'resolve']);
  assert.deepEqual((staged.inputSchema as any).properties.decision.enum, ['approve', 'reject']);
  assert.ok((staged.inputSchema as any).properties.interpretedFrom);
  assert.deepEqual((remote.inputSchema as any).properties.action.enum, ['get', 'set_owner_tools', 'set_server_access']);
  assert.ok((remote.inputSchema as any).properties.interpretedFrom);
  // project_send / approval_policy carry the owner-turn quote and the delivery mode
  const send = tools.find(t => t.name === 'project_send')!;
  assert.deepEqual((send.inputSchema as any).properties.mode.enum, ['queue', 'interrupt', 'steer']);
  assert.ok((send.inputSchema as any).properties.interpretedFrom);
  assert.ok((tools.find(t => t.name === 'approval_policy')!.inputSchema as any).properties.interpretedFrom);
  const calls: Array<{ verb: string; args: any }> = [];
  const prev = process.env.ADHDEV_MCP_SESSION_CREDENTIAL;
  process.env.ADHDEV_MCP_SESSION_CREDENTIAL = 'cred-2';
  try {
    const transport = { command: async (verb: string, args: any) => { calls.push({ verb, args }); return { success: true }; } } as any;
    await callAssistantTool(transport, 'staged', { action: 'list', mcpSessionCredential: 'forged' }, 'asst-1');
    await callAssistantTool(transport, 'remote_assistant', { action: 'get' }, 'asst-1');
  } finally {
    if (prev === undefined) delete process.env.ADHDEV_MCP_SESSION_CREDENTIAL; else process.env.ADHDEV_MCP_SESSION_CREDENTIAL = prev;
  }
  assert.deepEqual(calls.map(c => c.verb), ['assistant_staged', 'assistant_remote_assistant']);
  for (const c of calls) {
    assert.equal(c.args.mcpSessionCredential, 'cred-2');
    assert.equal(c.args.assistantSessionId, 'asst-1');
  }
});

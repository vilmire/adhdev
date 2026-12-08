/**
 * Assistant-mode tools — what `adhdev mcp --assistant` publishes.
 *
 * Design SoT: docs/design/2026-10-07-assistant-layer.md §4.4 (tool table),
 * §4.5 (mcp-server, MCP-only assistant).
 *
 * The tool NAMES, the daemon verb each one calls and the schemas (name,
 * description, inputSchema) come from @adhdev/mesh-shared (`ASSISTANT_TOOLS`,
 * `ASSISTANT_TOOL_VERBS`, `assistant-tool-schemas.ts`), the same contract
 * arrangement `WORKER_TOOLS` uses; `resolveAssistantModeTools()` refuses to
 * start when the schemas and the tuple disagree.
 *
 * Every tool is a thin pass-through: the daemon verb does the validation,
 * project resolution, staging and the `{project, meshId, result}` wrapping
 * (§4.4). This server only rejects unknown/mistyped arguments up front and
 * stamps the caller's `assistantSessionId` (from `ADHDEV_ASSISTANT_SESSION_ID`)
 * onto every call. That id is routing/ownership only, never an auth gate.
 *
 * Owner Inbox ratification is dashboard-only. assistant_action consumes only
 * a daemon-issued owner-chat capability and requires enforced execution.
 */

import {
  ALL_ASSISTANT_TOOL_SCHEMAS as ALL_SHARED_ASSISTANT_TOOL_SCHEMAS,
  ASSISTANT_SESSION_ID_ARG,
  ASSISTANT_SESSION_ID_ENV,
  ASSISTANT_TOOLS,
  ASSISTANT_TOOL_VERBS,
  ASSISTANT_VERB,
  isAssistantTool,
  type AssistantTool,
  type AssistantToolSchema,
} from '@adhdev/mesh-shared';

import type { CommandTransport } from '../transports/mode.js';
import { annotateAll, type ToolBehaviorAnnotations } from './tool-annotations.js';

/** Read once at startup. Absent for an MCP-only assistant (e.g. Claude Desktop). */
export function readAssistantSessionIdFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[ASSISTANT_SESSION_ID_ENV];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || undefined;
}

/**
 * Every assistant schema, in no particular order — the tuple decides the order.
 * The definitions are pure data in @adhdev/mesh-shared (`assistant-tool-schemas.ts`),
 * shared with the remote `/mcp` relay; the annotations published by THIS server
 * stay in tool-annotations.ts (assistant-tools-parity.test.ts pins both).
 */
export const ALL_ASSISTANT_TOOL_SCHEMAS: readonly AssistantToolSchema[] = ALL_SHARED_ASSISTANT_TOOL_SCHEMAS;

export type AssistantModeTool = AssistantToolSchema & { annotations: ToolBehaviorAnnotations };

/** Annotated assistant tools (for registry-wide annotation coverage tests). */
export const ALL_ASSISTANT_TOOLS: readonly AssistantModeTool[] = annotateAll(ALL_ASSISTANT_TOOL_SCHEMAS);

/**
 * The published assistant-mode list: `ASSISTANT_TOOLS` order, every entry
 * annotated. Throws at startup when a tuple entry has no schema, a schema is
 * not in the tuple, or a schema is defined twice.
 */
export function resolveAssistantModeTools(
  candidates: readonly AssistantToolSchema[] = ALL_ASSISTANT_TOOL_SCHEMAS,
): AssistantModeTool[] {
  const byName = new Map<string, AssistantToolSchema>();
  for (const tool of candidates) {
    if (byName.has(tool.name)) throw new Error(`assistant mode: tool '${tool.name}' is defined twice`);
    byName.set(tool.name, tool);
  }
  const missingSchema = ASSISTANT_TOOLS.filter(name => !byName.has(name));
  const unlisted = [...byName.keys()].filter(name => !isAssistantTool(name));
  if (missingSchema.length || unlisted.length) {
    throw new Error(
      'assistant mode: tool schemas and ASSISTANT_TOOLS (@adhdev/mesh-shared) disagree — '
        + `missing schema for [${missingSchema.join(', ')}]; schema not in ASSISTANT_TOOLS [${unlisted.join(', ')}]`,
    );
  }
  return annotateAll(ASSISTANT_TOOLS.map(name => byName.get(name)!));
}

/**
 * Call the daemon verb behind one assistant tool. Arguments pass through
 * unchanged (the schemas already use the daemon's key names); the caller's
 * session id is stamped last so a tool argument can never override it.
 */
export async function callAssistantTool(
  transport: Pick<CommandTransport, 'command'>,
  tool: AssistantTool,
  args: Record<string, unknown>,
  assistantSessionId: string | undefined,
): Promise<{ text: string; isError?: boolean }> {
  if (tool === 'assistant_action' && !(await availableAssistantTools(transport, assistantSessionId)).some(t => t.name === tool)) {
    return { text: JSON.stringify({ success: false, code: 'assistant_execution_unavailable' }), isError: true };
  }
  const verb = ASSISTANT_TOOL_VERBS[tool];
  const wantsSessionCredential = verb === ASSISTANT_VERB.projectBootstrap
    || verb === ASSISTANT_VERB.artifactList || verb === ASSISTANT_VERB.artifactRead
    || verb === ASSISTANT_VERB.projectSend
    || verb === ASSISTANT_VERB.decisionAnswer || verb === ASSISTANT_VERB.decisionRequest || verb === ASSISTANT_VERB.fileTransfer
    || verb === ASSISTANT_VERB.sessionControl || verb === ASSISTANT_VERB.projectMoveHost || verb === ASSISTANT_VERB.approvalPolicy
    || verb === ASSISTANT_VERB.staged || verb === ASSISTANT_VERB.remoteAssistant;
  const sessionCred = wantsSessionCredential ? process.env.ADHDEV_MCP_SESSION_CREDENTIAL?.trim() : undefined;
  // Session id is applied last so tool args cannot override it. For credentialed
  // verbs the env token wins; a missing env token drops a forged args credential.
  const forwarded: Record<string, unknown> = { ...args };
  if (wantsSessionCredential) {
    if (sessionCred) forwarded.mcpSessionCredential = sessionCred;
    else delete forwarded.mcpSessionCredential;
  }
  if (assistantSessionId) forwarded[ASSISTANT_SESSION_ID_ARG] = assistantSessionId;
  const result: any = await transport.command(verb, forwarded);
  const text = result && typeof result === 'object' ? JSON.stringify(result) : String(result);
  return result?.success === true ? { text } : { text, isError: true };
}

/**
 * MCP-only assistant relays (§4.5): pull undelivered relay rows and return them
 * as `assistantEvents` to attach to the response. Never throws — a failed pull
 * (including an older daemon that does not know the verb) attaches nothing.
 */
export async function pullAssistantEvents(
  transport: Pick<CommandTransport, 'command'>,
  assistantSessionId: string | undefined,
): Promise<unknown[]> {
  try {
    const result: any = await transport.command(ASSISTANT_VERB.pendingRelays, {
      ...(assistantSessionId ? { [ASSISTANT_SESSION_ID_ARG]: assistantSessionId } : {}),
    });
    return result?.success === true && Array.isArray(result.assistantEvents) ? result.assistantEvents : [];
  } catch {
    return [];
  }
}

/**
 * Attach pending relays to a tool response. Only a JSON-object response gets
 * them, and the pull happens only then: the daemon claims rows on pull, so a
 * claimed relay with nowhere to go would be consumed unseen (the same rule as
 * mesh-pending-events-attach.ts).
 */
export async function attachAssistantEvents(
  transport: Pick<CommandTransport, 'command'>,
  assistantSessionId: string | undefined,
  text: string,
): Promise<string> {
  if (!text.trimStart().startsWith('{')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
  if (Object.prototype.hasOwnProperty.call(parsed, 'assistantEvents')) return text;
  const events = await pullAssistantEvents(transport, assistantSessionId);
  if (events.length === 0) return text;
  return JSON.stringify({ ...(parsed as Record<string, unknown>), assistantEvents: events });
}

/** List and calls both recheck the daemon; failures preserve read/send tools and close execution. */
export async function availableAssistantTools(transport: Pick<CommandTransport, 'command'>, sessionId: string | undefined, tools: readonly AssistantModeTool[] = resolveAssistantModeTools()): Promise<AssistantModeTool[]> {
  let available = false;
  if (sessionId) try {
    const state: any = await transport.command(ASSISTANT_VERB.executionState, { [ASSISTANT_SESSION_ID_ARG]: sessionId });
    available = state?.success === true && state.executionEnabled === true && state.executionAvailable === true;
  } catch { /* execution closes */ }
  return tools.filter(t => t.name !== 'assistant_action' || available);
}

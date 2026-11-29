/**
 * Assistant verbs that act on "the owner's own words in this turn" (docs/design/2026-11-30-owner-words-authorization.md):
 *
 *   assistant_staged            { action: 'list' }
 *                               { action: 'resolve', ids[], decision: 'approve'|'reject', interpretedFrom }
 *   assistant_remote_assistant  { action: 'get' }
 *                               { action: 'set_owner_tools', ownerTools[], interpretedFrom? }
 *                               { action: 'set_server_access', enabled, interpretedFrom? }
 *
 * Gate (owner-turn-gate.ts): bound assistant + its MCP session credential, the current turn opened by the owner's
 * own message, `interpretedFrom` quoting that message. Remote assistants never reach these verbs: the tools are in
 * mesh-shared ASSISTANT_NEVER_REMOTE_TOOLS (so `external_agent` is not an accepted source) and the gate refuses it anyway.
 * Narrowing / switching OFF never needs the owner's words; turning ON does.
 */
import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import { isExternalAgentIngress } from '../command-args.js';
import type { CommandRouterResult } from '../router.js';
import { getAssistantServices } from '../../assistant/assistant-services.js';
import { getRemoteAssistantServerPort } from '../../assistant/remote-assistant-server-port.js';
import { notifyRemoteOwnerAction } from '../../approval-policy/push.js';
import { ASSISTANT_TOOL_SOURCES, assistantToolGate, resolveStagedOne } from './assistant-store.js';
import { authorizeAssistantDecisionCaller } from './assistant-decisions.js';
import { applyRemoteOwnerTools, remoteOwnerToolsView } from './assistant-external-agent.js';
import { gateOwnerTurn } from './owner-turn-gate.js';
import type { HighFamilyHandler } from './types.js';

function fail(code: string, error: string = code, extra: Record<string, unknown> = {}): CommandRouterResult {
    return { success: false, code, error, ...extra };
}

function asRecord(args: unknown): Record<string, unknown> {
    return (args && typeof args === 'object' && !Array.isArray(args)) ? args as Record<string, unknown> : {};
}

function str(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

/** Bound assistant only (no owner-turn requirement): used by the read actions. */
function assistantCallerOnly(raw: Record<string, unknown>): CommandRouterResult | null {
    if (isExternalAgentIngress(raw)) return fail('tool_not_remote', 'this tool is not available to a remote assistant');
    return authorizeAssistantDecisionCaller(raw, { requireOwnerUtterance: false });
}

const STAGED_ID_RE = /^(mem|skl|note)-[A-Za-z0-9-]+$/;
const MAX_STAGED_IDS = 20;

function clip(s: string, n: number): string {
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** One short line describing a staged op (memory / skill / note) for the owner to confirm in chat. */
function describeOp(op: unknown): string {
    if (!op || typeof op !== 'object') return '';
    const o = op as Record<string, unknown>;
    const head = [str(o.action), str(o.target) || str(o.scope) || str(o.name)].filter(Boolean).join(' ');
    const body = str(o.text) || str(o.content) || str(o.description) || str(o.new) || str(o.match) || str(o.old);
    return clip([head, body].filter(Boolean).join(': '), 200);
}

const staged: HighFamilyHandler = async (ctx, args) => {
    const raw = asRecord(args);
    const gate = assistantToolGate(ASSISTANT_VERB.staged, raw);
    if (gate) return gate;
    const action = str(raw.action);
    if (action === 'list') {
        const denied = assistantCallerOnly(raw);
        if (denied) return denied;
        const svc = getAssistantServices();
        const rows = [
            ...svc.memory.listStaged().map((r) => ({ id: r.id, kind: 'memory', createdAt: r.createdAt, origin: r.origin, summary: describeOp(r.op) })),
            ...svc.skills.listStaged().map((r) => ({ id: r.id, kind: 'skill', createdAt: r.createdAt, origin: r.origin, summary: describeOp(r.op) })),
            ...svc.notes.list().map((r) => ({ id: r.id, kind: 'note', createdAt: r.createdAt, origin: r.origin, project: r.project, summary: describeOp(r.op) })),
        ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return { success: true, count: rows.length, staged: rows };
    }
    if (action !== 'resolve') return fail('invalid_args', "action must be 'list' or 'resolve'");
    const idsRaw = raw.ids;
    if (!Array.isArray(idsRaw) || idsRaw.length === 0 || idsRaw.length > MAX_STAGED_IDS || !idsRaw.every((i) => typeof i === 'string')) {
        return fail('invalid_args', `ids must be 1-${MAX_STAGED_IDS} staged ids`);
    }
    const ids = [...new Set((idsRaw as string[]).map((i) => i.trim()))];
    const bad = ids.find((i) => !STAGED_ID_RE.test(i));
    if (bad) return fail('staged_kind_owner_only', 'only staged memory (mem-), skill (skl-) and note (note-) writes can be resolved from chat; other cards stay with the owner', { id: bad.slice(0, 60) });
    const decision = str(raw.decision);
    if (decision !== 'approve' && decision !== 'reject') return fail('invalid_args', "decision must be 'approve' or 'reject'");
    const allowed = gateOwnerTurn(raw, { action: `staged.${decision}`, targets: ids });
    if (!allowed.ok) return allowed.result;
    const svc = getAssistantServices();
    const results: Array<Record<string, unknown>> = [];
    for (const id of ids) {
        // The same store path the owner verb `assistant_staged_resolve` uses (apply / discard).
        const r = await resolveStagedOne(ctx, svc, id, decision === 'approve' ? 'apply' : 'discard');
        results.push({ id, success: r.success === true, ...(r.result !== undefined ? { result: r.result } : {}), ...(r.success === true ? {} : { code: r.code }) });
    }
    const failed = results.filter((r) => r.success !== true).length;
    return {
        success: failed === 0,
        ...(failed ? { code: 'staged_resolve_partial', error: 'one or more writes were not resolved - see results[]' } : {}),
        decision, resolved: results.length - failed, failed, results,
    };
};

const remoteAssistant: HighFamilyHandler = async (_ctx, args) => {
    const raw = asRecord(args);
    const gate = assistantToolGate(ASSISTANT_VERB.remoteAssistant, raw);
    if (gate) return gate;
    const action = str(raw.action);
    if (action === 'get') {
        const denied = assistantCallerOnly(raw);
        if (denied) return denied;
        return { success: true, ...remoteOwnerToolsView(), serverAccessAvailable: getRemoteAssistantServerPort() !== null };
    }
    if (action === 'set_owner_tools') {
        const list = raw.ownerTools;
        // Turning anything ON needs the owner's words; a list that only removes entries never does.
        const current = remoteOwnerToolsView().ownerTools;
        const enabling = Array.isArray(list) ? (list as unknown[]).filter((t): t is string => typeof t === 'string' && !current.includes(t)) : [];
        if (enabling.length > 0) {
            const allowed = gateOwnerTurn(raw, { action: 'remote_assistant.enable_owner_tools', targets: enabling });
            if (!allowed.ok) return allowed.result;
        } else {
            const denied = assistantCallerOnly(raw);
            if (denied) return denied;
        }
        const applied = applyRemoteOwnerTools(list);
        if (!applied.ok) return applied.result;
        // Same push a remote owner-tier call raises: counts/ids only (tool name + outcome).
        if (applied.enabled.length > 0) notifyRemoteOwnerAction({ tool: 'remote_assistant', ok: true });
        return { success: true, ownerTools: applied.ownerTools, enabled: applied.enabled, disabled: applied.before.filter((t) => !applied.ownerTools.includes(t)), available: remoteOwnerToolsView().available };
    }
    if (action === 'set_server_access') {
        if (typeof raw.enabled !== 'boolean') return fail('invalid_args', 'enabled must be true or false');
        const port = getRemoteAssistantServerPort();
        if (!port) return fail('not_available_on_this_daemon', 'this daemon has no server connection: the remote assistant setting is changed in the dashboard on the cloud account');
        if (raw.enabled) {
            const allowed = gateOwnerTurn(raw, { action: 'remote_assistant.enable_server_access' });
            if (!allowed.ok) return allowed.result;
        } else {
            const denied = assistantCallerOnly(raw);
            if (denied) return denied;
        }
        let out;
        try { out = await port({ enabled: raw.enabled }); } catch (e) { return fail('server_unreachable', (e as Error)?.message || 'the server did not answer'); }
        if (!out.ok) return fail(out.code || 'server_refused', out.error || out.code || 'the server refused the change');
        if (raw.enabled) notifyRemoteOwnerAction({ tool: 'remote_assistant', ok: true });
        return { success: true, enabled: raw.enabled, ...(out.mcpUrl ? { mcpUrl: out.mcpUrl } : {}) };
    }
    return fail('invalid_args', "action must be 'get', 'set_owner_tools' or 'set_server_access'");
};

export const assistantOwnerWordsHandlers = {
    [ASSISTANT_VERB.staged]: staged,
    [ASSISTANT_VERB.remoteAssistant]: remoteAssistant,
};

export const assistantOwnerWordsSpecs = defineCommandSpecs('high', assistantOwnerWordsHandlers, {
    [ASSISTANT_VERB.staged]: { sources: [...ASSISTANT_TOOL_SOURCES] },
    [ASSISTANT_VERB.remoteAssistant]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});

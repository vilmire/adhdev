/**
 * Assistant verb `assistant_file_transfer { project, action, ... }` (owner decision 2026-11-02 section 6).
 * Same rules as the coordinator command `project_transfer_agent`: request / status / cancel the assistant's
 * OWN transfer requests. The caller must be the bound assistant session (its own MCP session credential),
 * exactly like the owner-decision verbs. The owner decision lands in the hosted project's inbox.
 *
 * `approve` / `reject` (owner-words design 2026-11-30 §3.5) act on ANY agent-requested transfer waiting for the
 * owner, but only on the owner's own words in this turn: `gateOwnerTurn` (bound assistant + credential, a turn
 * the owner's own message opened, `interpreted_from` quoting it, and the quote must ask to approve / reject a
 * TRANSFER), then transfer/owner-decision.ts approves on both machines over the transfer control plane.
 * Confused-deputy closures: one quote decides one transfer per turn (bindOwnerTurnQuote); a transfer created
 * after the owner's message cannot be covered by it; with several transfers waiting, the quote must name the id;
 * a transfer that replaces files stays with the dashboard. Remote assistants, coordinators and workers never pass.
 */
import { ASSISTANT_VERB, daemonIdsEquivalent } from '@adhdev/mesh-shared';
import { readMeshNodeDaemonId } from '../../mesh/mesh-node-identity.js';
import { defineCommandSpecs } from '../command-registry.js';
import { runAgentTransfer } from '../../transfer/agent-transfer.js';
import { getProjectTransferEngine } from '../../transfer/runtime.js';
import { meshScopeFromEntry } from '../../transfer/workspace-scope.js';
import { isExternalAgentIngress, readExternalAgentClient } from '../command-args.js';
import { ASSISTANT_TOOL_SOURCES, readAssistantSessionId } from './assistant-store.js';
import { assistantVerb, fail, resolveProject } from './assistant.js';
import { authorizeAssistantDecisionCaller } from './assistant-decisions.js';
import { gateOwnerTurn } from './owner-turn-gate.js';
import { bindOwnerTurnQuote } from '../../assistant/owner-turn-authority.js';
import { forwardedSourceOf } from '../../transfer/agent-transfer.js';
import { isTransferId } from '../../transfer/manifest.js';
import { ambiguityProblem, decideOwnedTransfer, type OwnerDecisionProof } from '../../transfer/owner-decision.js';
import type { AssistantProjectPorts } from '../../assistant/assistant-project-ports.js';
import type { CommandRouterResult } from '../router.js';

const DECISION_ERRORS: Record<string, string> = {
    TRANSFER_AMBIGUOUS: 'More than one transfer is waiting for the owner and their words do not say which: ask them (they can name the transfer id).',
    OVERWRITE_NEEDS_DASHBOARD: 'This transfer replaces existing files: the owner approves it in the dashboard, where the replaced files are listed.',
    TRANSFER_NEWER_THAN_OWNER_MESSAGE: 'This transfer was requested after the owner\'s message, so those words do not cover it: ask the owner about it.',
    NOT_AGENT_REQUEST: 'Only transfers an agent requested can be decided in chat; the owner manages their own transfers in the dashboard.',
    ALREADY_APPROVED: 'This transfer is already approved.',
    TRANSFER_FINISHED: 'This transfer has already ended.',
    PEER_TOO_OLD: 'The other machine runs a version that cannot take an approval from chat: update it, or the owner approves in the dashboard.',
};

function decisionFailure(code: string, project: string, transferId: string): CommandRouterResult {
    return fail(code, DECISION_ERRORS[code] ?? `the transfer was not decided (${code})`, { project, transferId });
}

async function ownerDecide(ports: AssistantProjectPorts, a: Record<string, unknown>, decision: 'approve' | 'reject', pick: (s: string, c: string) => unknown): Promise<CommandRouterResult> {
    const transferId = typeof pick('transfer_id', 'transferId') === 'string' ? String(pick('transfer_id', 'transferId')).trim() : '';
    if (!isTransferId(transferId)) return fail('invalid_args', 'transfer_id (the transfer id from the request or project_status) is required');
    // A remote assistant never has the owner's authority. Checked on the ORIGINAL args: the router's ingress
    // stamp is bound to that object, so the gate must see it, not a copy.
    if (isExternalAgentIngress(a)) return fail('owner_turn_required', 'a remote assistant never has the owner\'s authority: approving a transfer needs the owner\'s own message in a local chat');
    if (a.interpretedFrom === undefined && a.interpreted_from !== undefined) a.interpretedFrom = a.interpreted_from;
    const gate = gateOwnerTurn(a, { action: `file_transfer.${decision}`, targets: [transferId] });
    if (!gate.ok) return gate.result;
    const p = await resolveProject(ports, a.project);
    if (!p.ok) return p.result;
    const engine = getProjectTransferEngine();
    if (!engine) return fail('TRANSFER_UNAVAILABLE', 'This daemon cannot transfer project files');
    const proof: OwnerDecisionProof = { basis: 'owner_turn', interpretedFrom: gate.interpretedFrom, messageId: gate.messageId, openedAt: gate.openedAt };
    const rec = engine.get(transferId);
    let source = '';
    if (rec) {
        // A decision item of another project: not this project's transfer (same answer as unknown).
        if (rec.decision && rec.decision.meshId !== p.mesh.id) return fail('NOT_FOUND', 'no such transfer waiting in this project', { project: p.slug });
        const ambiguous = ambiguityProblem(engine, rec, proof);
        if (ambiguous) return decisionFailure(ambiguous, p.slug, transferId);
    } else {
        // Not an end here: only a request this daemon forwarded to the source machine (that machine re-checks all).
        const named = pick('from_daemon_id', 'fromDaemonId');
        source = (typeof named === 'string' ? named.trim() : '') || forwardedSourceOf(transferId) || '';
        if (!source || daemonIdsEquivalent(source, engine.selfId())) return fail('NOT_FOUND', 'no such transfer waiting in this project', { project: p.slug });
        if (!(p.mesh.nodes ?? []).some((n) => { const d = readMeshNodeDaemonId(n as never); return !!d && daemonIdsEquivalent(d, source); })) {
            return fail('machine_not_in_project', 'from_daemon_id must be a machine of this project');
        }
    }
    const release = bindOwnerTurnQuote({ sessionId: gate.sessionId, turnId: gate.turnId, kind: 'file_transfer', quote: gate.interpretedFrom }, transferId);
    if (!release) {
        return fail('interpreted_from_already_used', 'These owner words already decided another transfer in this turn: ask the owner about this one.', { project: p.slug, transferId });
    }
    const out = rec
        ? await decideOwnedTransfer(engine, rec, decision, proof, { relayTo: rec.peerDaemonId })
        : await engine.dispatchOwnerDecision(source, { transferId, decision, proof: { basis: 'owner_turn', interpretedFrom: proof.interpretedFrom, messageId: proof.messageId, openedAt: proof.openedAt } });
    if (!out.ok) {
        release();
        return decisionFailure(String(out.code ?? 'FAILED'), p.slug, transferId);
    }
    return {
        success: true, project: p.slug, transferId, decision,
        state: typeof out.state === 'string' ? out.state : undefined,
        ...(source ? { sourceMachine: source } : {}),
        recordedAs: 'owner approval via assistant (your words kept as interpretedFrom)',
    };
}

const fileTransfer = assistantVerb(ASSISTANT_VERB.fileTransfer, async (ports, args) => {
    const raw = args as Record<string, unknown>;
    if (raw.action === 'approve' || raw.action === 'reject') {
        return ownerDecide(ports, raw, raw.action, (snake, camel) => raw[snake] ?? raw[camel]);
    }
    const denied = authorizeAssistantDecisionCaller(args, { requireOwnerUtterance: false });
    if (denied) return denied;
    const p = await resolveProject(ports, args.project);
    if (!p.ok) return p.result;
    if (p.remote) return fail('remote_project_unsupported', 'file transfers can only be requested for a project hosted on this machine; ask on the host machine or have the owner use the dashboard');
    // A remote assistant has no bound assistant session; its transfers are keyed by its (router-stamped) client id.
    const remoteClient = readExternalAgentClient(args);
    const sessionId = remoteClient ? `external_agent:${remoteClient.id}` : readAssistantSessionId(args);
    if (!sessionId) return fail('COMMAND_SOURCE_REJECTED', 'this verb requires the bound assistant session');
    const a = args as Record<string, unknown>;
    // The tool schema is snake_case; the transfer core is camelCase.
    const pick = (snake: string, camel: string): unknown => a[snake] ?? a[camel];
    const engine = getProjectTransferEngine();
    // The assistant may export only workspaces of the authorized project's nodes on this machine.
    const scope = engine ? meshScopeFromEntry(p.mesh, engine.selfId()) : null;
    // Another machine may be named as the source only when it is a node of this very project.
    const fromRaw = pick('from_daemon_id', 'fromDaemonId');
    const fromD = typeof fromRaw === 'string' ? fromRaw.trim() : '';
    if (fromD && engine && !daemonIdsEquivalent(fromD, engine.selfId())
        && !(p.mesh.nodes ?? []).some((n) => { const d = readMeshNodeDaemonId(n as never); return !!d && daemonIdsEquivalent(d, fromD); })) {
        return fail('machine_not_in_project', 'from_daemon_id must be a machine of this project');
    }
    return runAgentTransfer({ role: 'assistant', sessionId, meshId: p.mesh.id }, {
        action: a.action, fromWorkspace: pick('from_workspace', 'fromWorkspace'), selected: a.selected,
        toDaemonId: pick('to_daemon_id', 'toDaemonId'), toWorkspace: pick('to_workspace', 'toWorkspace'),
        targetMode: pick('target_mode', 'targetMode'), finalName: pick('final_name', 'finalName'),
        targetDir: pick('target_dir', 'targetDir'), transferId: pick('transfer_id', 'transferId'),
        fromDaemonId: pick('from_daemon_id', 'fromDaemonId'),
    }, { sourceWorkspaceIds: scope ? new Set(scope.workspaces.map((w) => w.id)) : null });
});

export const assistantFileTransferSpecs = defineCommandSpecs('high', { [ASSISTANT_VERB.fileTransfer]: fileTransfer }, {
    [ASSISTANT_VERB.fileTransfer]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});

/**
 * Assistant verb `assistant_project_move_host { project, op, ... }`: the owner's assistant drives a project's
 * host move (design docs/design/2026-11-02-project-coordinator-host-handoff.md, agent addendum 2026-12-01).
 *
 * Authority is the session_control rule (`authorizeAssistantDecisionCaller`): the bound assistant session's own
 * credential plus an owner utterance in this turn; a remote assistant arrives through `assistant_remote_call`,
 * which already enforced the owner tier, the `assistant:owner` scope and the daemon-side remote owner-tool toggle.
 * The assistant never reaches the owner verb `mesh_host_handoff` (it needs private owner ingress). `prepare`
 * calls the same orchestration the dashboard uses; `start` only STAGES the existing `host_handoff` card, which
 * the owner approves in the dashboard, and only after a passing `prepare` for the same target.
 */
import { ASSISTANT_VERB, daemonIdsEquivalent } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import type { CommandRouterResult } from '../router.js';
import { ASSISTANT_TOOL_SOURCES } from './assistant-store.js';
import { assistantVerb, fail, resolveProject } from './assistant.js';
import { authorizeAssistantDecisionCaller } from './assistant-decisions.js';
import { getStagedControlStore } from '../../assistant/staged-control.js';
import { abortHostMove, hostMoveStatus, preparedMoveFor, prepareHostMove } from './mesh-host-handoff.js';

const OPS = ['prepare', 'start', 'status', 'abort'] as const;
type Op = typeof OPS[number];
const str = (v: unknown): string => typeof v === 'string' ? v.trim() : '';

const moveHost = assistantVerb(ASSISTANT_VERB.projectMoveHost, async (ports, args, ctx) => {
    const op = str(args.op) as Op;
    if (!OPS.includes(op)) return fail('invalid_args', 'op must be prepare, start, status or abort');
    const denied = authorizeAssistantDecisionCaller(args, { requireOwnerUtterance: op !== 'status' });
    if (denied) return denied.code === 'no_owner_utterance' ? { ...denied, code: 'owner_utterance_required' } : denied;
    const p = await resolveProject(ports, args.project);
    if (!p.ok) return p.result;
    if (p.remote) return fail('remote_project_unsupported', 'A project\'s host is moved from the machine that hosts it: ask on that machine, or have the owner use the dashboard.', { project: p.slug });
    const meshId = p.mesh.id;
    const done = (body: Record<string, unknown>): CommandRouterResult => ({ ...body, project: p.slug, meshId }) as unknown as CommandRouterResult;
    const targetDaemonId = str(args.targetDaemonId);
    const targetNodeId = str(args.targetNodeId);
    if (op === 'status') {
        const s = await hostMoveStatus(ctx, { meshId, ...(str(args.handoffId) ? { handoffId: str(args.handoffId) } : {}) });
        const { handoffId, phase, abortReason, peerDaemonId, epoch } = (s.source ?? {}) as Record<string, unknown>;
        return done({ success: true, enabled: s.enabled, move: s.source ? { handoffId, phase, abortReason, targetDaemonId: peerDaemonId, epoch } : null,
            ...((s.target as { phase?: string } | null)?.phase ? { targetPhase: (s.target as { phase: string }).phase } : {}) });
    }
    if (op === 'abort') {
        const out = await abortHostMove(ctx, { meshId, ...(str(args.handoffId) ? { handoffId: str(args.handoffId) } : {}) });
        return done(out.success === true ? { success: true, result: 'done' } : { success: false, result: 'refused', code: out.code, error: out.error });
    }
    if (!targetDaemonId) return fail('invalid_args', 'targetDaemonId is required');
    if (op === 'prepare') {
        const out = await prepareHostMove(ctx, { meshId, targetDaemonId, ...(targetNodeId ? { targetNodeId } : {}) });
        if ((out as { needsOwner?: unknown }).needsOwner) {
            // First-time pairing is the owner's on both machines; nothing here (or on the host) can do it for them.
            return done({ ...out, result: 'needs_owner', note: 'The target is not paired with this host (or has host moves off). Tell the owner plainly: open Move host for this project in the dashboard, pick the target, and press "Enable and pair". Then run prepare again; start stays refused until a prepare passes.' } as Record<string, unknown>);
        }
        return done(out as Record<string, unknown>);
    }
    const prepared = preparedMoveFor(meshId, targetDaemonId, targetNodeId || undefined);
    if (!prepared) return fail('prepare_required', 'Run prepare for this exact target first and fix everything it reports: start only follows a passing prepare.', { project: p.slug });
    const store = getStagedControlStore();
    const open = store.findOpen(r => r.kind === 'host_handoff' && r.meshId === meshId && daemonIdsEquivalent(r.targetDaemonId, targetDaemonId));
    const record = open ?? store.write({ kind: 'host_handoff', project: p.slug, meshId, trigger: 'owner_request', targetDaemonId, targetNodeId: prepared.targetNodeId,
        ...(str(args.interpretedFrom) ? { interpretedFrom: str(args.interpretedFrom).slice(0, 500) } : {}) });
    return done({ success: true, result: 'proposed', stagedId: record.id, note: 'The owner approves this card in the dashboard; nothing moves before.' });
});

export const assistantMoveHostSpecs = defineCommandSpecs('high', { [ASSISTANT_VERB.projectMoveHost]: moveHost }, {
    [ASSISTANT_VERB.projectMoveHost]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});

/**
 * `workspace_check` — fresh, read-only checkout health of a project's nodes on every machine
 * (assistant/workspace-check.ts). A project hosted on another machine asks its host
 * (`assistant_remote_project` op `workspace_check`); a followed checkout-less project is refused
 * (host paths and member probes stay on the host's roster).
 */
import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import { checkMeshWorkspaces, workspaceCheckDeps } from '../../assistant/workspace-check.js';
import { ASSISTANT_TOOL_SOURCES } from './assistant-store.js';
import { assistantVerb, callRemote, fail, remoteBody, remoteFailure, resolveProject, wrap } from './assistant.js';

const workspaceCheck = assistantVerb(ASSISTANT_VERB.workspaceCheck, async (ports, args) => {
    const p = await resolveProject(ports, args.project);
    if (!p.ok) return p.result;
    const machine = typeof args.machine === 'string' ? args.machine.trim().slice(0, 120) : '';
    if (!p.remote) {
        const out = await checkMeshWorkspaces(workspaceCheckDeps(ports), p.mesh, { machine });
        return wrap(p.slug, p.mesh.id, { ...out, host: 'this machine' });
    }
    if (p.followedRemote) return fail('remote_op_forbidden', 'workspace_check is not available for a followed remote project.', { project: p.slug });
    const out = await callRemote(ports, { ...p, remote: p.remote }, 'workspace_check', machine ? { machine } : {});
    if (!out.ok) return remoteFailure({ project: p.slug, meshId: p.mesh.id }, p.remote, out, ports);
    return wrap(p.slug, p.mesh.id, { ...remoteBody(out), host: p.remote.label });
});

export const assistantWorkspaceHandlers = {
    [ASSISTANT_VERB.workspaceCheck]: workspaceCheck,
};

export const assistantWorkspaceSpecs = defineCommandSpecs('high', assistantWorkspaceHandlers, {
    [ASSISTANT_VERB.workspaceCheck]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});

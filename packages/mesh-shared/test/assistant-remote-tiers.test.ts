import { describe, expect, it } from 'vitest';
import {
    ASSISTANT_NEVER_REMOTE_TOOLS,
    ASSISTANT_REMOTE_ANNOTATIONS,
    ASSISTANT_REMOTE_TIERS,
    ASSISTANT_TOOLS,
    ASSISTANT_TOOL_DEFINITIONS,
    ASSISTANT_TOOL_VERBS,
    ASSISTANT_WRITE_TOOLS,
    EXTERNAL_AGENT_COMMANDS,
    checkRemoteInvocation,
    isRemoteForbiddenArgKey,
    ownerTierTools,
    remoteDroppedArgs,
    remoteInputSchemaOf,
    remoteTierOf,
    remoteVerbs,
    toolsAllowedFor,
} from '../src/index';

describe('owner-words tools are never remote (design 2026-11-30 P2e)', () => {
    it('staged, remote_assistant, github_status and project_bootstrap have no remote tier, are not visible to any scope and are refused per call', () => {
        expect([...ASSISTANT_NEVER_REMOTE_TOOLS].sort()).toEqual(['github_status', 'project_bootstrap', 'remote_assistant', 'staged']);
        for (const tool of ['staged', 'remote_assistant', 'github_status', 'project_bootstrap']) {
            expect(remoteTierOf(tool)).toBeUndefined();
            expect(remoteInputSchemaOf(tool)).toBeUndefined();
            expect(toolsAllowedFor(['assistant:read', 'assistant:work', 'assistant:owner'], [tool])).not.toContain(tool);
            expect(checkRemoteInvocation(tool, { action: 'resolve' }, ['assistant:owner'], [tool])).toEqual({ ok: false, code: 'tool_not_remote' });
        }
    });
});

describe('tier table parity (default deny)', () => {
    it('every ASSISTANT_TOOLS entry is either tiered or explicitly never-remote — a new tool fails here until classified', () => {
        const unclassified = ASSISTANT_TOOLS.filter((t) => remoteTierOf(t) === undefined && !ASSISTANT_NEVER_REMOTE_TOOLS.includes(t));
        expect(unclassified).toEqual([]);
        // and never both
        expect(ASSISTANT_NEVER_REMOTE_TOOLS.filter((t) => remoteTierOf(t) !== undefined)).toEqual([]);
        // the table names no tool that does not exist
        for (const t of Object.keys(ASSISTANT_REMOTE_TIERS)) expect(ASSISTANT_TOOLS as readonly string[]).toContain(t);
    });

    it('classification matches design 4.1', () => {
        const byTier = (tier: string) => ASSISTANT_TOOLS.filter((t) => remoteTierOf(t) === tier).sort();
        expect(byTier('owner')).toEqual(['assistant_action', 'decision_answer', 'file_transfer', 'launch_defaults_set', 'project_add', 'project_attach_remote', 'project_move_host', 'session_control', 'skill_manage'].sort());
        expect(byTier('work')).toEqual(['decision_request', 'discover_repos', 'memory', 'project_note', 'project_send', 'project_watch', 'schedule'].sort());
        expect(byTier('read')).toEqual(['approval_policy', 'artifact_list', 'artifact_read', 'driver_describe', 'driver_list', 'environment', 'launch_defaults', 'memory_search', 'project_read', 'project_status', 'projects', 'skill_view', 'workspace_check'].sort());
    });

    it('an unknown tool has no tier', () => {
        expect(remoteTierOf('rm_rf')).toBeUndefined();
        expect(remoteTierOf('assistant_pending_relays')).toBeUndefined();
        expect(checkRemoteInvocation('rm_rf', {}, ['assistant:read', 'assistant:work', 'assistant:owner'], ['rm_rf'])).toEqual({ ok: false, code: 'tool_not_remote' });
    });

    it('approval_policy: get is read, set is owner (per call)', () => {
        expect(remoteTierOf('approval_policy')).toBe('read');
        expect(remoteTierOf('approval_policy', { action: 'get' })).toBe('read');
        expect(remoteTierOf('approval_policy', { action: 'set' })).toBe('owner');
        expect(ownerTierTools()).toContain('approval_policy');
    });

    it('verbs that accept external_agent are derived from the table', () => {
        expect(remoteVerbs().sort()).toEqual(ASSISTANT_TOOLS.filter((t) => remoteTierOf(t)).map((t) => ASSISTANT_TOOL_VERBS[t]).sort());
        expect([...EXTERNAL_AGENT_COMMANDS].sort()).toEqual(['assistant_remote_call', 'assistant_remote_tools']);
    });
});

describe('scopes and owner toggles', () => {
    const READ = ['assistant:read'];
    const ALL = ['assistant:read', 'assistant:work', 'assistant:owner'];

    it('read scope sees read tools only; work needs the work scope', () => {
        const read = toolsAllowedFor(READ);
        expect(read).toContain('projects');
        expect(read).toContain('approval_policy');
        expect(read).not.toContain('project_send');
        expect(read).not.toContain('assistant_action');
        expect(toolsAllowedFor([...READ, 'assistant:work'])).toContain('project_send');
        expect(toolsAllowedFor(['assistant:work'])).not.toContain('projects');
    });

    it('owner tools need BOTH the owner scope and the toggle', () => {
        expect(toolsAllowedFor(ALL, [])).not.toContain('assistant_action');
        expect(toolsAllowedFor(READ, ['assistant_action'])).not.toContain('assistant_action');
        expect(toolsAllowedFor(ALL, ['assistant_action'])).toContain('assistant_action');
        expect(toolsAllowedFor(ALL, ['assistant_action'])).not.toContain('decision_answer');
    });

    it('per-call check: approval_policy set needs owner scope + toggle even though the tool lists on read', () => {
        expect(checkRemoteInvocation('approval_policy', { action: 'get' }, ['assistant:read'])).toEqual({ ok: true, tier: 'read' });
        expect(checkRemoteInvocation('approval_policy', { action: 'set' }, ['assistant:read'], ['approval_policy'])).toEqual({ ok: false, code: 'scope_denied' });
        expect(checkRemoteInvocation('approval_policy', { action: 'set' }, ALL, [])).toEqual({ ok: false, code: 'owner_tool_disabled' });
        expect(checkRemoteInvocation('approval_policy', { action: 'set' }, ALL, ['approval_policy'])).toEqual({ ok: true, tier: 'owner' });
        expect(checkRemoteInvocation('memory', { action: 'add' }, ['assistant:read'])).toEqual({ ok: false, code: 'scope_denied' });
    });
});

describe('tool definitions', () => {
    it('one definition per ASSISTANT_TOOLS entry, same names, each annotated', () => {
        expect(ASSISTANT_TOOL_DEFINITIONS.map((d) => d.name).sort()).toEqual([...ASSISTANT_TOOLS].sort());
        for (const t of ASSISTANT_TOOLS) {
            const a = ASSISTANT_REMOTE_ANNOTATIONS[t];
            expect(a, t).toBeDefined();
            expect(ASSISTANT_TOOL_DEFINITIONS.find((d) => d.name === t)!.annotations).toEqual(a);
        }
    });

    it('readOnlyHint only for tools that cannot change state; owner-tier tools are never read-only and hard-to-reverse ones are destructive', () => {
        for (const t of ASSISTANT_TOOLS) {
            const a = ASSISTANT_REMOTE_ANNOTATIONS[t];
            if (a.readOnlyHint) {
                expect(ASSISTANT_WRITE_TOOLS as readonly string[], `${t} is a write tool`).not.toContain(t);
                expect(a.destructiveHint, t).toBe(false);
            }
            if (remoteTierOf(t) === 'owner') expect(a.readOnlyHint, t).toBe(false);
        }
        for (const t of ['assistant_action', 'decision_answer', 'session_control', 'file_transfer', 'project_move_host', 'project_attach_remote', 'approval_policy', 'skill_manage', 'launch_defaults_set', 'project_add'] as const) {
            expect(ASSISTANT_REMOTE_ANNOTATIONS[t].destructiveHint, t).toBe(true);
        }
        // every write tool is non-read-only
        for (const t of ASSISTANT_WRITE_TOOLS) expect(ASSISTANT_REMOTE_ANNOTATIONS[t].readOnlyHint, t).toBe(false);
    });

    it('the remote schema drops authorization / attachments and keeps everything else', () => {
        expect(remoteInputSchemaOf('assistant_action')!.properties).not.toHaveProperty('authorization');
        expect(remoteInputSchemaOf('assistant_action')!.required).not.toContain('authorization');
        expect(remoteInputSchemaOf('assistant_action')!.required).toContain('targetSessionId');
        expect(remoteInputSchemaOf('project_send')!.properties).not.toHaveProperty('attachments');
        expect(remoteInputSchemaOf('project_send')!.properties).toHaveProperty('message');
        expect(remoteDroppedArgs('project_send')).toEqual(['attachments', 'mode', 'interpretedFrom']);
        // interrupt / steer and the owner-turn quote are not part of what a remote assistant can even see
        expect(remoteInputSchemaOf('project_send')!.properties).not.toHaveProperty('mode');
        expect(remoteInputSchemaOf('project_send')!.properties).not.toHaveProperty('interpretedFrom');
        expect(remoteInputSchemaOf('approval_policy')!.properties).not.toHaveProperty('interpretedFrom');
        // approving / rejecting a transfer needs owner-turn authority: the quote is not even offered remotely
        expect(remoteDroppedArgs('file_transfer')).toEqual(['interpreted_from']);
        expect(remoteInputSchemaOf('file_transfer')!.properties).not.toHaveProperty('interpreted_from');
        expect(remoteInputSchemaOf('file_transfer')!.properties).toHaveProperty('transfer_id');
        expect(remoteInputSchemaOf('rm_rf')).toBeUndefined();
        for (const key of ['assistantSessionId', 'mcpSessionCredential', 'bind', 'token', '_commandSource']) expect(isRemoteForbiddenArgKey(key), key).toBe(true);
        expect(isRemoteForbiddenArgKey('project')).toBe(false);
    });
});

describe('action tier lookup normalizes like the handlers (security review 2026-11-30)', () => {
    it('a padded "set" is still the owner tier, so it cannot slip past the owner toggle as a read', () => {
        expect(remoteTierOf('approval_policy', { action: 'set' })).toBe('owner');
        expect(remoteTierOf('approval_policy', { action: ' set ' })).toBe('owner');
        expect(remoteTierOf('approval_policy', { action: '\tset\n' })).toBe('owner');
        expect(remoteTierOf('approval_policy', { action: 'get' })).toBe('read');
        expect(remoteTierOf('approval_policy', { action: 'SET' })).toBe('read'); // the handler refuses it (exact 'get'/'set')
    });
});

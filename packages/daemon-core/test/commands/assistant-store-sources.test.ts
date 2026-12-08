/**
 * Assistant verb sources (design 2026-10-07-assistant-layer.md §4.4): tool
 * verbs are ipc + standalone (`assistant_projects` also p2p / ws for the
 * dashboard); owner verbs are p2p / ws / standalone and never ipc (the
 * assistant's MCP server must not reach them); no assistant verb accepts mesh.
 */
import { describe, expect, it } from 'vitest';
import { ASSISTANT_OWNER_VERBS, ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { DaemonCommandRouter, getDaemonCommandRegistry } from '../../src/commands/router.js';
import { specAcceptsMeshSource } from '../../src/commands/command-registry.js';
import { ASSISTANT_MEMORY_LIMITS_COMMAND } from '../../src/commands/high-family/assistant-store.js';
import { ASSISTANT_SKILLS_LIST_COMMAND } from '../../src/commands/high-family/assistant-skill-verbs.js';

const EXPECTED_SOURCES: Record<string, string[]> = {
    driver_list: ['external_agent', 'ipc', 'standalone'],
    driver_describe: ['external_agent', 'ipc', 'standalone'],
    assistant_environment: ['external_agent', 'ipc', 'standalone'],
    assistant_action: ['external_agent', 'ipc', 'standalone'],
    assistant_execution_state: ['ipc', 'p2p', 'standalone', 'ws'],
    assistant_execution_settings: ['p2p', 'standalone', 'ws'],
    assistant_project_watch: ['external_agent', 'ipc', 'standalone'],
    assistant_projects: ['external_agent', 'ipc', 'p2p', 'standalone', 'ws'],
    assistant_project_status: ['external_agent', 'ipc', 'standalone'],
    assistant_workspace_check: ['external_agent', 'ipc', 'standalone'],
    assistant_project_send: ['external_agent', 'ipc', 'standalone'],
    assistant_project_read: ['external_agent', 'ipc', 'standalone'],
    assistant_project_add: ['external_agent', 'ipc', 'standalone'],
    assistant_project_bootstrap: ['ipc'],
    assistant_project_attach_remote: ['external_agent', 'ipc', 'standalone'],
    assistant_discover_repos: ['external_agent', 'ipc', 'standalone'],
    assistant_memory: ['external_agent', 'ipc', 'standalone'],
    assistant_memory_search: ['external_agent', 'ipc', 'standalone'],
    assistant_skill_view: ['external_agent', 'ipc', 'standalone'],
    assistant_skill_manage: ['external_agent', 'ipc', 'standalone'],
    assistant_project_note: ['external_agent', 'ipc', 'standalone'],
    assistant_launch_defaults: ['external_agent', 'ipc', 'standalone'],
    assistant_launch_defaults_set: ['external_agent', 'ipc', 'standalone'],
    assistant_artifact_list: ['external_agent', 'ipc', 'standalone'],
    assistant_artifact_read: ['external_agent', 'ipc', 'standalone'],
    // Never remote (reads private repos through this machine's gh login): no external_agent.
    assistant_github_status: ['ipc', 'standalone'],
    assistant_decision_answer: ['external_agent', 'ipc', 'standalone'],
    assistant_decision_request: ['external_agent', 'ipc', 'standalone'],
    assistant_session_control: ['external_agent', 'ipc', 'standalone'],
    assistant_file_transfer: ['external_agent', 'ipc', 'standalone'],
    assistant_project_move_host: ['external_agent', 'ipc', 'standalone'],
    assistant_schedule: ['external_agent', 'ipc', 'standalone'],
    assistant_approval_policy: ['external_agent', 'ipc', 'standalone'],
    // never-remote tools (owner-words design 2026-11-30 P2e): no external_agent
    assistant_staged: ['ipc', 'standalone'],
    assistant_remote_assistant: ['ipc', 'standalone'],
    assistant_staged_resolve: ['p2p', 'standalone', 'ws'],
    assistant_store_admin: ['p2p', 'standalone', 'ws'],
    assistant_memory_limits: ['p2p', 'standalone', 'ws'],
    assistant_skills_list: ['p2p', 'standalone', 'ws'],
    assistant_import_skills: ['p2p', 'standalone', 'ws'],
    assistant_memory_digest: ['p2p', 'standalone', 'ws'],
    assistant_memory_undo: ['p2p', 'standalone', 'ws'],
    assistant_threads: ['ipc', 'p2p', 'standalone', 'ws'],
    assistant_thread_close: ['p2p', 'standalone', 'ws'],
    launch_assistant: ['ipc', 'p2p', 'standalone', 'ws'],
    assistant_pending_relays: ['ipc', 'standalone'],
};

describe('assistant verbs — sources', () => {
    const registry = getDaemonCommandRegistry();

    it('registers the store, project and session verbs with exactly the §4.4 sources', () => {
        const actual: Record<string, string[] | undefined> = {};
        for (const name of Object.keys(EXPECTED_SOURCES)) {
            const spec = registry.get(name);
            actual[name] = spec?.sources ? [...spec.sources].sort() : undefined;
        }
        expect(actual).toEqual(EXPECTED_SOURCES);
    });

    it('no registered assistant verb accepts mesh or omits a sources list', () => {
        const assistantVerbs = new Set<string>([...Object.values(ASSISTANT_VERB), ASSISTANT_MEMORY_LIMITS_COMMAND, ASSISTANT_SKILLS_LIST_COMMAND]);
        const specs = registry.list().filter((s) => assistantVerbs.has(s.name));
        expect(specs.map((s) => s.name).sort()).toEqual([...assistantVerbs].sort());
        expect(specs.length).toBe(Object.keys(EXPECTED_SOURCES).length);
        expect(specs.filter((s) => !s.sources).map((s) => s.name)).toEqual([]);
        expect(specs.filter((s) => specAcceptsMeshSource(s)).map((s) => s.name)).toEqual([]);
        expect(specs.filter((s) => s.meshSender).map((s) => s.name)).toEqual([]);
    });

    it('the host-side relay verb is the one mesh entry: mesh only, roster sender class (owner decision 2026-10-08)', () => {
        const spec = registry.get('assistant_remote_project');
        expect(spec?.sources).toEqual(['mesh']);
        expect(spec?.meshSender).toBe('roster');
    });

    it('no owner verb accepts ipc', () => {
        for (const verb of [
            ...ASSISTANT_OWNER_VERBS,
            ASSISTANT_MEMORY_LIMITS_COMMAND,
            ASSISTANT_SKILLS_LIST_COMMAND,
            'assistant_remote_project_catalog',
            'assistant_remote_project_access',
            'assistant_remote_follow',
        ]) {
            expect(registry.get(verb)?.sources ?? ['<all>']).not.toContain('ipc');
            expect(registry.get(verb)?.sources).toBeDefined();
        }
        for (const verb of ['assistant_remote_project_catalog', 'assistant_remote_project_access', 'assistant_remote_follow']) {
            expect(registry.get(verb)?.sources).toEqual(['p2p', 'ws', 'standalone']);
        }
    });

    it('assistant_memory_limits rejects ipc and accepts owner sources', async () => {
        const spec = registry.get(ASSISTANT_MEMORY_LIMITS_COMMAND);
        expect(spec?.sources).toEqual(['p2p', 'ws', 'standalone']);
        const router = new DaemonCommandRouter({} as any);
        const ipcResult = await router.execute(
            ASSISTANT_MEMORY_LIMITS_COMMAND,
            { action: 'set', memory: 8800, user: 5500 },
            'ipc',
        );
        expect(ipcResult).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
        const adminIpcResult = await router.execute(
            ASSISTANT_VERB.storeAdmin,
            { target: 'memory', action: 'set_limits', memory: 8800 },
            'ipc',
        );
        expect(adminIpcResult).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    });

    it('assistant_skills_list (owner skill list) and the dir import reject ipc, so the assistant\'s MCP server cannot reach them', async () => {
        expect(registry.get('assistant_skills_list')?.sources).toEqual(['p2p', 'ws', 'standalone']);
        const router = new DaemonCommandRouter({} as any);
        expect(await router.execute('assistant_skills_list', {}, 'ipc')).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
        expect(await router.execute(ASSISTANT_VERB.importSkills, { source: 'dir', project: 'x' }, 'ipc')).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
        expect(await router.execute(ASSISTANT_VERB.storeAdmin, { target: 'skill', action: 'create', name: 'x' }, 'ipc')).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    });
});

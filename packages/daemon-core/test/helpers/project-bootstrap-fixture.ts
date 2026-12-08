import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DaemonCommandRouter, type CommandRouterDeps } from '../../src/commands/router.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import type { ProviderModule } from '../../src/providers/contracts.js';
import { listMeshes } from '../../src/config/mesh-config.js';
import { mintMcpSessionCredential, revokeMcpSessionCredential } from '../../src/commands/mcp-command-ingress.js';
import { createAssistantServices, setAssistantServicesForTests } from '../../src/assistant/assistant-services.js';
import { AssistantRegistry, setAssistantRegistryForTests } from '../../src/assistant/assistant-registry.js';
import { handleSendChat } from '../../src/commands/chat-commands.js';
import type { DaemonComponents } from '../../src/boot/daemon-components.js';
import { OutgoingReceiptStore } from '../../src/sessions/outgoing-receipt-store.js';
import { normalizeInputEnvelope } from '../../src/providers/contracts.js';

export function projectBootstrapFixture(options?: { onProviderResolve?: () => void }) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-bootstrap-router-')));
    const workspace = join(dir, 'new-app');
    const previous = process.env.ADHDEV_CONFIG_DIR;
    const previousMcp = process.env.ADHDEV_MCP_SERVER_PATH;
    process.env.ADHDEV_CONFIG_DIR = dir;
    process.env.ADHDEV_MCP_SERVER_PATH = join(dir, 'fixture-mcp.js');
    writeFileSync(process.env.ADHDEV_MCP_SERVER_PATH, '#!/usr/bin/env node\n');
    writeFileSync(join(dir, 'launch-defaults.json'), JSON.stringify({ version: 1, revision: 1, history: [],
        coordinator: { provider: 'claude-cli', revision: 1, setBy: 'owner', setAt: 1 } }));
    const provider: ProviderModule = {
        type: 'claude-cli', name: 'Fixture CLI', category: 'cli', spawn: { command: 'fixture-cli' },
        meshCoordinator: {
            supported: true,
            mcpConfig: { mode: 'auto_import', format: 'claude_mcp_json', path: '.mcp.json', serverName: 'adhdev-mesh' },
            systemPromptInjection: { mode: 'cli_arg', flag: '--append-system-prompt' },
        },
    };
    const daemonId = 'daemon_fixture';
    const sessionId = 'fixture-assistant';
    const coordinatorSessionId = 'fixture-coordinator';
    const requestId = 'mobile-fixture-1';
    const services = createAssistantServices({ configDir: dir });
    const registry = new AssistantRegistry({ configDir: dir });
    setAssistantServicesForTests(services);
    setAssistantRegistryForTests(registry);
    registry.bindSession({ sessionId, cliType: 'fixture', workspace: dir });
    services.inputLog.append(sessionId, 'human');
    const credential = mintMcpSessionCredential({ sessionId, isCoordinator: false });
    const launches: Record<string, unknown>[] = [];
    const messages: Record<string, unknown>[] = [];
    const sends: Record<string, unknown>[] = [];
    let failNextLaunch = false;
    let loseNextLaunchReceipt = false;
    let coordinatorVisible = true;
    let loseNextSendReceipt = false;
    let parkNextSendFlag = false;
    let adapterPaused = false;
    const parkedIds = new Map<string, { text: string; opts?: { messageId?: string } }>();
    const writeObservers = new Map<string, (state: 'started' | 'submitted' | 'uncertain') => void>();
    let coordinator: { getState(): Record<string, unknown> } | undefined;
    const adapter = {
        cliType: provider.type,
        getStatus: () => ({ status: adapterPaused ? 'stopped' : 'idle' }),
        hasQueuedSend: (messageId: string) => parkedIds.has(messageId),
        observeSendWrite: (messageId: string, observer: (state: 'started' | 'submitted' | 'uncertain') => void) => {
            writeObservers.set(messageId, observer);
        },
        sendMessage: async (text: string, opts?: { messageId?: string }) => {
            const id = opts?.messageId;
            if (parkNextSendFlag && id) {
                parkNextSendFlag = false;
                parkedIds.set(id, { text, opts });
                return { status: 'queued' as const, position: parkedIds.size };
            }
            const observer = id ? writeObservers.get(id) : undefined;
            observer?.('started');
            messages.push({ text, ...(opts ?? {}) });
            observer?.('submitted');
            if (id) writeObservers.delete(id);
            return { status: 'delivered' as const };
        },
    };
    const adapters = new Map<string, typeof adapter>();
    const instanceManager = {
        listInstanceIds: () => [...adapters.keys()],
        collectAllStates: () => coordinator ? [coordinator.getState()] : [],
        getByCategory: () => coordinator && coordinatorVisible ? [coordinator] : [],
        getInstance: (id: string) => id === coordinatorSessionId ? coordinator : undefined,
    };
    const chatContext = () => ({
        getProvider: () => provider,
        getCliAdapter: () => adapter,
        currentSession: { sessionId: coordinatorSessionId, transport: 'pty', providerType: provider.type },
        ctx: { adapters, instanceManager },
    }) as Parameters<typeof handleSendChat>[0];
    let chat = chatContext();
    const newRouter = () => {
        const router = new DaemonCommandRouter({
            commandHandler: {
                handleSpec: async (_spec: unknown, args: Record<string, unknown>) => {
                    sends.push(args);
                    const result = await handleSendChat(chat, args);
                    if (loseNextSendReceipt && result.success) {
                        loseNextSendReceipt = false;
                        return { ...result, receiptUnverified: true };
                    }
                    return result;
                },
            },
            cdpManagers: new Map(),
            cliManager: { adapters, launchCli: async (args: Record<string, unknown>) => {
                if (failNextLaunch) {
                    failNextLaunch = false;
                    return { success: false, error: 'Fixture CLI launch failed' };
                }
                launches.push(args);
                adapters.set(coordinatorSessionId, adapter);
                coordinator = {
                    getState: () => ({
                        instanceId: coordinatorSessionId, status: 'idle', workspace: args.dir, settings: args.settings,
                    }),
                };
                if (loseNextLaunchReceipt) {
                    loseNextLaunchReceipt = false;
                    return { success: false, code: 'COMMAND_TIMEOUT' };
                }
                return { success: true, sessionId: coordinatorSessionId };
            } },
            providerLoader: {
                resolveAlias: (name: string) => name,
                resolve: () => { options?.onProviderResolve?.(); return provider; },
                getMeta: () => provider,
                getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            },
            instanceManager,
            detectedIdes: { value: [] }, sessionRegistry: { get: () => undefined }, sessionHostControl: { listSessions: async () => [] },
            statusInstanceId: daemonId, bus: { emit: () => {}, on: () => {} },
        } as unknown as CommandRouterDeps);
        router.attachComponents({ ...router.deps, router } as unknown as DaemonComponents);
        return router;
    };
    let router = newRouter();
    let peerId = 'mobile-owner';
    const tool = (action: string, authenticated = true, plan: Record<string, unknown> = {}) => router.execute('assistant_project_bootstrap', {
        action, requestId, assistantSessionId: sessionId,
        ...(action === 'propose' ? { startRequested: true, name: 'mobile-app', path: workspace, goal: 'Add help text.', stack: 'static-web', ...plan } : {}),
        ...(authenticated ? { mcpSessionCredential: credential } : {}),
    }, 'ipc');
    return {
        dir,
        daemonId,
        workspace,
        launches,
        messages,
        sends,
        loseNextLaunchReceipt: () => { loseNextLaunchReceipt = true; },
        setCoordinatorVisible: (visible: boolean) => { coordinatorVisible = visible; },
        loseNextSendReceipt: () => { loseNextSendReceipt = true; },
        parkNextSend: () => { parkNextSendFlag = true; },
        drainParkedSends: () => {
            for (const [id, entry] of [...parkedIds.entries()]) {
                parkedIds.delete(id);
                const observer = writeObservers.get(id);
                observer?.('started');
                messages.push({ text: entry.text, ...(entry.opts ?? {}) });
                observer?.('submitted');
                writeObservers.delete(id);
            }
        },
        setAdapterPaused: (paused: boolean) => { adapterPaused = paused; },
        persistAcceptanceWithoutDelivery: (meshId: string, planId: string, goal = 'Add help text.') => {
            const receiptStore = new OutgoingReceiptStore(join(dir, 'outgoing-receipts'));
            const promptText = `Work only in this new project folder on the approved first task. Keep publishing, paid resources, account changes, and any Git operations outside the approved setup for separate owner decisions.\n\n${goal}`;
            receiptStore.accept(`assistant:${meshId}:${planId}`, coordinatorSessionId, normalizeInputEnvelope({ text: promptText }));
        },
        restartRouter: () => { parkedIds.clear(); writeObservers.clear(); chat = chatContext(); router = newRouter(); },
        tool,
        failNextCliLaunch: () => { failNextLaunch = true; },
        reconnect: () => { peerId = 'mobile-reconnected'; },
        owner: (args: Record<string, unknown>) => router.execute('assistant_staged_resolve', args, 'p2p', { ownerVerified: true, peerId }),
        untrusted: (args: Record<string, unknown>, source = 'p2p') => router.execute('assistant_staged_resolve', args, source),
        evidence: () => ({ meshes: listMeshes(), hasPage: existsSync(join(workspace, 'index.html')), launches: launches.length, messages: messages.length }),
        close() {
            setAssistantServicesForTests(null);
            setAssistantRegistryForTests(null);
            revokeMcpSessionCredential(sessionId);
            MeshRuntimeStore.resetForTests();
            if (previousMcp === undefined) delete process.env.ADHDEV_MCP_SERVER_PATH;
            else process.env.ADHDEV_MCP_SERVER_PATH = previousMcp;
            if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = previous;
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

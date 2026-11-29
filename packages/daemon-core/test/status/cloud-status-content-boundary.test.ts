import { describe, expect, it } from 'vitest';
import { buildCloudStatusReportPayload } from '../../src/status/reporter.js';
import { projectServerStatusEvent } from '../../src/status/status-event.js';
import { projectDecisionPushEvent } from '../../src/status/decision-push.js';
import { createSessionLifecycleBus } from '../../src/sessions/lifecycle-bus.js';
import { createStatusEventEmitter } from '../../src/status/status-event.js';

/**
 * The server WS control plane must never carry user chat content.
 *
 * ADHDev is P2P-first: chat, commands, screenshots and file ops travel over the
 * WebRTC DataChannel; the server sees auth, signaling and lightweight routing
 * metadata only. `buildCloudStatusReportPayload` IS that boundary for the status
 * path, so these tests are the regression guard for it.
 */

/** A session carrying every content-bearing field a real snapshot can hold. */
function sessionWithContent(overrides: Record<string, unknown> = {}) {
    return {
        id: 'sess-1',
        parentId: null,
        providerType: 'claude-cli',
        providerName: 'Claude Code',
        kind: 'agent',
        transport: 'pty',
        status: 'generating',
        workspace: '/Users/someone/projects/my-app',
        cdpConnected: false,
        surfaceHidden: false,
        muted: false,

        // ── content — none of this may cross to the server ──
        title: 'why is my auth token expiring early',
        lastMessagePreview: 'The bug is in refreshToken() — it compares seconds to ms',
        lastMessageRole: 'assistant',
        lastMessageAt: 1_700_000_000_000,
        lastMessageHash: 'deadbeef',
        summaryMetadata: { items: [{ id: 'branch', value: 'fix/auth-token-ttl' }] },
        runtimeDisplayName: 'my-app — auth refactor',
        runtimeWorkspaceLabel: 'my-app (auth)',
        activeChat: { messages: [{ role: 'user', content: 'secret prompt text' }] },
        settings: { executablePath: '/opt/homebrew/bin/claude' },
        git: { branch: 'fix/auth-token-ttl', dirty: true },
        controlValues: { model: 'opus' },
        // owner-attention park: the message is provider-authored text (P2P only)
        ownerAttention: { stateId: 'consent_banner', message: 'Owner attention: Grok data-retention consent' },
        providerControls: [{ id: 'model', label: 'Model' }],
        meshQueueStats: {
            pending: 1,
            assigned: 0,
            completed: 0,
            failed: 0,
            activeAssignments: [{ id: 'a1', message: 'investigate the token TTL bug' }],
        },
        ...overrides,
    };
}

const CONTENT_FIELDS = [
    'title',
    'lastMessagePreview',
    'lastMessageRole',
    'lastMessageAt',
    'lastMessageHash',
    'summaryMetadata',
    'runtimeDisplayName',
    'runtimeWorkspaceLabel',
    'activeChat',
    'settings',
    'git',
    'controlValues',
    'providerControls',
    'meshQueueStats',
    'ownerAttention',
];

describe('buildCloudStatusReportPayload — server WS content boundary', () => {
    it('omits every content-bearing field from the server payload', () => {
        const [session] = buildCloudStatusReportPayload([sessionWithContent()], undefined, 1).sessions;

        for (const field of CONTENT_FIELDS) {
            expect(session, `"${field}" must not be sent to the server`).not.toHaveProperty(field);
        }
    });

    it('keeps P2P-only assistant role flags off the server payload', () => {
        // Assistant layer §4.6: the assistant flag is dashboard (P2P / local) only.
        const [session] = buildCloudStatusReportPayload([sessionWithContent({ assistant: true, managedByAssistant: true })], undefined, 1).sessions;
        expect(session).not.toHaveProperty('assistant');
        expect(session).not.toHaveProperty('managedByAssistant');
    });

    it('never serializes chat text anywhere in the payload', () => {
        // Belt-and-braces: no nesting, rename, or stray passthrough can smuggle it.
        const payload = buildCloudStatusReportPayload([sessionWithContent()], undefined, 1);
        const wire = JSON.stringify(payload);

        for (const secret of [
            'why is my auth token expiring early',
            'The bug is in refreshToken()',
            'secret prompt text',
            'investigate the token TTL bug',
            'my-app — auth refactor',
            'fix/auth-token-ttl',
        ]) {
            expect(wire, `payload leaked: ${secret}`).not.toContain(secret);
        }
    });

    it('keeps the routing metadata the server needs', () => {
        const [session] = buildCloudStatusReportPayload([sessionWithContent()], undefined, 1).sessions;

        expect(session).toEqual({
            id: 'sess-1',
            parentId: null,
            providerType: 'claude-cli',
            providerName: 'Claude Code',
            kind: 'agent',
            transport: 'pty',
            status: 'generating',
            workspace: '/Users/someone/projects/my-app',
            cdpConnected: false,
            surfaceHidden: false,
            muted: false,
        });
    });

    it('forwards surfaceHidden and muted so the server can gate push notifications', () => {
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ surfaceHidden: true, muted: true })],
            undefined,
            1,
        ).sessions;

        expect(session.surfaceHidden).toBe(true);
        expect(session.muted).toBe(true);
    });

    it('is an allow-list — an unknown future field is dropped, not forwarded', () => {
        // The regression this guards: a deny-list would forward anything new.
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ someFutureContentField: 'a brand new leak' })],
            undefined,
            1,
        ).sessions;

        expect(session).not.toHaveProperty('someFutureContentField');
        expect(JSON.stringify(session)).not.toContain('a brand new leak');
    });

    it('falls back to providerType when providerName is absent', () => {
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ providerName: undefined })],
            undefined,
            1,
        ).sessions;

        expect(session.providerName).toBe('claude-cli');
    });

    it('normalizes missing parentId/workspace to null', () => {
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ parentId: undefined, workspace: undefined })],
            undefined,
            1,
        ).sessions;

        expect(session.parentId).toBeNull();
        expect(session.workspace).toBeNull();
    });

    it('forwards p2p state and timestamp', () => {
        const p2p = { available: true, state: 'connected', peers: 2, screenshotActive: false } as const;
        const payload = buildCloudStatusReportPayload([], p2p, 4242);

        expect(payload.p2p).toEqual(p2p);
        expect(payload.timestamp).toBe(4242);
    });

    it('projects p2p through an allow-list, dropping unknown fields', () => {
        const payload = buildCloudStatusReportPayload([], {
            available: true,
            state: 'connected',
            peers: 1,
            screenshotActive: false,
            // A future/tampered daemon field that is NOT on the allow-list.
            peerAddresses: ['203.0.113.7:51820'],
            lastPeerNote: 'freeform text that must never reach the server',
        } as any, 1);

        expect(payload.p2p).not.toHaveProperty('peerAddresses');
        expect(payload.p2p).not.toHaveProperty('lastPeerNote');
    });
});

/**
 * Phase E (session launch provenance): the server path carries exactly two
 * derived launch fields — `model` (an identifier) and `modelSource` (an enum).
 * The full `launch` record, the thinking level, and any label / free text stay
 * on P2P.
 */
describe('buildCloudStatusReportPayload — status_report snapshot carries no picker text', () => {
    // Scope: the status_report SNAPSHOT path only. The separate status_event path
    // deliberately forwards modalMessage/modalButtons for push (see below).
    it('a waiting_choice session with a live picker adds no question/option text to the status_report payload', () => {
        const picker = { promptId: 'p1', questions: [{ questionId: 'q1', question: 'PICKER-QUESTION-TEXT?', options: [{ label: 'PICKER-OPTION-LABEL' }] }] };
        const withPicker = sessionWithContent({
            status: 'waiting_choice',
            activeInteractivePrompt: picker,
            activeModal: { message: 'PICKER-QUESTION-TEXT?', buttons: ['PICKER-OPTION-LABEL'] },
        });
        const payload = buildCloudStatusReportPayload([withPicker], undefined, 1);
        const wire = JSON.stringify(payload);
        expect(wire).not.toContain('PICKER-QUESTION-TEXT');
        expect(wire).not.toContain('PICKER-OPTION-LABEL');
        const [bare] = buildCloudStatusReportPayload([sessionWithContent({ status: 'waiting_choice' })], undefined, 1).sessions;
        expect(Object.keys(payload.sessions[0]!).sort()).toEqual(Object.keys(bare!).sort());
    });
});

describe('projectServerStatusEvent — documented push exception for picker text', () => {
    // CLAUDE.md "Push notification exception": modalMessage/modalButtons reach the
    // server for agent:waiting_choice so the push is actionable. Pinned, not widened.
    it('forwards only the first-question projection, never the structured prompt', () => {
        const payload = projectServerStatusEvent({
            event: 'agent:waiting_choice',
            interactivePrompt: { promptId: 'p1', questions: [{ question: 'FULL-STRUCT-Q', options: [{ label: 'x' }] }] },
            promptId: 'p1',
            multiSelect: true,
            modalMessage: 'Which approach?',
            modalButtons: ['A', 'B'],
        } as never) as Record<string, unknown> | null;
        expect(payload?.modalMessage).toBe('Which approach?');
        expect(payload?.modalButtons).toEqual(['A', 'B']);
        expect(JSON.stringify(payload)).not.toContain('FULL-STRUCT-Q');
        expect(payload).not.toHaveProperty('interactivePrompt');
        expect(payload).not.toHaveProperty('promptId');
    });

    it('does not truncate modalMessage daemon-side (the 80-char cut is server-side) — pinned so a change is deliberate', () => {
        const long = 'q'.repeat(300);
        const payload = projectServerStatusEvent({ event: 'agent:waiting_choice', modalMessage: long } as never) as Record<string, unknown> | null;
        expect(payload?.modalMessage).toBe(long);
    });

    it('does not bound modalButtons count or length daemon-side (known gap, pinned)', () => {
        const many = Array.from({ length: 40 }, (_, i) => `opt-${i}-${'z'.repeat(200)}`);
        const payload = projectServerStatusEvent({ event: 'agent:waiting_choice', modalButtons: many } as never) as Record<string, unknown> | null;
        expect((payload?.modalButtons as string[]).length).toBe(40);
    });
});

describe('buildCloudStatusReportPayload — launch provenance (Phase E)', () => {
    const launch = {
        sessionId: 'sess-1',
        providerType: 'claude-cli',
        launchedBy: 'dashboard',
        launchedAt: 1,
        workspace: '/Users/someone/projects/my-app',
        model: { requested: 'Opus Label', source: 'user', launchValue: 'opus', history: [{ at: 1, value: 'opus', via: 'launch' }] },
        thinkingLevel: { requested: 'high', source: 'remembered', history: [{ at: 1, value: 'high', via: 'launch' }] },
    };

    it('never forwards the launch record or the thinking level', () => {
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ launch, thinkingLevel: 'high' })],
            undefined,
            1,
        ).sessions;

        expect(session).not.toHaveProperty('launch');
        expect(session).not.toHaveProperty('thinkingLevel');
        expect(JSON.stringify(session)).not.toContain('Opus Label');
    });

    // Pending the requested layer-1 edit in src/status/reporter.ts (owned by
    // workstream B4 during the wiring-unification program): un-skip once
    // `model` / `modelSource` are added to the allow-list there.
    it('forwards model and modelSource', () => {
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ launch, model: 'opus', modelSource: 'user' })],
            undefined,
            1,
        ).sessions;

        expect(session.model).toBe('opus');
        expect(session.modelSource).toBe('user');
    });

    it('drops a free-text model and an unknown modelSource', () => {
        const [session] = buildCloudStatusReportPayload(
            [sessionWithContent({ model: 'why is my auth token expiring early', modelSource: 'attacker text' })],
            undefined,
            1,
        ).sessions;

        expect(session.model).toBeUndefined();
        expect(session.modelSource).toBeUndefined();
        expect(JSON.stringify(session)).not.toContain('why is my auth token');
        expect(JSON.stringify(session)).not.toContain('attacker text');
    });
});

describe('buildCloudStatusReportPayload — p2p transport telemetry', () => {
    const base = { available: true, state: 'connected', peers: 3, screenshotActive: false };

    it('forwards direct/relay transport counters', () => {
        const payload = buildCloudStatusReportPayload([], {
            ...base,
            direct: 2,
            relay: 1,
            unknownTransport: 0,
            directTotal: 7,
            relayTotal: 4,
        } as any, 1);

        expect(payload.p2p).toMatchObject({
            direct: 2,
            relay: 1,
            unknownTransport: 0,
            directTotal: 7,
            relayTotal: 4,
        });
    });

    it('preserves a genuine zero rather than dropping it', () => {
        // "0 relay connections" is a real measurement and must be distinguishable
        // from "this daemon does not report transport at all".
        const payload = buildCloudStatusReportPayload([], { ...base, relay: 0, relayTotal: 0 } as any, 1);

        expect(payload.p2p?.relay).toBe(0);
        expect(payload.p2p?.relayTotal).toBe(0);
    });

    it('omits counters entirely when the daemon does not report them', () => {
        const payload = buildCloudStatusReportPayload([], base, 1);

        expect(payload.p2p).not.toHaveProperty('direct');
        expect(payload.p2p).not.toHaveProperty('relay');
        expect(payload.p2p).not.toHaveProperty('directTotal');
        expect(payload.p2p).not.toHaveProperty('relayTotal');
    });

    it('rejects malformed or negative counters instead of forwarding them', () => {
        const payload = buildCloudStatusReportPayload([], {
            ...base,
            direct: -1,
            relay: Number.NaN,
            directTotal: 'lots',
            relayTotal: null,
        } as any, 1);

        expect(payload.p2p).not.toHaveProperty('direct');
        expect(payload.p2p).not.toHaveProperty('relay');
        expect(payload.p2p).not.toHaveProperty('directTotal');
        expect(payload.p2p).not.toHaveProperty('relayTotal');
    });

    it('carries no peer identifiers — counters only', () => {
        const payload = buildCloudStatusReportPayload([], {
            ...base, direct: 1, relay: 1, directTotal: 1, relayTotal: 1,
        } as any, 1);

        for (const value of Object.values(payload.p2p ?? {})) {
            expect(['number', 'boolean', 'string']).toContain(typeof value);
        }
        // `state` is the only string, and it is a fixed enum-ish connection state.
        expect(typeof payload.p2p?.state).toBe('string');
    });

    it('tolerates a non-array or malformed session list', () => {
        expect(buildCloudStatusReportPayload(undefined, undefined, 1).sessions).toEqual([]);
        expect(buildCloudStatusReportPayload(null, undefined, 1).sessions).toEqual([]);
        expect(() => buildCloudStatusReportPayload([null, undefined], undefined, 1)).not.toThrow();
    });
});

/**
 * seqscribe replication health (design §1.5) rides the same status frame, so it
 * sits behind the same allow-list.
 *
 * The specific leak this guards: seqscribe's own `stats()` is keyed BY TOPIC,
 * and ADHDev topic names embed identifiers — `session.<sessionId>.chat`,
 * `mesh.<meshId>.events`. Forwarding that map would publish the fleet's session
 * and mesh inventory to the server on every heartbeat. Only aggregates cross.
 */
describe('cloud status seqscribe boundary', () => {
    const healthy = {
        topics: 4,
        peers: 2,
        peersReady: 2,
        pendingBucket: 0,
        consumerLagBucket: 1,
        queueBucket: 0,
        fgenAgeBucket: 1,
        quarantined: false,
        authority: true,
        transcriptPublish: false,
        transcriptPublishedBucket: 0,
        transcriptPublishFailedBucket: 0,
        transcriptDedupedBucket: 0,
        transcriptOversizedBucket: 0,
        transcriptDroppedBucket: 0,
    };

    it('omits the field entirely when no seqscribe node is running', () => {
        // Absent must stay distinguishable from "a healthy idle node", so this
        // is omitted rather than zero-filled.
        expect(buildCloudStatusReportPayload([], undefined, 1)).not.toHaveProperty('seqscribe');
        expect(buildCloudStatusReportPayload([], undefined, 1, undefined)).not.toHaveProperty('seqscribe');
    });

    it('forwards the aggregate counters', () => {
        const payload = buildCloudStatusReportPayload([], undefined, 1, healthy as any);
        expect(payload.seqscribe).toEqual(healthy);
    });

    it('drops topic names, peer ids and any other unlisted field', () => {
        const payload = buildCloudStatusReportPayload([], undefined, 1, {
            ...healthy,
            // The shapes a careless widening would forward:
            topicNames: ['session.sess-1.chat', 'mesh.mesh_abc.events'],
            perTopic: { 'session.sess-1.chat': { pending: 3 } },
            peerIds: ['peer-a', 'peer-b'],
            writerId: 'adhdev-0123456789abcdef',
            lastEntryPayload: { text: 'secret prompt text' },
        } as any);

        expect(payload.seqscribe).toEqual(healthy);
        for (const leaked of ['topicNames', 'perTopic', 'peerIds', 'writerId', 'lastEntryPayload']) {
            expect(payload.seqscribe).not.toHaveProperty(leaked);
        }
    });

    it('carries only numbers and booleans — never a string', () => {
        const payload = buildCloudStatusReportPayload([], undefined, 1, healthy as any);
        for (const value of Object.values(payload.seqscribe ?? {})) {
            expect(['number', 'boolean']).toContain(typeof value);
        }
    });

    /**
     * `Object.values` above only walks the TOP level. If a future field were
     * shaped like `Record<string, number>` (e.g. a per-key sync counter), every
     * value it holds would still be a number and the assertion above would pass
     * — while the object's own KEYS could be session ids, mesh ids, or setting
     * names smuggled into the wire payload. This recurses into any nested plain
     * object and asserts its keys are drawn from the fixed field allow-list
     * (i.e. no nested object should exist at all today), so a dynamic-keyed
     * field trips this test instead of silently passing.
     */
    it('never carries an object whose keys are dynamic identifiers, not fixed field names', () => {
        const payload = buildCloudStatusReportPayload([], undefined, 1, healthy as any);
        const seqscribe = payload.seqscribe ?? {};
        const allowedKeys = new Set(Object.keys(healthy));

        function assertNoDynamicKeys(value: unknown, path: string): void {
            if (value === null || typeof value !== 'object') return;
            for (const key of Object.keys(value as Record<string, unknown>)) {
                expect(allowedKeys, `unlisted key "${path}.${key}" — object keys must not carry dynamic identifiers`).toContain(key);
                assertNoDynamicKeys((value as Record<string, unknown>)[key], `${path}.${key}`);
            }
        }

        assertNoDynamicKeys(seqscribe, 'seqscribe');
    });

    it('coerces malformed counters rather than emitting NaN', () => {
        const payload = buildCloudStatusReportPayload([], undefined, 1, {
            topics: Number.NaN,
            peers: -3,
            peersReady: 'two',
            pendingBucket: null,
            consumerLagBucket: 2.7,
            queueBucket: undefined,
            fgenAgeBucket: Infinity,
            quarantined: 'yes',
            authority: 1,
        } as any);

        expect(payload.seqscribe).toEqual({
            topics: 0,
            peers: 0,
            peersReady: 0,
            pendingBucket: 0,
            consumerLagBucket: 2,
            queueBucket: 0,
            fgenAgeBucket: 0,
            // Non-boolean truthy values must not become `true` — only a real
            // boolean says the fleet secret is configured.
            quarantined: false,
            authority: false,
            transcriptPublish: false,
            transcriptPublishedBucket: 0,
            transcriptPublishFailedBucket: 0,
            transcriptDedupedBucket: 0,
            transcriptOversizedBucket: 0,
            transcriptDroppedBucket: 0,
        });
    });

    /**
     * The LOCAL-ONLY replication diagnostics (library P22/P24) that
     * `get_status_metadata` carries and the server must never see.
     *
     * `syncHotspots` is the dangerous one: it pairs a TOPIC NAME — which embeds
     * a session or mesh id — with a PEER ID, which is exactly the fleet-shape
     * leak the rest of this file exists to prevent. `throughput` is raw
     * unbucketed counters, which would additionally defeat the status-frame
     * dedup and turn an idle daemon into a constant transmitter.
     *
     * They are safe only because `buildCloudSeqscribeSummary` is a fixed-key
     * ALLOW-LIST. This test is what keeps it that way: rewriting it as a
     * deny-list, or adding these keys to the forward list, turns it red.
     */
    it('never forwards the local-only P22/P24 diagnostics', () => {
        const payload = buildCloudStatusReportPayload([], undefined, 1, {
            ...healthy,
            applyRejects: 17,
            stalledStreams: 4,
            throughput: {
                intervalMs: 60_000,
                servedEntries: 250,
                servedBytes: 1_048_576,
                appliedEntries: 250,
                appliedBytes: 1_048_576,
                wantRoundsRequested: 12,
                wantRoundsServed: 12,
            },
            syncHotspots: [
                { topic: 'session.sess-1.chat', peerId: 'peer-a', bytes: 1_048_576 },
                { topic: 'mesh.mesh_abc.events', peerId: 'peer-b', bytes: 524_288 },
            ],
            // Stage 4A read-path routing. Local-only for the dedup reason
            // rather than the content one: these are RAW monotonic counters, so
            // forwarding them would make every status frame unique and turn an
            // idle daemon into a constant transmitter.
            readRouting: {
                fromReplica: 412,
                fromLedger: 9,
                fallbacks: { consumer_lag: 7, parity_mismatch: 2 },
            },
            // Transcript trigger attribution + daemon-side stage latencies.
            // Local-only for the dedup reason: per-source raw counters and raw
            // millisecond p50/p95/max would make every heartbeat hash
            // differently. The keys here are a fixed trigger-source enum, never
            // a session id — but the values still must not ride the frame.
            transcriptLatencyDetail: {
                bySource: {
                    pty_output: { triggered: 91, admitted: 41, coalesced: 50, published: 37 },
                    stat_poll: { triggered: 12, admitted: 12, coalesced: 0, published: 3 },
                    status_event: { triggered: 8, admitted: 8, coalesced: 0, published: 6 },
                    post_chat: { triggered: 4, admitted: 4, coalesced: 0, published: 4 },
                    seed: { triggered: 2, admitted: 2, coalesced: 0, published: 2 },
                    unspecified: { triggered: 5, admitted: 5, coalesced: 0, published: 1 },
                },
                stages: {
                    trigger_to_collect: { count: 60, p50: 11.5, p95: 48.25, max: 133.75 },
                    collect_to_publish: { count: 53, p50: 3.5, p95: 9.5, max: 21.5 },
                    trigger_to_publish: { count: 53, p50: 15.5, p95: 57.75, max: 152.25 },
                },
                triggerToPublishBySource: {
                    pty_output: { count: 37, p50: 12.5, p95: 44.75, max: 121.25 },
                    stat_poll: { count: 3, p50: 3007.5, p95: 3019.5, max: 3019.5 },
                },
                notMeasurable: [
                    { stage: 'publish_to_worker_onsnapshot', reason: 'unsynchronized clocks' },
                ],
                since: 1_700_000_555_000,
                uptimeMs: 7_200_000,
            },
            // Transcript-lane zombie-recovery counter — local-only for the
            // dedup reason (raw monotonic counter).
            transcriptLane: {
                zombieRecovered: 2,
            },
            // Vendor SubHub serving counters (2026-09-27 resync storm):
            // raw monotonic counters — local-only for the dedup reason.
            subDelivery: {
                subscribers: 3,
                resyncPending: 1,
                snapsInFlight: 0,
                snapsStarted: 7,
                snapsCompleted: 6,
                snapsAbandoned: 0,
                snapBytes: 987_654_321,
                snapChunksSent: 44,
                snapCacheHits: 2,
                resyncs: 4,
                resyncsBackpressure: 3,
                resyncsOversized: 1,
                resyncWritesCoalesced: 555,
                deltasSent: 1234,
            },
        } as any);

        expect(payload.seqscribe).toEqual(healthy);
        for (const local of [
            'applyRejects',
            'stalledStreams',
            'throughput',
            'syncHotspots',
            'readRouting',
            'transcriptLatencyDetail',
            'transcriptLane',
            'subDelivery',
        ]) {
            expect(payload.seqscribe).not.toHaveProperty(local);
        }
        // Belt and braces: no identifier from the hotspots survives anywhere in
        // the serialized frame, whatever shape a future refactor gives it.
        const wire = JSON.stringify(payload);
        expect(wire).not.toContain('sess-1');
        expect(wire).not.toContain('mesh_abc');
        expect(wire).not.toContain('peer-a');
        // The raw parity detail must not survive under ANY key a future
        // refactor might rename it to: `since` is a wall-clock ms stamp, unique
        // enough that finding it anywhere in the frame means the block leaked.
        expect(wire).not.toContain('1700000000000');
        expect(wire).not.toContain('sessionsRepeated');
        expect(wire).not.toContain('pendingMissingRevisits');
        // Same belt-and-braces for the latency block, under ANY key a future
        // refactor might rename it to. `1700000555000` is its own `since` stamp,
        // and the p95 values are distinctive enough that finding one anywhere in
        // the serialized frame means the distributions leaked.
        expect(wire).not.toContain('1700000555000');
        expect(wire).not.toContain('triggerToPublishBySource');
        expect(wire).not.toContain('pty_output');
        expect(wire).not.toContain('stat_poll');
        expect(wire).not.toContain('trigger_to_publish');
        expect(wire).not.toContain('3019.5');
        expect(wire).not.toContain('notMeasurable');
        expect(wire).not.toContain('987654321');
        expect(wire).not.toContain('resyncWritesCoalesced');
    });
});

/**
 * The turn-sourced `status_event` (agent:generating_completed / agent:stopped,
 * projected from the turn ledger's commit) reads the live provider state to
 * stamp providerType / providerSessionId / workspaceName. That state holds the
 * whole conversation, so this pins that only the identifiers cross — the server
 * leg of `createStatusEventEmitter` is what the cloud host sends on its WS.
 */
describe('turn-sourced status_event — server content boundary', () => {
    const STATE = {
        type: 'claude-cli',
        category: 'cli',
        instanceId: 'sess-1',
        providerSessionId: '3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f',
        workspace: '/Users/someone/projects/my-app',
        status: 'idle',
        settings: { executablePath: '/opt/homebrew/bin/claude' },
        activeChat: {
            id: 'chat-1',
            title: 'why is my auth token expiring early',
            messages: [
                { role: 'user', content: 'secret prompt text' },
                { role: 'assistant', content: 'The bug is in refreshToken() — it compares seconds to ms' },
            ],
            activeModal: { message: 'Allow rm -rf build/?', buttons: ['Yes', 'No'] },
        },
        summaryMetadata: { items: [{ id: 'branch', value: 'fix/auth-token-ttl' }] },
        controlValues: { model: 'opus' },
    };

    function emit(outcome: 'completed' | 'failed' | 'cancelled') {
        const bus = createSessionLifecycleBus();
        const server: any[] = [];
        createStatusEventEmitter(bus, {
            instanceManager: { getInstance: (id: string) => (id === 'sess-1' ? { getState: () => STATE as any } : undefined) },
            sendDashboard: () => {},
            sendServer: (p) => server.push(p),
        });
        bus.emit({ kind: 'turn', at: 1_000, phase: 'started', sessionId: 'sess-1', attemptId: 'a1', generation: 0 } as any);
        bus.emit({ kind: 'turn', at: 31_000, phase: 'committed', sessionId: 'sess-1', attemptId: 'a1', generation: 0, outcome, strength: 'genuine' } as any);
        expect(server).toHaveLength(1);
        return server[0];
    }

    it('completion carries exactly the allow-listed identifiers, flags and duration', () => {
        expect(Object.keys(emit('completed')).sort()).toEqual([
            'duration', 'event', 'muted', 'providerSessionId', 'providerType',
            'surfaceHidden', 'targetSessionId', 'timestamp', 'workspaceName',
        ]);
    });

    it('stop carries the identifiers but no duration', () => {
        expect(Object.keys(emit('failed')).sort()).toEqual([
            'event', 'muted', 'providerSessionId', 'providerType',
            'surfaceHidden', 'targetSessionId', 'timestamp', 'workspaceName',
        ]);
    });

    it('never serializes chat text, titles, modal text or settings from the live state', () => {
        for (const outcome of ['completed', 'cancelled'] as const) {
            const wire = JSON.stringify(emit(outcome));
            for (const needle of [
                'why is my auth token expiring early',
                'secret prompt text',
                'refreshToken',
                'Allow rm -rf build/?',
                'fix/auth-token-ttl',
                'opus',
                '/opt/homebrew/bin/claude',
                'chat-1',
            ]) {
                expect(wire).not.toContain(needle);
            }
        }
    });
});

describe('owner-decision push — widened exception (owner decision D1, 2026-10-28)', () => {
    // CLAUDE.md "Push notification exception": question <=80 chars + <=3 option labels <=24 chars.
    // context / option detail / free text / mission goal+title / chat content never reach the server.
    it('status_report (snapshot path) never carries decision text', () => {
        const wire = JSON.stringify(buildCloudStatusReportPayload([sessionWithContent({ decisions: [{ question: 'DECISION-Q-LEAK' }], ownerDecisions: [{ context: 'DECISION-CTX-LEAK' }] })], undefined, 1));
        expect(wire).not.toContain('DECISION-Q-LEAK');
        expect(wire).not.toContain('DECISION-CTX-LEAK');
    });

    it('projectDecisionPushEvent is an allow-list: a future OwnerDecisionEntry field is dropped', () => {
        const entry = {
            meshId: 'm', missionId: 'x', itemId: 'i', question: 'Ship it?', urgency: 'blocking' as const,
            options: [{ id: 'a', label: 'Yes', detail: 'DETAIL-LEAK' }],
            context: 'CTX-LEAK', missionTitle: 'TITLE-LEAK', futureField: 'FUTURE-LEAK',
        };
        const wire = JSON.stringify(projectDecisionPushEvent(entry as never, 'new'));
        for (const leak of ['DETAIL-LEAK', 'CTX-LEAK', 'TITLE-LEAK', 'FUTURE-LEAK']) expect(wire).not.toContain(leak);
        expect(wire).toContain('Ship it?');
    });
});

describe('procedure skills — no skill or recurring-request data on the status path (design 2026-11-01 §4.5)', () => {
    it('drops skill hints, attached skills, proposals and procedure candidates from the server payload', () => {
        const leak = {
            skillHints: [{ name: 'deploy-verify-checklist', why: 'matched: deploy' }],
            attachedSkills: ['deploy-verify-checklist'],
            skillProposals: [{ excerpt: 'Deploy the preview build then verify' }],
            procedureCandidates: [{ excerpt: 'Deploy the preview build then verify' }],
            skills: [{ name: 'x', attachCount: 3 }],
        };
        const out = buildCloudStatusReportPayload([sessionWithContent(leak)], undefined, 1);
        const text = JSON.stringify(out);
        for (const needle of ['skillHints', 'attachedSkills', 'skillProposals', 'procedureCandidates', 'attachCount', 'Deploy the preview build']) {
            expect(text).not.toContain(needle);
        }
    });

    it('the status / push modules do not import the signal store or the skill matcher', async () => {
        const { readdirSync, readFileSync } = await import('node:fs');
        const { join } = await import('node:path');
        const dir = join(__dirname, '../../src/status');
        for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
            const src = readFileSync(join(dir, f), 'utf-8');
            expect(src, f).not.toMatch(/procedure-signal|skill-match|assistant_procedure_/);
        }
    });
});

describe('projectServerStatusEvent — standing approval policy events are built only by approval-policy/push.ts', () => {
    it('a provider_event cannot smuggle agent:approval_policy_changed / agent:scheduled_digest, nor their bags onto another event', () => {
        expect(projectServerStatusEvent({ event: 'agent:approval_policy_changed', policy: { classesEnabled: ['public_publish'], note: 'leak' } } as never)).toBeNull();
        expect(projectServerStatusEvent({ event: 'agent:scheduled_digest', digest: { template: 'approval_digest', total: 3, text: 'leak' } } as never)).toBeNull();
        const p = projectServerStatusEvent({ event: 'agent:waiting_choice', policy: { classesEnabled: ['public_publish'] }, digest: { template: 'x', total: 1 } } as never) as Record<string, unknown> | null;
        expect(p).not.toHaveProperty('policy');
        expect(p).not.toHaveProperty('digest');
    });
});

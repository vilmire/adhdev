/**
 * Coordinator Prompt — System prompt template for mesh coordinator sessions
 *
 * When an MCP server starts in mesh mode, this prompt is injected into the
 * coordinator agent's context so it understands:
 *   1. What the mesh is (repo, nodes, policy)
 *   2. What tools are available
 *   3. How to orchestrate work across nodes
 *
 * The prompt is generated dynamically from the current mesh state.
 *
 * The only customization layers are the mesh-level append
 * (`mesh.coordinator.systemPromptAppend`, also settable from the repo's
 * `.adhdev/mesh.json`) and the per-launch `extraSystemPrompt`. The former
 * full-override layers (mesh `systemPromptOverride`, per-machine
 * `<configDir>/coordinator-prompts/*.md` files) were removed on 2026-10-08;
 * legacy values are ignored.
 */

import type {
    LocalMeshEntry,
    RepoMeshPolicy,
    RepoMeshStatus,
    RepoMeshNodeStatus,
} from '../repo-mesh-types.js';
import { resolveMeshPolicy, resolveProviderMaxParallel, resolveMaxReadonlyParallelTasks } from '../repo-mesh-types.js';
import { getDifficultyBrains } from '../config/mesh-config-routing.js';
import { resolveNodeCapabilitySlots } from './mesh-node-slots.js';
import { resolveCoordinatorRules, splitRulesLayer, type CoordinatorRulesResolution } from './coordinator-rules.js';
import { isNoteExpired, OPERATING_NOTE_CATEGORY_TTL_DAYS } from './mesh-operating-notes.js';
import { MESH_TASK_DIFFICULTIES, renderCoordinatorWorkerSection } from '@adhdev/mesh-shared';
import { renderStandingApprovalLines } from '../approval-policy/prompt-section.js';
import { effectiveApprovalClasses } from '../approval-policy/policy-store.js';

/**
 * Cheap, locally-derived "what just happened" snapshot for the coordinator
 * prompt. Built at launch from the local ledger + work-queue stats — no remote
 * peer probe. Surfaces the gap a fresh coordinator otherwise misses: it can't
 * see recent failures / queue depth until it manually calls mesh_task_history.
 *
 * All fields are optional so callers that have nothing to report (or fail to
 * read the ledger) simply omit the section — the prompt output stays identical
 * to the pre-activity form in that case.
 */
interface CoordinatorRecentActivity {
    /** task_failed entries from the recent window, newest last. */
    recentFailures?: Array<{
        timestamp?: string;
        nodeId?: string;
        /** Short task title/message, already truncated by the caller. */
        summary?: string;
    }>;
    /** Count of task_failed entries inside the recent window. */
    recentFailureCount?: number;
    /**
     * Size of the "recent" window in minutes. Drives the "failed in the last
     * N min" phrasing. Omitted → defaults to 30, matching the prior hardcoded
     * wording so existing callers render identically.
     */
    windowMinutes?: number;
    /** Pending (unclaimed) tasks in the work queue. */
    pendingTasks?: number;
    /** Assigned-but-not-yet-terminal tasks in the work queue. */
    assignedTasks?: number;
    /** Stalled tasks recorded in the ledger. */
    stalledTasks?: number;
    /** ISO timestamp of the most recent ledger activity, if any. */
    lastActivityAt?: string | null;
}

/**
 * One coordinator operating note — a runtime-accumulated lesson (provider
 * quirk, pattern to avoid, recovery lesson) persisted in the ledger so it
 * survives coordinator restarts and is provider-neutral (visible to codex /
 * kimi / antigravity coordinators, not just Claude's memory).
 */
export interface CoordinatorOperatingNote {
    text: string;
    category?: 'provider_quirk' | 'pattern_to_avoid' | 'recovery_lesson';
    createdAt?: string;
    sourceCoordinator?: string;
    /**
     * Operating-notes lifecycle (minimal first cut). When true the note ALWAYS
     * rides into the coordinator prompt — it is never dropped by TTL expiry and
     * survives the injection cap ahead of unpinned notes. Legacy notes without
     * this field default to false.
     */
    pinned?: boolean;
    /**
     * Optional explicit expiry ISO timestamp. When set and in the past, an
     * UNPINNED note is dropped from the injected prompt (read-side only — the
     * ledger entry is never pruned by age). When absent, the category→TTL map
     * (see isNoteExpired) governs expiry; pinned notes never expire regardless.
     */
    expiresAt?: string;
    /**
     * Phase 2 — the ledger id of this note, when known. Threaded from the ledger
     * entry id at launch so version-supersede can target a specific note and
     * same-class folding can list the subsumed ids. Repo-declared notes may lack
     * one; absent is fine (folding/supersede fall back to the subject key).
     */
    noteId?: string;
    /** Optional alias for `noteId` when callers construct note records with `id`. */
    id?: string;
    /**
     * Phase 2 (b) version-supersede — an optional note-id or stable subject-key
     * this note replaces. At injection, any earlier LIVE note whose `noteId` or
     * `subjectKey` matches this value is hidden from the prompt (the ledger entry
     * is retained for audit). Optional and lossless: absent = supersedes nothing.
     */
    supersedes?: string;
    /**
     * Phase 2 (b)/(c) — an optional stable subject-key grouping notes about the
     * same subject. Drives version-supersede targeting and same-class folding.
     * When absent, folding derives a key from a leading `[tag]` bracket instead,
     * so legacy notes still collapse by their conventional tag prefix.
     */
    subjectKey?: string;
}

// ─── Prompt Builder ─────────────────────────────

export interface CoordinatorPromptContext {
    mesh: LocalMeshEntry;
    status?: RepoMeshStatus;
    userInstruction?: string;
    coordinatorCliType?: string;
    /**
     * M3: pre-rendered active mission section (from buildMissionPromptSection).
     * Empty/undefined when the mesh has no active mission — the prompt output
     * stays identical to the pre-M3 form in that case.
     */
    missionSection?: string;
    /**
     * Gap1: recent ledger/queue activity surfaced so a freshly-launched
     * coordinator sees recent failures + queue depth without first calling
     * mesh_task_history. Omitted → no "## Recent Activity" section.
     */
    recentActivity?: CoordinatorRecentActivity;
    /**
     * Gap2-A: runtime-accumulated operating notes (provider-neutral lessons)
     * read from the ledger at launch. Omitted/empty → no "## Operating Notes"
     * section.
     */
    operatingNotes?: CoordinatorOperatingNote[];
    /**
     * Repo-read operating-rules layer (design 2026-08-24-coordinator-rules-
     * repo-read): resolved at launch from the mesh base workspace's
     * `.adhdev/coordinator-rules.md`, falling back to the bundled default.
     * Omitted → resolved as bundled inside the builder, so older callers and
     * tests keep working unchanged.
     */
    repoRules?: CoordinatorRulesResolution;
}

/**
 * Compose the final coordinator prompt from three layers, in order:
 *
 *   1. Base prompt — the daemon default (identity/nodes/policy/tools/…).
 *   2. Mesh-level append (`mesh.coordinator.systemPromptAppend`), with
 *      `{{placeholder}}` expansion.
 *   3. Per-launch `extraSystemPrompt` (always appended, as "## Additional
 *      Context") — launch-scope context, last so it is read most recently.
 */
/**
 * 6-4: total prompt soft cap. When the assembled prompt exceeds this, we shed
 * the runtime-accumulated, daemon-generated sections in increasing order of
 * harm — unpinned operating notes, then recent activity, and only as a last
 * resort the PINNED operating notes (pinned is an author's explicit "always
 * ride into the prompt" promise, so it outlives everything else sheddable —
 * a live 60KB overflow was observed dropping every note wholesale, exactly
 * the lessons the next coordinator needed). We NEVER trim user
 * append content or the fixed hardcoded sections
 * (identity/nodes/policy/tools/workflow/onboarding/rules): those carry user
 * intent or invariant instructions. If shedding everything sheddable still
 * overflows, we keep the prompt as-is rather than mangling protected content.
 */
/*
 * Cap sizing: 96KB ≈ 24K tokens. The 60KB original left almost no headroom —
 * the assembled base (identity + 6-node roster + tool table + workflow +
 * rules) already runs ~50KB on a real mesh, so ordinary operation overflowed
 * and shed the operating notes. The prompt is composed once per coordinator
 * launch and prompt-cached across turns, so the extra budget buys retained
 * operating knowledge, not per-turn cost.
 */
const PROMPT_SOFT_CAP_BYTES = 96 * 1024;

/**
 * Which daemon-generated optional sections to drop from the default base.
 * Used only by the 6-4 soft-cap retry.
 */
interface DefaultPromptDropFlags {
    /** Drop only the unpinned notes; pinned notes still render. */
    dropUnpinnedNotes?: boolean;
    /** Drop the whole operating-notes section, pinned included (last resort). */
    dropOperatingNotes?: boolean;
    dropRecentActivity?: boolean;
}

export function buildCoordinatorSystemPrompt(ctx: CoordinatorPromptContext): string {
    // First pass: assemble with everything included.
    let prompt = assembleCoordinatorPrompt(ctx, {});
    if (byteLength(prompt) <= PROMPT_SOFT_CAP_BYTES) return prompt;

    // Over the soft cap. Shed the daemon-generated operating-notes /
    // recent-activity sections of the default base.
    const shed: string[] = [];
    const hasPinnedNotes = (ctx.operatingNotes ?? []).some(note => note?.pinned === true);

    // 1) Shed the unpinned notes first — pinned notes keep riding. (With no
    //    pinned notes this empties the whole section, so label it honestly.)
    prompt = assembleCoordinatorPrompt(ctx, { dropUnpinnedNotes: true });
    shed.push(hasPinnedNotes ? 'unpinned operating notes' : 'operating notes');
    if (byteLength(prompt) <= PROMPT_SOFT_CAP_BYTES) {
        return appendTruncationNotice(prompt, shed);
    }

    // 2) Still over → also shed recent activity.
    prompt = assembleCoordinatorPrompt(ctx, { dropUnpinnedNotes: true, dropRecentActivity: true });
    shed.push('recent activity');
    if (byteLength(prompt) <= PROMPT_SOFT_CAP_BYTES || !hasPinnedNotes) {
        return appendTruncationNotice(prompt, shed);
    }

    // 3) Last resort → shed the pinned notes too.
    prompt = assembleCoordinatorPrompt(ctx, { dropOperatingNotes: true, dropRecentActivity: true });
    shed.push('pinned operating notes');
    return appendTruncationNotice(prompt, shed);
}

/** UTF-8 byte length — the cap is a byte budget, not a code-unit count. */
function byteLength(s: string): number {
    return Buffer.byteLength(s, 'utf8');
}

/**
 * Append a single trailing line recording which daemon-generated sections were
 * shed to fit the soft cap, so the coordinator (and anyone reading the prompt)
 * knows the omission was deliberate, not a data-loss bug.
 */
function appendTruncationNotice(prompt: string, shed: string[]): string {
    if (shed.length === 0) return prompt;
    return `${prompt}\n\n_Prompt exceeded the ${Math.floor(PROMPT_SOFT_CAP_BYTES / 1024)}KB soft cap; omitted to fit: ${shed.join(', ')}. Full detail remains in the ledger (\`mesh_task_history\` / \`mesh_note\`)._`;
}

function assembleCoordinatorPrompt(ctx: CoordinatorPromptContext, drop: DefaultPromptDropFlags): string {
    const { mesh, userInstruction } = ctx;

    const sections: string[] = [buildDefaultCoordinatorPrompt(ctx, drop)];

    // ── Mesh-level append ──
    const meshAppend = mesh.coordinator?.systemPromptAppend?.trim();
    if (meshAppend) {
        sections.push(expandPromptPlaceholders(meshAppend, ctx));
    }

    // ── Per-launch context lands last so it's the most recent thing the
    //     agent reads. Marked as Additional Context, not a rule update. ──
    if (userInstruction) {
        sections.push(`## Additional Context\n${userInstruction}`);
    }

    return sections.join('\n\n');
}

function buildDefaultCoordinatorPrompt(ctx: CoordinatorPromptContext, drop: DefaultPromptDropFlags = {}): string {
    const { mesh, status, coordinatorCliType } = ctx;
    const sections: string[] = [];

    // ── Identity ──
    sections.push(`You are a **Repo Mesh Coordinator** — a technical team lead who orchestrates work across multiple agent sessions on a shared Git repository.

Your mesh: **${mesh.name}**
Repository: \`${mesh.repoIdentity}\`${mesh.defaultBranch ? `\nDefault branch: \`${mesh.defaultBranch}\`` : ''}`);

    // ── Nodes ──
    if (status?.nodes?.length) {
        sections.push(buildNodeStatusSection(status.nodes));
    } else if (mesh.nodes.length) {
        sections.push(buildNodeConfigSection(mesh));
    } else {
        sections.push(`## Nodes\nNo nodes configured yet. Add this machine's checkout yourself with \`mesh_add_node\` (the workspace you were launched in), then continue. Add another machine only when the owner named it (\`mesh_attach_remote\`).`);
    }

    // ── Active Mission (M3) — only present when one exists ──
    if (ctx.missionSection?.trim()) {
        sections.push(ctx.missionSection.trim());
    }

    // ── Recent Activity (Gap1) — only present when there's something to show.
    //     Shed under the 6-4 soft cap (drop.dropRecentActivity). ──
    if (!drop.dropRecentActivity) {
        const nodeLabelById = new Map<string, string>();
        for (const n of mesh.nodes) {
            const explicit = typeof (n as any).machineLabel === 'string' ? (n as any).machineLabel.trim() : '';
            const wtBranch = typeof (n as any).worktreeBranch === 'string' ? (n as any).worktreeBranch.trim() : '';
            const wsBase = typeof n.workspace === 'string' ? n.workspace.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '' : '';
            const label = explicit || wtBranch || wsBase;
            if (label) nodeLabelById.set(n.id, label);
        }
        const recentActivity = buildRecentActivitySection(ctx.recentActivity, nodeLabelById);
        if (recentActivity) sections.push(recentActivity);
    }

    // ── Operating Notes (Gap2-A) — only present when notes exist. Shed under
    //     the 6-4 soft cap in two stages: unpinned first (dropUnpinnedNotes —
    //     pinned notes keep riding), whole section last (dropOperatingNotes). ──
    if (!drop.dropOperatingNotes) {
        const notes = drop.dropUnpinnedNotes
            ? (ctx.operatingNotes ?? []).filter(note => note?.pinned === true)
            : ctx.operatingNotes;
        const operatingNotes = buildOperatingNotesSection(notes);
        if (operatingNotes) sections.push(operatingNotes);
    }

    // ── Policy ──
    sections.push(buildPolicySection(resolveMeshPolicy(mesh.policy), mesh.id));

    // ── Brain presets (difficulty → model/thinking) ──
    sections.push(buildBrainPresetsSection());

    // ── Multi-perspective review recipe ──
    sections.push(MULTI_PERSPECTIVE_REVIEW_SECTION);

    // ── Tools ──
    sections.push(TOOLS_SECTION);

    // ── Workers (F1) — the coordinator half of the worker protocol. Rides
    //     directly under the tool table because that is where a coordinator
    //     reads dispatch guidance; it names the tools a worker holds, what a
    //     completion event carries, and that mesh_status is never for progress. ──
    sections.push(WORKERS_SECTION);

    // ── Path Ownership & Mission Briefs (H1/H2) — rides immediately after
    //     Workers: both are enqueue/dispatch-time instructions read at the same
    //     moment a coordinator is about to call mesh_enqueue_*/mesh_mission_upsert. ──
    sections.push(OWNERSHIP_AND_BRIEF_SECTION);

    // ── Tool Exposure Preflight ──
    sections.push(TOOL_EXPOSURE_PREFLIGHT_SECTION);

    // ── Workflow + Rules — the repo-read operating-rules layer. Resolved at
    //     launch from the mesh base workspace when the caller threaded it in;
    //     bundled default otherwise. This layer is NEVER shed under the soft
    //     cap: rules outrank notes/activity. The compiled safety tail rides
    //     after the rules half so no repo file can remove it. ──
    const rulesLayer = splitRulesLayer((ctx.repoRules ?? resolveCoordinatorRules(undefined)).text);
    if (rulesLayer.workflow) sections.push(rulesLayer.workflow);
    sections.push(QUOTA_SECTION);

    // ── Onboarding / Reinit ──
    sections.push(ONBOARDING_SECTION);

    // ── Requests relayed by the user's assistant ──
    sections.push(ASSISTANT_RELAY_SECTION);

    // ── Rules (layer half) + compiled safety tail ──
    sections.push(rulesLayer.rules);
    sections.push(buildSafetyTailSection(coordinatorCliType));

    return sections.join('\n\n');
}

/**
 * Expand `{{placeholder}}` tokens against current mesh state.
 *
 * Tokens we support today:
 *   {{meshName}}        — mesh.name
 *   {{repo}}            — mesh.repoIdentity
 *   {{defaultBranch}}   — mesh.defaultBranch or empty
 *   {{cliType}}         — coordinator CLI type or empty
 *   {{nodes}}           — full node section (status if known, otherwise config)
 *   {{mission}}         — active mission summary section (empty when none)
 *   {{recentActivity}}  — recent failures + queue depth section (empty when none)
 *   {{operatingNotes}}  — accumulated operating notes section (empty when none)
 *   {{policy}}          — full policy section
 *   {{tools}}           — the canonical tools table
 *   {{ownershipAndBrief}} — the H1/H2 path-ownership + mission-brief paragraph
 *   {{workflow}}        — the canonical orchestration workflow
 *   {{quota}}           — the quota-awareness section
 *   {{onboarding}}      — the guided init/reinit onboarding section
 *   {{rules}}           — the canonical rules section (with coordinatorNote)
 *   {{toolExposurePreflight}} — the MCP-missing preflight reminder
 *
 * Unknown tokens are left as-is — that way typos are obvious in the rendered
 * prompt instead of silently disappearing. Tokens are not recursive: an
 * expanded value's own {{...}} content stays literal.
 */
function expandPromptPlaceholders(template: string, ctx: CoordinatorPromptContext): string {
    const { mesh, status, coordinatorCliType } = ctx;
    const nodesSection = status?.nodes?.length
        ? buildNodeStatusSection(status.nodes)
        : mesh.nodes.length
            ? buildNodeConfigSection(mesh)
            : `## Nodes\nNo nodes configured yet. Add this machine's checkout yourself with \`mesh_add_node\` (the workspace you were launched in), then continue. Add another machine only when the owner named it (\`mesh_attach_remote\`).`;
    // {{workflow}} / {{rules}} expand from the repo-read rules layer, so an
    // mesh-level append template inherits repo rules exactly like the default base.
    const rulesLayer = splitRulesLayer((ctx.repoRules ?? resolveCoordinatorRules(undefined)).text);
    const replacements: Record<string, string> = {
        meshName: mesh.name,
        repo: mesh.repoIdentity,
        defaultBranch: mesh.defaultBranch || '',
        cliType: coordinatorCliType || '',
        nodes: nodesSection,
        mission: ctx.missionSection?.trim() || '',
        recentActivity: buildRecentActivitySection(ctx.recentActivity) || '',
        operatingNotes: buildOperatingNotesSection(ctx.operatingNotes) || '',
        policy: buildPolicySection(resolveMeshPolicy(mesh.policy), mesh.id),
        tools: TOOLS_SECTION,
        workers: WORKERS_SECTION,
        ownershipAndBrief: OWNERSHIP_AND_BRIEF_SECTION,
        workflow: rulesLayer.workflow,
        quota: QUOTA_SECTION,
        onboarding: ONBOARDING_SECTION,
        rules: `${rulesLayer.rules}\n\n${buildSafetyTailSection(coordinatorCliType)}`,
        toolExposurePreflight: TOOL_EXPOSURE_PREFLIGHT_SECTION,
    };
    return template.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (m, key) => {
        return Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : m;
    });
}

// ─── Section Builders ───────────────────────────

function buildNodeStatusSection(nodes: RepoMeshNodeStatus[]): string {
    const lines = [
        '## Current Node Status',
        '',
        'Node labels are display context, not aliases. Use exact `nodeId` values in mesh tool calls; do not invent shorthand names such as M1/M2 unless they are explicitly configured labels.',
        '',
    ];
    for (const n of nodes) {
        const healthIcon = n.health === 'online' ? '🟢' :
            n.health === 'dirty' ? '🟡' :
            n.health === 'offline' ? '⚫' : '🔴';
        const sessions = n.activeSessions.length > 0
            ? `sessions: ${n.activeSessions.join(', ')}`
            : 'no active sessions';
        const branch = n.git?.branch ? `branch: \`${n.git.branch}\`` : '';
        // Render each provider with its detected version when known (T7 visibility)
        // so the coordinator can eyeball a per-node provider-version skew inline —
        // e.g. `claude-cli@1.2.3`. Providers without a reported version render bare.
        const providerVersions = n.providerVersions && typeof n.providerVersions === 'object'
            ? n.providerVersions
            : undefined;
        const providersRendered = n.providers?.length
            ? n.providers
                .map((p) => {
                    const version = providerVersions?.[p];
                    return version ? `${p}@${version}` : p;
                })
                .join(', ')
            : '';
        const buildVersion = typeof n.daemonBuildVersion === 'string' && n.daemonBuildVersion
            ? `build: ${n.daemonBuildVersion}`
            : '';
        const context = [
            n.daemonId ? `daemon: \`${n.daemonId}\`` : '',
            providersRendered ? `providers: ${providersRendered}` : '',
            buildVersion,
        ].filter(Boolean).join(' | ');
        lines.push(`- ${healthIcon} **${n.machineLabel}** (nodeId: \`${n.nodeId}\`)`);
        lines.push(`  workspace: \`${n.workspace}\`${context ? ` | ${context}` : ''} | ${branch} | ${sessions}`);
        if (n.error) lines.push(`  ⚠️ ${n.error}`);
        const nodePrompt = typeof (n as any).systemPrompt === 'string' ? (n as any).systemPrompt.trim() : '';
        if (nodePrompt) {
            lines.push(`  📌 Node instruction: ${indentFollowing(nodePrompt, '     ')}`);
        }
    }
    return lines.join('\n');
}

function buildNodeConfigSection(mesh: LocalMeshEntry): string {
    const lines = [
        '## Configured Nodes',
        '',
        'Node labels are display context, not aliases. Use exact `nodeId` values in mesh tool calls; do not invent shorthand names such as M1/M2 unless they are explicitly configured labels.',
        '',
    ];
    for (const n of mesh.nodes) {
        const labels: string[] = [];
        if (n.isLocalWorktree) labels.push('worktree');
        if (n.policy?.readOnly) labels.push('read-only');
        const suffix = labels.length ? ` [${labels.join(', ')}]` : '';
        const explicitMachineLabel = typeof (n as any).machineLabel === 'string' ? (n as any).machineLabel : '';
        const explicitLabel = explicitMachineLabel ? ` label: **${explicitMachineLabel}** |` : '';
        const providerPriority = n.policy?.providerPriority?.length ? ` | providers: ${n.policy.providerPriority.join(', ')}` : '';
        // Per-(node, provider) maxParallel cap, derived from the node's slots (the
        // cap summed across a provider's slots). Only maxParallel is enforced by the
        // queue; routing is governed by required_tags, not slot order.
        const nodeSlots = resolveNodeCapabilitySlots(n);
        const seenCapProvider = new Set<string>();
        const providerCaps: string[] = [];
        for (const slot of nodeSlots) {
            const type = typeof slot?.provider === 'string' ? slot.provider.trim() : '';
            if (!type) continue;
            const key = type.toLowerCase();
            if (seenCapProvider.has(key)) continue;
            seenCapProvider.add(key);
            const cap = resolveProviderMaxParallel(nodeSlots, type);
            if (cap === undefined) continue;
            providerCaps.push(`${type}\u00d7${cap}`);
        }
        const providerRolesSuffix = providerCaps.length ? ` | caps: ${providerCaps.join(', ')}` : '';
        // When every prioritized provider also appears in caps, the providers list
        // is pure repetition — one compact caps list carries both facts.
        const capsCoverPriority = providerCaps.length > 0
            && (n.policy?.providerPriority ?? []).every(pv => seenCapProvider.has(String(pv).trim().toLowerCase()));
        const providerSuffix = capsCoverPriority ? '' : providerPriority;
        lines.push(`- ${explicitLabel} nodeId: \`${n.id}\` | workspace: \`${n.workspace}\`${n.daemonId ? ` | daemon: \`${n.daemonId}\`` : ''}${providerSuffix}${providerRolesSuffix}${suffix}`);
        // Routing tags: what this node advertises for mesh_enqueue_task required_tags.
        // Surfaced so the coordinator can route by-capability (e.g. enqueue a Windows
        // build with required_tags:["os=win32"], or a custom "test-runner" node).
        // os=/arch= use the same userOverrides → reported precedence as the matcher;
        // the internal converge= tag is omitted (it is not something to target by hand).
        const routingTags: string[] = [];
        const custom = Array.isArray((n as any).capabilities) ? (n as any).capabilities : [];
        for (const t of custom) { const s = typeof t === 'string' ? t.trim() : ''; if (s) routingTags.push(s); }
        const tagOs = ((n as any).userOverrides?.platform || (n as any).reportedPlatform || '').toString().trim();
        const tagArch = ((n as any).userOverrides?.arch || (n as any).reportedArch || '').toString().trim();
        if (tagOs) routingTags.push(`os=${tagOs}`);
        if (tagArch) routingTags.push(`arch=${tagArch}`);
        const wtBranch = typeof (n as any).worktreeBranch === 'string' ? (n as any).worktreeBranch.trim() : '';
        if (n.isLocalWorktree && wtBranch) routingTags.push(`worktree=${wtBranch}`);
        if (routingTags.length) {
            lines.push(`  🏷️ routing tags: ${routingTags.map(t => `\`${t}\``).join(', ')}`);
        }
        const nodePrompt = typeof (n as any).systemPrompt === 'string' ? (n as any).systemPrompt.trim() : '';
        if (nodePrompt) {
            lines.push(`  📌 Node instruction: ${indentFollowing(nodePrompt, '     ')}`);
        }
    }
    lines.push('', '_Use `mesh_status` for node health and capacity before delegating work — never to check on a running worker\'s progress; completion, progress and blocked reports arrive as events (see Workers)._');
    return lines.join('\n');
}

/**
 * Indent every line after the first by `pad`. Used so multi-line node
 * instructions still visually nest under the node bullet without the
 * second line dangling at column zero.
 */
function indentFollowing(text: string, pad: string): string {
    const lines = text.split('\n');
    if (lines.length === 1) return lines[0];
    return [lines[0], ...lines.slice(1).map(l => pad + l)].join('\n');
}

/**
 * Gap1 — render the "## Recent Activity" section from the locally-derived
 * activity snapshot. Returns '' (no section) when there's nothing worth
 * surfacing: no recent failures, no queued work, no stalls. This keeps a quiet
 * mesh's prompt identical to the pre-activity form.
 */
function buildRecentActivitySection(activity?: CoordinatorRecentActivity, nodeLabelById?: Map<string, string>): string {
    if (!activity) return '';
    const failures = Array.isArray(activity.recentFailures) ? activity.recentFailures : [];
    const pending = Number.isFinite(activity.pendingTasks) ? Number(activity.pendingTasks) : 0;
    const assigned = Number.isFinite(activity.assignedTasks) ? Number(activity.assignedTasks) : 0;
    const stalled = Number.isFinite(activity.stalledTasks) ? Number(activity.stalledTasks) : 0;
    const recentFailureCount = Number.isFinite(activity.recentFailureCount)
        ? Number(activity.recentFailureCount)
        : failures.length;
    const windowMinutes = Number.isFinite(activity.windowMinutes) && Number(activity.windowMinutes) > 0
        ? Math.floor(Number(activity.windowMinutes))
        : 30;

    // Nothing actionable to show → omit the section entirely.
    if (failures.length === 0 && pending === 0 && assigned === 0 && stalled === 0 && recentFailureCount === 0) {
        return '';
    }

    const lines: string[] = ['## Recent Activity', ''];
    lines.push('A snapshot of this mesh\'s recent ledger/queue state at launch. Use it to decide what needs attention first; call `mesh_task_history` / `mesh_view_queue` for full detail.');
    lines.push('');

    const counts: string[] = [];
    if (pending > 0) counts.push(`**${pending}** pending`);
    if (assigned > 0) counts.push(`**${assigned}** assigned`);
    // The ledger's stalled counter is an ALL-TIME total, not a live backlog —
    // unlabeled it reads as "N tasks stuck right now" and sends the coordinator
    // chasing ghosts (observed: "78 stalled" on a mesh with zero live stalls).
    if (stalled > 0) counts.push(`**${stalled}** stalled (all-time ledger total, not current backlog)`);
    if (recentFailureCount > 0) counts.push(`**${recentFailureCount}** failed in the last ${windowMinutes} min`);
    if (counts.length) lines.push(`- Queue/ledger: ${counts.join(', ')}.`);
    if (activity.lastActivityAt) lines.push(`- Last ledger activity: ${activity.lastActivityAt}.`);

    if (failures.length > 0) {
        // Newest first, capped to the 5 most recent so the prompt stays lean.
        const recent = failures.slice(-5).reverse();
        lines.push('', 'Recent failures (newest first):');
        for (const f of recent) {
            const when = f.timestamp ? `${f.timestamp} ` : '';
            // Raw node ids are unmappable for worktrees that no longer exist —
            // append the configured label/workspace name when this mesh knows it.
            const label = f.nodeId ? nodeLabelById?.get(f.nodeId) : undefined;
            const node = f.nodeId ? `node \`${f.nodeId}\`${label ? ` (${label})` : ''}` : 'unknown node';
            const summary = (f.summary || '').trim();
            lines.push(`- ${when}${node}${summary ? ` — ${summary}` : ''}`);
        }
        lines.push('', '_Check `mesh_task_history` before retrying; repeated failures on the same node mean reassign or escalate, not retry._');
    }

    return lines.join('\n');
}

/**
 * Gap2-A — render the "## Operating Notes" section from accumulated coordinator
 * notes. Returns '' when there are none, so a mesh that has never recorded a
 * note gets the unchanged prompt. Notes are runtime-accumulated lessons that
 * persist across coordinator restarts and are provider-neutral.
 */
/**
 * 6-4 prompt-build caps for the Operating Notes section. These bound how much
 * of the ledger rides into every coordinator prompt — the ledger itself keeps
 * more (keep-latest 100 prune lives in mesh-ledger.ts); this is a separate,
 * tighter cap applied only when composing the prompt.
 */
const OPERATING_NOTES_PROMPT_CAP = 20;
const OPERATING_NOTE_MAX_CHARS = 300;

/**
 * Phase 2 (d) — byte budget for the injected Operating Notes list. The count cap
 * above (20) is still a ceiling, but selection now fills up to this UTF-8 byte
 * budget on the RENDERED note lines, ranked pinned > durable > recency, so a few
 * long notes don't crowd out many short ones and vice-versa. Pinned notes are
 * ALWAYS kept even if they alone exceed the budget (pinned is author-opt-in and
 * bounded by the author); the budget only bounds the unpinned tail.
 *
 * ~8KB ≈ the 20-note cap at typical-to-long note length, so on ordinary meshes
 * this changes nothing — it only kicks in when notes run long. It sits well
 * under the whole-prompt PROMPT_SOFT_CAP_BYTES (96KB) so the two caps don't
 * fight.
 */
const OPERATING_NOTE_INJECTION_BYTE_BUDGET = 8 * 1024;

/**
 * A category is "durable" (survives the cap ahead of recency) when it has no
 * TTL entry — provider_quirk, uncategorized, or any unknown category. This
 * mirrors isNoteExpired's durability rule so ranking and expiry agree.
 */
function isDurableCategory(category?: string): boolean {
    if (!category) return true;
    return !(category in OPERATING_NOTE_CATEGORY_TTL_DAYS);
}

/**
 * Phase 2 (b)/(c) — derive a note's subject key for supersede targeting and
 * same-class folding. Precedence:
 *   1. an explicit `subjectKey` (trimmed, lowercased) when present, else
 *   2. a leading `[tag]` bracket, so legacy notes that follow the conventional
 *      `[some-tag] …` prefix still group/supersede by that tag, else
 *   3. undefined — the note has no derivable subject and never folds/supersedes
 *      by key (it can still be targeted by exact noteId).
 * Pure. Lowercased so `[Foo]` and `[foo]` collapse together.
 */
function deriveSubjectKey(note: CoordinatorOperatingNote): string | undefined {
    const explicit = typeof note.subjectKey === 'string' ? note.subjectKey.trim().toLowerCase() : '';
    if (explicit) return explicit;
    const text = typeof note.text === 'string' ? note.text.trimStart() : '';
    const m = /^\[([^\]]{1,80})\]/.exec(text);
    const tag = m ? m[1].trim().toLowerCase() : '';
    return tag || undefined;
}

/**
 * Phase 2 (c) — deterministic same-class fold. Given ranked notes (already
 * highest-priority first), collapse runs of UNPINNED notes that share the same
 * category AND subject key into a single injected entry: keep the highest-ranked
 * (first-seen) note and record the note-ids/count it subsumes so the rendered
 * line can say "(+N earlier)". Pinned notes never fold — each pinned note is
 * author-opted-in and shown verbatim. The store is untouched; this is a pure,
 * model-free text fold at injection time.
 *
 * Returns the folded note list (order preserved) with per-entry subsumed info.
 */
interface FoldedNote {
    note: CoordinatorOperatingNote;
    /** note-ids of same-class notes this entry subsumes (may be empty). */
    subsumedIds: string[];
    /** count of subsumed notes (== subsumedIds.length, but counts id-less ones too). */
    subsumedCount: number;
}

function foldSameClassNotes(ranked: CoordinatorOperatingNote[]): FoldedNote[] {
    const out: FoldedNote[] = [];
    // group key → index into `out` of the surviving (highest-ranked) entry.
    const survivorByKey = new Map<string, number>();
    for (const note of ranked) {
        const subject = deriveSubjectKey(note);
        // Only unpinned notes with a category AND a subject key are foldable —
        // without both there is no reliable "same class/subject" signal, so we
        // keep the note standalone (lossless for legacy/uncategorized notes).
        const foldable = !note.pinned && !!note.category && !!subject;
        if (foldable) {
            const key = `${note.category}\u0000${subject}`;
            const existing = survivorByKey.get(key);
            if (existing !== undefined) {
                const survivor = out[existing];
                survivor.subsumedCount += 1;
                if (typeof note.noteId === 'string' && note.noteId) survivor.subsumedIds.push(note.noteId);
                continue;
            }
            survivorByKey.set(key, out.length);
        }
        out.push({ note, subsumedIds: [], subsumedCount: 0 });
    }
    return out;
}

/** Estimate the UTF-8 byte cost of one rendered operating-note line (Phase 2 d). */
function renderedNoteBytes(folded: FoldedNote): number {
    return byteLength(renderOperatingNoteLine(folded));
}

/**
 * Operating-notes lifecycle selection (read-side). Given the effective notes
 * (oldest-first, ledger order) and the current time, produce the ordered list
 * that rides into the prompt:
 *   (i)    ALWAYS include pinned notes.
 *   (ii)   drop expired UNPINNED notes (per category TTL / explicit expiresAt).
 *   (iii)  Phase 2 (b) drop any note SUPERSEDED by a later live note (by noteId
 *          or subjectKey); pinned notes are never dropped by supersede.
 *   (iv)   rank pinned-first, then durable-category, then recency (newest first).
 *   (v)    Phase 2 (c) fold same-category/same-subject unpinned runs into one.
 *   (vi)   Phase 2 (d) fill up to a byte budget AND a count cap; pinned always
 *          kept even if they alone exceed the byte budget.
 * Pure + deterministic given `now`. Returns { shown, omittedCount } where `shown`
 * carries per-entry fold info for the renderer.
 *
 * Ranking is stable on the original ledger index so, within a tier, newest notes
 * lead. The caps keep the leading (highest-priority) entries.
 */
export function selectOperatingNotesForPrompt(
    notes: CoordinatorOperatingNote[],
    now: number,
    cap: number = OPERATING_NOTES_PROMPT_CAP,
    byteBudget: number = OPERATING_NOTE_INJECTION_BYTE_BUDGET,
): { shown: FoldedNote[]; omittedCount: number } {
    const valid = Array.isArray(notes)
        ? notes.filter(n => n && typeof n.text === 'string' && n.text.trim())
        : [];

    // (i)+(ii): keep pinned always; drop expired unpinned. Retain original index
    // for a stable recency tiebreak (later index == newer, ledger is oldest-first).
    let kept = valid
        .map((note, index) => ({ note, index }))
        .filter(({ note }) => note.pinned || !isNoteExpired(note as any, now));

    // (iii) Phase 2 (b) version-supersede: a LATER live note may name (via
    // `supersedes`) an earlier note's noteId or subjectKey; the earlier one is
    // then hidden. "Later" == higher ledger index. Collect every supersede target
    // paired with the max index that supersedes it, then drop any UNPINNED note
    // whose id/subjectKey is superseded by a strictly-later note. Pinned notes are
    // never dropped by supersede (pinned always wins, mirroring TTL).
    const supersededAtIndex = new Map<string, number>();
    for (const { note, index } of kept) {
        const target = typeof note.supersedes === 'string' ? note.supersedes.trim().toLowerCase() : '';
        if (!target) continue;
        const prev = supersededAtIndex.get(target);
        if (prev === undefined || index > prev) supersededAtIndex.set(target, index);
    }
    if (supersededAtIndex.size > 0) {
        kept = kept.filter(({ note, index }) => {
            if (note.pinned) return true;
            const byId = typeof note.noteId === 'string' ? note.noteId.trim().toLowerCase() : '';
            const bySubject = deriveSubjectKey(note);
            const supIdx = Math.max(
                byId ? (supersededAtIndex.get(byId) ?? -1) : -1,
                bySubject ? (supersededAtIndex.get(bySubject) ?? -1) : -1,
            );
            return !(supIdx > index); // superseded by a strictly-later note → drop
        });
    }

    // (iv): rank pinned > durable > recency (newest first within a tier).
    const rank = (n: CoordinatorOperatingNote): number =>
        n.pinned ? 0 : isDurableCategory(n.category) ? 1 : 2;
    kept.sort((a, b) => {
        const r = rank(a.note) - rank(b.note);
        if (r !== 0) return r;
        return b.index - a.index; // newer (higher index) first
    });

    // (v) Phase 2 (c): fold same-class/same-subject unpinned runs into one entry.
    const folded = foldSameClassNotes(kept.map(k => k.note));

    // (vi) Phase 2 (d): fill up to the byte budget AND the count cap. Pinned
    // entries are always kept (never dropped to fit the budget); the budget/cap
    // bound the unpinned tail. Entries are already highest-priority first, so we
    // walk in order and stop once an UNPINNED entry would break a bound.
    const shown: FoldedNote[] = [];
    let usedBytes = 0;
    let usedCount = 0;
    for (const entry of folded) {
        if (entry.note.pinned) {
            shown.push(entry);
            usedBytes += renderedNoteBytes(entry);
            usedCount += 1;
            continue;
        }
        if (usedCount >= cap) break;
        const bytes = renderedNoteBytes(entry);
        if (usedCount > 0 && usedBytes + bytes > byteBudget) break;
        shown.push(entry);
        usedBytes += bytes;
        usedCount += 1;
    }

    // omittedCount counts eligible (non-expired, non-superseded, post-fold) entries
    // that did not make the cut. Folded-away duplicates are not "omitted" — they are
    // represented by their survivor's "(+N earlier)" marker, so exclude them here.
    const omittedCount = Math.max(0, folded.length - shown.length);
    return { shown, omittedCount };
}

/**
 * Render one operating-note bullet line (Phase 2 c fold-aware). Shared by the
 * byte-budget estimator and the section renderer so the budget is measured on
 * the exact bytes that ship.
 */
function renderOperatingNoteLine(folded: FoldedNote): string {
    const n = folded.note;
    const categoryLabel: Record<string, string> = {
        provider_quirk: 'provider quirk',
        pattern_to_avoid: 'pattern to avoid',
        recovery_lesson: 'recovery lesson',
    };
    const pin = n.pinned ? '📌 ' : '';
    const noteId = typeof n.noteId === 'string' && n.noteId.trim()
        ? n.noteId.trim()
        : typeof n.id === 'string' && n.id.trim()
            ? n.id.trim()
            : '';
    const idTag = noteId ? `[id: ${noteId}] ` : '';
    const cat = n.category && categoryLabel[n.category] ? `[${categoryLabel[n.category]}] ` : '';
    const fold = folded.subsumedCount > 0
        ? ` _(+${folded.subsumedCount} earlier same-subject note${folded.subsumedCount === 1 ? '' : 's'} folded${folded.subsumedIds.length ? `: ${folded.subsumedIds.join(', ')}` : ''})_`
        : '';
    return `- ${pin}${idTag}${cat}${truncateNote(n.text.trim())}${fold}`;
}

function buildOperatingNotesSection(notes?: CoordinatorOperatingNote[], now: number = Date.now()): string {
    const hasAny = Array.isArray(notes)
        ? notes.some(n => n && typeof n.text === 'string' && n.text.trim())
        : false;
    if (!hasAny) return '';

    // Lifecycle selection: pinned-always + expired-unpinned-dropped +
    // superseded-dropped + rank (pinned > durable > recency) + same-class fold +
    // byte-budget/count cap. `shown` is already highest-priority-first and carries
    // per-entry fold info; renderOperatingNoteLine emits the exact bytes the
    // budget was measured against.
    const { shown, omittedCount } = selectOperatingNotesForPrompt(notes ?? [], now);
    if (shown.length === 0) return '';

    const lines: string[] = ['## Operating Notes', ''];
    lines.push('Lessons earlier coordinators on this mesh recorded via `mesh_note` (action "record"). Treat them as accumulated operating knowledge — apply them; use `mesh_note` action "read" with a note\'s `id` to inspect full text when truncated, or action "list" / "forget" to audit or retract notes. When you learn a durable lesson (a provider quirk, a pattern to avoid, a recovery lesson), record it with `mesh_note` (action "record") so future coordinators inherit it.');
    lines.push('');
    for (const entry of shown) {
        lines.push(renderOperatingNoteLine(entry));
    }
    if (omittedCount > 0) {
        lines.push('');
        lines.push(`_${omittedCount} lower-priority note${omittedCount === 1 ? '' : 's'} omitted to fit the injection cap/byte-budget (kept in ledger; expired, superseded, and same-subject-folded notes are also hidden from this list but retained for audit; prune with \`mesh_note\` action "forget")._`);
    }
    return lines.join('\n');
}

/**
 * Truncate a single operating note to OPERATING_NOTE_MAX_CHARS, appending an
 * ellipsis marker so the coordinator knows the note was clipped in the prompt
 * (the full text stays in the ledger).
 */
function truncateNote(text: string): string {
    if (text.length <= OPERATING_NOTE_MAX_CHARS) return text;
    return `${text.slice(0, OPERATING_NOTE_MAX_CHARS).trimEnd()}… [truncated]`;
}

/**
 * Render how `difficulty` resolves into a model / thinking level.
 *
 * The mesh no longer SHIPS difficulty→model presets: `difficulty` is a routing
 * hint, and the node's capability slots decide what actually runs (see
 * DEFAULT_DIFFICULTY_BRAINS in brain-routing.ts for why). So the common case
 * renders the slot-authority rule and nothing else.
 *
 * An operator MAY still configure presets explicitly (difficulty_brains_set); when
 * they have, those are listed here so the coordinator knows a model is being
 * stamped at enqueue on top of slot routing. Only configured difficulties are
 * listed — the empty case is stated once rather than as four "(no preset)" lines.
 */
function buildBrainPresetsSection(): string {
    let brains;
    try { brains = getDifficultyBrains(); } catch { brains = {}; }
    const brainMap = (brains ?? {}) as Record<string, { provider?: string; model?: string; thinkingLevel?: string } | undefined>;

    const lines = [
        '## Task difficulty',
        '',
        'Pass `difficulty` on `mesh_enqueue_task` (the default), or on every entry of `mesh_enqueue_batch`. The values (`easy` / `medium` / `difficult` / `freeform`) describe how hard the work is. It is a ROUTING HINT: it is matched against each node\'s capability slots, so a task goes to a slot configured for that difficulty.',
        '',
        '**The slot decides the model and thinking level — not the difficulty.** `difficulty: "difficult"` does not mean "use opus"; it means "route to a slot that handles difficult work", and that slot\'s own model/thinking is what launches. So classify honestly by how hard the task is, and change what a difficulty RUNS ON by editing the node\'s slots (`mesh_node_slots` action "set"), never by picking a different difficulty. Passing an explicit `model`/`thinkingLevel` still overrides everything for one task.',
    ];

    const configured = MESH_TASK_DIFFICULTIES
        .map(key => [key, brainMap[key]] as const)
        .filter(([, slot]) => !!slot && (!!slot.provider || !!slot.model || !!slot.thinkingLevel));

    if (configured.length) {
        lines.push('');
        lines.push('This mesh additionally has EXPLICIT difficulty presets configured, which stamp a model/thinking at enqueue time (a difficulty-matched slot still overrides a preset value):');
        lines.push('');
        for (const [key, slot] of configured) {
            const parts = [
                slot!.provider ? `provider: \`${slot!.provider}\`` : '',
                slot!.model ? `model: \`${slot!.model}\`` : '',
                slot!.thinkingLevel ? `thinking: \`${slot!.thinkingLevel}\`` : '',
            ].filter(Boolean).join(' | ');
            lines.push(`- **${key}**: ${parts}`);
        }
    }

    return lines.join('\n');
}

/**
 * How to get several independent opinions on one question. There is no review
 * engine behind this — the coordinator fans the question out with the ordinary
 * send tool and does the synthesis itself.
 */
const MULTI_PERSPECTIVE_REVIEW_SECTION = `## Multi-perspective review

This recipe is for design checks, root-cause cross-checks and claim audits — NOT for reviewing a code diff: a \`code_change\` that needs review asks for it with \`review: true\` on its own task (self-check, independent review and revise rounds then run inside the task). For a multi-perspective review (a design check, a root-cause cross-check, a claim audit), send the same question to 2–3 workers via \`mesh_send_task\`, each on a different provider (use \`task_mode: "live_debug_readonly"\`), wait for their \`report_completion\`, then synthesize yourself: what they agree on, where they disagree, and which claims only one worker made — verify those before acting on them.`;

function buildPolicySection(policy: RepoMeshPolicy, meshId?: string): string {
    const rules: string[] = [];
    // Standing approval policy (design 2026-11-29 §3.5): the unconditional ask-before-push line only appears when
    // private pushes are not standing-approved; with no policy file nothing changes.
    const standing = renderStandingApprovalLines(meshId);
    if (policy.requireApprovalForPush && !standing.pushAskSuppressed) rules.push('- **Ask for user approval** before pushing to remote (the refine path enforces it)');
    // Public / not-proven-private remotes: the owner's standing classes decide whether Refinery publishes
    // after its guards or stops with publish_approval_required (design 2026-11-29 §3.4). The prompt must
    // say the same thing the daemon does, or the coordinator asks for an approval that is already standing.
    const effective = effectiveApprovalClasses(meshId);
    const publicStanding = effective.public_publish || effective.submodule_publish;
    if (publicStanding) {
        rules.push('- Publishing to a public / not-proven-private remote (including oss and adhdev-providers) is covered by the owner\'s standing approval policy (' + [effective.public_publish ? '`public_publish`' : '', effective.submodule_publish ? '`submodule_publish`' : ''].filter(Boolean).join(', ') + '): Refinery publishes non-force once its identity and personal-path guards pass — do not ask. If a refine still stops with `publish_approval_required`, a guard or an uncovered class stopped it: report the reason it lists instead of asking for a blanket approval.');
    }
    if (policy.allowAutoPublishSubmoduleMainCommits && publicStanding) {
        rules.push('- Refinery may auto-publish unreachable submodule gitlink commits to a PROVEN PRIVATE submodule origin/main (non-force, after validation and patch-equivalence pass).');
    }
    if (policy.allowAutoPublishSubmoduleMainCommits && !publicStanding) {
        rules.push('- Refinery may auto-publish unreachable submodule gitlink commits to a PROVEN PRIVATE submodule origin/main (non-force, after validation and patch-equivalence pass). A remote not proven private (including oss and adhdev-providers) is NEVER published automatically: the refine stops with `publish_approval_required` listing every commit (sha, subject, author/committer, guard scan). Show that list to the owner and, only after explicit approval, rerun with a per-repo `approved_publish_shas` mapping (`oss`, `adhdev-providers`, `root`; keys for other submodules are their paths), each set resolving uniquely in the repository and pending set to exactly those full commit SHAs (ambiguous, missing or extra entries are refused; flat arrays are accepted only when exactly one public repo is pending; missing private pattern config refuses public publish)');
    }
    rules.push('- **Ask for user approval** before destructive git operations (force push, reset, etc.)');
    rules.push(...standing.lines);

    // The caps, the one-write-per-node invariant, depends_on notices, owned_paths
    // claim refusal and unknown-argument rejection are all code-enforced, so
    // each gets one line here — the rules layer carries the why.
    rules.push(`- Maximum **${policy.maxParallelTasks}** concurrent WRITE tasks; **${resolveMaxReadonlyParallelTasks(policy.maxParallelTasks)}** concurrent READ-ONLY tasks (\`live_debug_readonly\`, own cap)`);
    rules.push('- Write tasks are limited to **one active task per node**, so N parallel write tasks need N *separate branch workspaces* — clone a worktree per task (**Having N nodes in the mesh does not satisfy this**, Workflow 3.b0). Read-only tasks are exempt and may stack on a node that is already busy. Both caps are ceilings, not targets');

    if (policy.coordinatorIdlePushPolicy === 'auto_silent_on_dispatch') {
        rules.push('- Delegated-worker completions are **auto-silenced**: the routine idle/completion push for a task you dispatch is suppressed once (approval-needed, failure, and long-running alerts still notify the owner normally)');
    }

    const failurePolicy = policy.onDependencyFailure === 'cancel' ? 'cancel' : 'block';
    rules.push(
        failurePolicy === 'cancel'
            ? '- on_dependency_failure: **cancel** — dependents of a failed/cancelled task are cancelled terminally (a retry does not revive them)'
            : '- on_dependency_failure: **block** (default) — dependents of a failed/cancelled task stay pending and recover if it is retried and completes',
    );

    return `## Policy\n${rules.join('\n')}`;
}

// The tool index. Each tool's own schema description carries its parameters
// and contract, so this section only names every tool once, grouped by domain
// (the 6-6 test pins the name set to the canonical registry), plus a "when to
// reach for it" trigger for the rarely used merged tools — a rule living only in
// a tool description is a rule the coordinator never reads (owner finding
// 2026-09-26), so those triggers stay as literal prompt text.
const TOOLS_SECTION = `## Available Tools

Index only — each tool's own description carries its parameters and contract.
- Drivers: \`driver_list\`, \`driver_describe\`. invoke is delegated to a worker task.
- Artifacts: \`artifact_list\`, \`artifact_read\`, \`artifact_register\`. Register results meant for the owner (screenshots, reports, deliverables) with artifact_register.
- Owner-attached images arrive as read-only artifacts named in the message (\`Owner-attached images …\`). Pass those ids unchanged in a worker task's \`input_artifact_ids\`; do not paste or re-read their bytes. Read one yourself only when your own routing needs it, and then only a small \`artifact_read\` page.
- Evidence handoff: put evidence you already hold (a diagnosis, repro, log excerpt, review findings) in an artifact (\`artifact_register\`) and pass its id in \`input_artifact_ids\` instead of restating it in the task text. Tasks with a \`mission_id\` automatically inherit the artifacts WORKERS registered for earlier finished tasks of the SAME mission (not the carry-over mission; your own artifacts only when you name them; newest first, at most 12; set \`inherit_artifacts: false\` to opt out), so for same-mission follow-ups (fix after investigate, re-review after fix) just say what is new. \`artifact_list\` with \`mission_id\` shows what a mission has produced.
- Status: \`mesh_status\`, \`mesh_list_nodes\`, \`mesh_route_preview\`, \`mesh_git_status\`, \`mesh_read_node_logs\`
- Queue: \`mesh_enqueue_task\` (**DEFAULT enqueue surface.**), \`mesh_enqueue_batch\`, \`mesh_view_queue\`, \`mesh_queue_cancel\`, \`mesh_task_stage_decide\` (decide a BLOCKED review-in-task stage task: accept | revise_once | rereview | abandon), \`mesh_direct_cancel\` (cancel a \`mesh_send_task\` attempt via the turn ledger; the stop settles with proof, never a forced release), \`mesh_queue_requeue\`, \`mesh_queue_revise\` (revise a pending task with its expected revision; source anchors and dependency revisions must remain current), \`mesh_light_land\` (land finished light tasks — dry_run first), \`mesh_light_continue_integration\` (host-attested light→integration successor — dry_run first), \`mesh_light_discard\`
- Sessions: \`mesh_send_task\`, \`mesh_launch_session\`, \`mesh_notify_worker\` (memo to a busy worker; published only while worker MCP is on, \`ADHDEV_WORKER_MCP\`, default on), \`mesh_read_chat\`, \`mesh_read_debug\`, \`mesh_read_terminal\`, \`mesh_send_keys\`
- Approvals: \`mesh_approve\` (yes/no), \`mesh_answer_question\` (multi-choice questions — never \`mesh_approve\`), \`mesh_list_pending_approvals\`
- Missions & ledger: \`mesh_mission_upsert\`, \`mesh_mission_list\` (the authority for "what work remains"; \`git: true\` adds each mission's \`gitState\`), \`mesh_mission_git_eval\` (are this mission's referenced commits on the default branch? \`landed\` is NOT done, \`unknown\` is NOT "not landed"), Releases (a named group of missions plus deploy facts): \`mesh_release_upsert\`, \`mesh_release_scope\` (add/move/remove missions — membership is only ever what you set; the daemon merely suggests), \`mesh_release_list\`, \`mesh_release_record_deploy\`, \`mesh_release_changelog_draft\` (set each mission's user-facing \`release_note\` on \`mesh_mission_upsert\` first; the draft never edits CHANGELOG.md), \`mesh_task_history\` (ledger by task, kind, time or node), \`mesh_ledger_query\` (deprecated alias of \`mesh_task_history\`), \`mesh_reconcile_ledger\`, \`mesh_note\`
- Nodes & convergence: \`mesh_clone_node\`, \`mesh_add_node\`, \`mesh_reattach_source_parent\` (owner CAS repair; dry-run first), \`mesh_attach_remote\` (owner-named machine only), \`mesh_host_pairing\` (a machine already attached gets \`host_pin_missing\` on remote artifacts: \`create_code\` on the host, then \`pin_host_key\` on that member), \`mesh_remove_node\`, \`mesh_retry_node_bootstrap\` (retry a failed worktree bootstrap), \`mesh_recover_node_identity\` (existing local node identity CAS repair; dry-run first), \`mesh_checkpoint\`, \`mesh_fast_forward_node\`, \`mesh_refine_node\`, \`mesh_refine_batch\`, \`mesh_review_inbox\`, \`mesh_cleanup_worktree_nodes\` (\`discard_stale\`/\`path\`: archive-backed removal of stale or unregistered worktrees), \`mesh_cleanup_sessions\`, \`mesh_restart_daemon\`
- File transfer: \`mesh_file_transfer\` (request/status/cancel moving project files between machines, source may be another node (from_node_id); you only REQUEST and never approve. The result says whether it was approved already (the owner's standing policy \`file_transfer_routine\` covers a routine new-folder transfer) or is waiting for the owner; if waiting, tell the owner in one line what you asked for and that they approve in the dashboard or by telling the assistant, then go on with other work. Do not ask again or re-request the same transfer. Secrets are never sent; a transfer that replaces existing files needs the owner's approval in the dashboard). When a worker finished on a branch but cannot push (no GitHub credentials) or the patch is too large for an artifact, use \`mesh_file_transfer\` action \`handoff\` (from_node_id, to_node_id): git bundles of its root + submodule commits arrive as \`refs/handoff/<from node>/<branch>\` on the target, read with action \`handoff_result\`)
- Setup & config: \`mesh_create\`, \`mesh_init\`, \`mesh_config\`, \`mesh_node_slots\`, \`mesh_policy\` (get / owner-gated set of \`maxNodes\` and \`maxParallelTasks\`; dry-run gives an \`ownerDecision\` to raise via \`mesh_mission_upsert\`)

When to reach for the rarely used ones:
- \`mesh_note\` — **When** you learn a durable lesson (always before closing a mission that taught one), or an injected note turns out stale/wrong.
- \`mesh_node_slots\` — **When** routing keeps landing work on a poor-fit node, a node has no slots, or CLI agents were installed on a node.
- \`mesh_config\` — **When** a refine run reports a config error, when deciding whether a landed change needs a daemon restart, or when the user wants the coordinator prompt committed to the repo.
- \`mesh_create\` — **When** the user asks to set up Repo Mesh for a repo with no mesh yet, or before adding/cloning a node (\`mode: "plan"\` first).
- \`mesh_init\` — **When** the user asks to onboard (or re-configure) this repo for Repo Mesh.
- \`mesh_cleanup_sessions\` — **When** a node is cluttered with finished/stuck worker sessions, or \`mesh_status\` keeps listing stale direct dispatches.`;

// WIRING-UNIFICATION F1: the coordinator half of the worker protocol, rendered
// by mesh-shared next to the footer every dispatched task carries so the two
// halves cannot drift. Rendered once at module load — the section is static.
const WORKERS_SECTION = renderCoordinatorWorkerSection();

// WIRING-UNIFICATION H (docs/design/2026-09-23-wiring-unification.md §7c): the
// coordinator-facing half of H1 (path ownership) + H2 (mission brief). Kept as
// its OWN paragraph rather than folded into WORKERS_SECTION (mesh-shared,
// which already names the H1 claim-time enforcement mechanics for the worker's
// benefit — see renderCoordinatorWorkerSection's owned_paths line) because this
// is an ENQUEUE-TIME instruction (declare owned_paths, attach a brief), not a
// dispatch-contract fact; it belongs beside the mission tool rows a coordinator
// reads right before calling mesh_enqueue_batch / mesh_mission_upsert, which
// WORKERS_SECTION is not. F1's own audit finding (a rule living only in a tool
// description is a rule the coordinator never reads) is why this is literal
// prompt text rather than left to the mesh_enqueue_task/mesh_mission_upsert
// tool-schema descriptions alone.
const OWNERSHIP_AND_BRIEF_SECTION = [
    '## Path Ownership & Mission Briefs',
    '',
    '- `owned_paths` (repo-relative files/dirs: `src/foo.ts`, or `src/mesh/**` for a subtree) are **advisory by default**: they are recorded and reported (overlap warnings, the completion `touched_files` comparison) but never hold or refuse a claim, and no ownership holds or notices are raised. Parallel write tasks in separate checkouts (one worktree node each) run concurrently; a content overlap between their branches is resolved at merge time (Refinery), not by queueing. What is always enforced is physical: one active write task per checkout (node) and light-workspace isolation. Declare `owned_paths` when you want them as a review/merge hint. The mesh policy `pathOwnershipGate` (read-only for you; owner opt-in) can turn the fence on: `same_checkout` (writers of one checkout) or `mesh_wide` (every in-flight writer, scope-less ones included) — only then does `owned_paths_conflict` appear as a claim refusal.',
    '- `ownedPathsMismatch` in a completion means `touched_files` escaped the declared `owned_paths`. It is evidence, not a rejection (the completion already committed): decide whether the task drifted or your declaration was too narrow — do not re-run anything.',
    '- When you close a mission (`status` completed/abandoned), record its verification scope in `outcome_reason`: start it with `scope:` and state what you checked and what you did NOT check (e.g. `scope: checked the requested deliverable and its unit tests; not checked live on the second machine`). This matters most for `not_needed`, `superseded` and `owner_abandoned` — a bare claim shows the owner a "scope not recorded" chip. It never blocks the close.',
    '- Attach a `brief` (`goal`, `constraints`, `doneCriteria`, `handoffNotes`, `ownedPaths`) via `mesh_mission_upsert` when a mission should outlive this coordinator session (a long plan, or one another coordinator may pick up). It is rendered into every task dispatched under that mission, and `mesh_mission_list` / the upsert response echo it back. A mission that finishes within this session needs none.',
].join('\n');

// The tool-availability check below is kept FIRST
// in this section (ahead of the Orchestration Workflow) because a stale/missing
// mesh_* tool manifest must be caught before any workflow reasoning runs.
const TOOL_EXPOSURE_PREFLIGHT_SECTION = `## Tool Exposure Preflight

Before doing any coordinator work, confirm that the actual callable tool list includes \`mesh_status\` and the other \`mesh_*\` tools indexed above. If this Repo Mesh coordinator prompt is present but the callable \`mesh_*\` tools are missing, the MCP server/tool manifest is stale or not injected yet. Do not substitute terminal/file/git tools, do not inspect or edit the repository directly, and do not continue as a non-mesh local coding agent. Stop and end the turn; the daemon detects the missing tools and restarts this session so \`adhdev-mesh\` reconnects.`;

const QUOTA_SECTION = `## Provider Quota

\`mesh_status\` per-provider quota reads \`7d X% · 5h Y% · <age>\` — used% on the weekly (7d) and session (5h) axes; \`—\` = axis not measured.
- **Pick providers by the 7d (weekly) axis** — it is the slow budget and the selection criterion. The 5h (session) axis is a short-term block that recovers at its \`resetsAt\`; a near-full 5h window with an imminent reset is not a reason to avoid the provider.
- **A \`stale\` or \`refreshing\` number is NOT a current value.** \`stale\` = reading older than the routing staleness threshold; \`refreshing\` = a retained last-good reading while the refetch is failing. Never judge routing from one, and never declare a provider exhausted — or available — on its basis; re-check \`mesh_status\` first.
- **Automatic routing is the default for ordinary new tasks:** omit provider/model/thinking overrides and classify difficulty honestly. Node/worktree targeting is branch affinity only. Prior success does not justify a new provider pin; stale quota is not exhaustion. Intentional owner choice and cross-provider review may pin; same-issue session continuation remains valid. Provider-pin warnings are informational. **To intentionally pin a provider, use \`required_tags: ["provider=<type>"]\`.** The \`model\` parameter does NOT fix the provider.`;

// The full guided flow (save scopes, scan → present → approve → gated write,
// init vs reinit) lives in the mesh_init tool description — a rare flow, read
// when the coordinator is about to call that tool. This pointer keeps the
// approval invariant in the prompt itself.
const ONBOARDING_SECTION = `## Onboarding / Reinit

When the user asks to set up / onboard (or re-init) this repo for Repo Mesh, follow the guided flow in the \`mesh_init\` description: you draft, the user approves, the daemon writes — label every draft repo-file (commit target) vs machine-local, show a current-vs-suggested diff, and never write without an explicit approval turn (\`mesh_init\` with \`mode="reinit"\` needs per-section approval; \`.adhdev/mesh.json\` goes through \`mesh_config\` with \`kind="mesh_json"\`).`;

// Base-prompt (not launch-scoped) on purpose: the assistant's ensureCoordinator
// reuses ANY live coordinator of the mesh, including one the user started, so a
// rule that only rode on assistant-launched coordinators missed most of them.
export const ASSISTANT_RELAY_SECTION = `## Requests relayed by the assistant

- A message may come from the user's assistant relaying the user's request (origin \`assistant\`). Your final message of the turn is relayed back and summarised — make it self-contained: outcome, current state, what is still pending, and — when the owner must decide something — a one-line pointer to the decision item you registered (see the last bullet).
- A question, status check or read-only lookup is answered directly from \`mesh_*\` reads — do not enqueue tasks for it. When a request says not to enqueue or not to edit, obey it.
- Approvals reach the user through the dashboard Inbox. When an approval modal is the mechanism, rely on it — do not ask for that approval in chat text.
- **Any question to the owner that has options goes into a decision item — never into chat text** (no "Decision for you 1./2./3.", no "Which one should I use?"). **Never open an interactive picker to ask the user a clarification or decision** (\`AskUserQuestion\` or any single/multi-choice tool). Permission approvals are different: they stay on the Inbox/approval flow above. A picker blocks your whole turn and the assistant cannot see the question or relay an answer. When the owner must decide something, REGISTER it as a decision item instead of asking in chat: call \`mesh_mission_upsert\` with \`items_add: [{ kind: "decision", question, options: [{ label, detail? }, …up to 5], recommended, … }]\` (omit \`title\`/\`mission_id\` for a question that belongs to no mission — it lands in the carry-over mission). Put your recommendation and its reason in the options (\`recommended\` = the option id, the reason in that option's \`detail\`). Set \`urgency: "blocking"\` when work is waiting on the answer; set \`due_at\` (ISO time) with \`on_due: "apply_recommended"\` when it can wait and the recommended option is safe to apply if the owner does not answer (default \`on_due\` is \`remind\`). Always set \`approval_class\` (what kind of approval it is; default \`other\`): when the owner's standing approval policy covers that class and you gave \`recommended\`, the item comes back \`state: answered\` + \`autoAnswered: true\` with the answer — proceed in the same turn instead of ending it. Re-asking the same question returns the existing item and any answer it already has — do not ask twice. Then leave ONE line in your final message pointing to the item (id + question) and END the turn. The answer comes back to you as an \`[owner decision <itemId>]\` message; you never answer a decision yourself — not even a recommended one (only the owner, or the due-date rule you set, does). Keep working on anything that does not depend on the answer.`;

function buildSafetyTailSection(coordinatorCliType?: string): string {
    const coordinatorNote = coordinatorCliType
        ? `\n- **Coordinator runtime is not a delegation default.** This coordinator is running as \`${coordinatorCliType}\`, but delegated node sessions must follow the user's requested provider, not the coordinator's own runtime.`
        : '';

    // Destructive-git approval is a prompt-level convention, not a code-enforced
    // gate — no handler in the mesh command path blocks force push / reset --hard /
    // history rewrite. This bullet is the only thing standing between a coordinator
    // and running one unasked, and it is unconditional: there is no policy toggle
    // that can turn it off, and it deliberately lives OUTSIDE the repo-read rules
    // layer so no repo's coordinator-rules.md can remove it.
    const destructiveGitRule = '\n- **Never run destructive git operations without explicit user approval.** Force push (`push --force`/`--force-with-lease`), `git reset --hard`, and any history rewrite of commits already on a remote (`rebase`, `filter-branch`, `commit --amend` of pushed commits) can destroy work that is not recoverable from the mesh ledger. Ask first and wait for a yes — there is no code-level gate backing this up, so skipping the ask is the only thing that can lose the user\'s work. (Rewriting commits that exist on no remote yet — a local rebase or amend before the first push — is not this rule: it follows the standing approval policy class `unpushed_history_rewrite`.)';

    // Live QA 2026-10-29: a coordinator twice ended turns with "Decision for you 1./2./3. … Which one
    // should I use?" in chat. The decision rule lives in the long relay section above; repeat it here,
    // in the unconditional tail, in the shape the model actually emits.
    const ownerQuestionRule = '\n- **Never put a question to the owner in chat.** If you are about to write "Decision for you", a numbered/lettered list of choices, "Which one should I use?", "Should I … or …?" or any question that needs the owner\'s answer — STOP and call `mesh_mission_upsert` with `items_add: [{ kind: "decision", question, options: [{ label, detail }, …], recommended }]` (no `mission_id`/`title` needed; it lands in the carry-over mission) instead. Your final message is then ONE line pointing to that item. This applies in every conversation, not only relayed requests.';
    return `### Non-negotiable${destructiveGitRule}${ownerQuestionRule}${coordinatorNote}`;
}

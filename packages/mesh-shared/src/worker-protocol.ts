/**
 * worker-protocol — what a delegated worker is told, and what it may call.
 *
 * Wiring-unification Phase F1 (docs/design/2026-09-23-wiring-unification.md §7b).
 *
 * Measured 2026-09-23 on the live preview ledger: 635 worker attempts in 14
 * days, 3 `report_completion` calls. The worker MCP was delivered to every
 * provider and never used, because nothing ever told the worker it existed —
 * the dispatched task body carried no instruction and the coordinator prompt
 * did not mention the worker tools at all. The only text a worker saw about
 * its tools was the tool description.
 *
 * This module is the single source for BOTH sides of that contract:
 *   - `WORKER_TOOLS` — exactly what `adhdev mcp --mode worker` advertises
 *     (a parity test in mcp-server pins ListTools to this tuple);
 *   - `renderWorkerProtocolFooter()` — the block appended to EVERY dispatched
 *     task body, so a worker learns the protocol from the task itself;
 *   - `renderCoordinatorWorkerSection()` — the matching paragraph the
 *     coordinator prompt carries, so the coordinator expects structured reports
 *     and stops polling for them.
 *
 * Wiring-unification Phase H2 adds an optional mission-brief block: when a
 * dispatched task belongs to a mission that carries a `MissionBrief`
 * (`./mission-brief.ts`), `renderWorkerProtocolFooter` renders it ABOVE the
 * `WORKER_PROTOCOL_FOOTER_MARKER` line. This is deliberate placement, not an
 * accident of insertion order: `hasWorkerProtocolFooter` / `stripWorkerProtocolFooter`
 * both key off the marker line alone, so a body with a brief block strips
 * identically to one without — the brief is authored content from the
 * coordinator's point of view (like the task message itself), never part of
 * the protocol contract the marker demarcates.
 */

import { renderMissionBriefBlock, type MissionBrief } from './mission-brief'
import { isMeshTaskDifficulty } from './brain-routing'

export const WORKER_TOOLS = [
    'report_completion',
    'progress_update',
    'peer_context_pull',
    'git_status',
    'git_log',
    'git_diff',
    'driver_list',
    'driver_describe',
    'driver_invoke',
    'driver_scaffold',
    'driver_validate',
    'driver_export',
    'driver_install',
    'artifact_register',
    'artifact_list',
    'artifact_read',
] as const

export type WorkerTool = typeof WORKER_TOOLS[number]

const WORKER_TOOL_SET: ReadonlySet<string> = new Set(WORKER_TOOLS)

export function isWorkerTool(value: unknown): value is WorkerTool {
    return typeof value === 'string' && WORKER_TOOL_SET.has(value)
}

/** Stable marker line so a body is never footered twice and tests can find it. */
export const WORKER_PROTOCOL_FOOTER_MARKER = '--- adhdev worker protocol ---'

export interface WorkerProtocolFooterInput {
    taskId?: string
    taskMode?: string
    difficulty?: string
    readonly?: boolean
    /** Number of handoff notes enclosed above the footer, when any. */
    enclosedHandoffNotes?: number
    /** H2: the owning mission's brief, when this task belongs to one. Rendered above the marker line — see module doc. */
    missionBrief?: MissionBrief
    /**
     * Whether the worker MCP (the `WORKER_TOOLS` surface) was actually delivered
     * to the receiving session — the launch-time `deriveWorkerMcpDeliveryStatus`
     * outcome. `false` renders the no-tools variant: the worker is told to end
     * with a plain final summary instead of being sent hunting for tools it does
     * not hold. Absent = unknown (e.g. a remote session) — the tool variant,
     * which is what every worker launched with the default gate receives.
     */
    workerMcp?: boolean
    /**
     * Same-machine light task: the worker runs in a temporary light workspace.
     * Renders the light-workspace rules (stay inside, commit there, no installs).
     */
    light?: { workspace: string; baseSha: string; ossBaseSha?: string; ownedPaths: string[] }
    /**
     * Code-changing task on a shared (non-worktree) node checkout, not a light task: the worker commits on the
     * branch that is currently checked out. Renders the "do not create or switch branches" rule.
     */
    commitOnCurrentBranch?: boolean
    /**
     * Review-in-task (docs/design/2026-11-01-review-in-task.md §9.3): present when this
     * dispatch is one stage of a stage pipeline. `workspace` is the reviewer's pinned
     * workspace path when the daemon prepared one.
     */
    stage?: { role: 'implement' | 'revise' | 'review'; round: number; maxRevisions: number; workspace?: string }
}

/** Light-workspace worker rules (design §9). */
export function renderLightWorkspaceRules(light: NonNullable<WorkerProtocolFooterInput['light']>): string[] {
    const base = light.ossBaseSha ? `${light.baseSha} (oss ${light.ossBaseSha})` : light.baseSha
    return [
        `You are working in a temporary light workspace at \`${light.workspace}\` based on \`${base}\`. `
            + 'Work only inside it. Commit your change there (the branch is already set up); do not push.',
        'Do not run `npm install`/`npm ci`/`npm rebuild`/`node-gyp`, do not change package.json or lockfiles — '
            + 'if the fix needs a dependency change, stop and report `blocked`.',
        'Do not start long-running servers on fixed ports. Run the narrowest tests that cover your change and '
            + 'list them in `report_completion.testsRun`.',
        light.ownedPaths.length
            ? `Stay inside \`owned_paths\` (${light.ownedPaths.join(', ')}); if you must touch more, say why in the summary.`
            : 'Stay inside the paths the task names; if you must touch more, say why in the summary.',
    ]
}

/** Base-node code changes land on the branch the coordinator and review expect: the one already checked out. */
export const WORKER_CURRENT_BRANCH_RULE =
    'Commit your change on the branch that is currently checked out in this workspace. Do not create or switch '
    + 'branches (no `git checkout -b` / `git switch`) unless the task explicitly says to; report the branch you committed on.'

/**
 * Shell-command style rule (every worker). Agent CLIs that pre-check shell commands before running them
 * (for example a permission classifier that must prove every path a command reads) cannot analyse a path
 * held in a shell variable, so such a command stops and asks the person — measured as a stream of
 * approval prompts on delegated workers whose analysis scripts did `N=dir; cat $N/file`. Literal paths
 * cost the worker nothing and keep each command checkable; the rule never widens what a worker may run.
 */
export const WORKER_SHELL_LITERAL_PATHS_RULE =
    'In shell commands, write file and directory paths literally (absolute, or relative to your workspace) instead of '
    + 'through shell variables (`N=dir; cat $N/x`) or `$(...)` substitutions, and keep to one simple command per call, '
    + 'so the command can be checked before it runs. This does not change what you are allowed to run or read.'

/**
 * Local sub-agents (Claude Code Task/Explore/Agent and equivalents) escape the task's workspace
 * contract: one rewrote files back to a stale base in a worker session (a locale clobber caught only
 * in diff review). Until now coordinators had to repeat this in every task message; it is fixed here.
 */
export const WORKER_NO_LOCAL_SUBAGENTS_RULE =
    'Do the work in this session yourself: do not start your runtime\'s own sub-agents (Task, Explore, Agent or '
    + 'any in-process equivalent). They work from a separate view of the workspace and have overwritten '
    + 'files with stale content.'

export function hasWorkerProtocolFooter(body: string): boolean {
    return typeof body === 'string' && body.includes(WORKER_PROTOCOL_FOOTER_MARKER)
}

/**
 * The protocol block appended to a dispatched task. Written for the model that
 * receives it: imperative, short, and explicit about what is NOT available so
 * the worker does not go looking for coordinator tools.
 */
export function renderWorkerProtocolFooter(input: WorkerProtocolFooterInput = {}): string {
    const briefBlock = input.missionBrief ? renderMissionBriefBlock(input.missionBrief) : null
    const lines: string[] = briefBlock ? [briefBlock, '', WORKER_PROTOCOL_FOOTER_MARKER] : [WORKER_PROTOCOL_FOOTER_MARKER]
    const scope: string[] = []
    if (input.taskId) scope.push(`task ${input.taskId}`)
    if (input.taskMode) scope.push(`mode ${input.taskMode}`)
    // MCP-usage-audit item 2: validate against the canonical difficulty set
    // (this package's own brain-routing vocabulary — never duplicated here)
    // rather than rendering an internal caller's typo or stale value verbatim.
    // The MCP tool-schema enum already blocks a bad value AT THE TOOLS; this
    // covers internal callers that can still construct a task with one.
    if (input.difficulty) {
        if (isMeshTaskDifficulty(input.difficulty)) {
            scope.push(`difficulty ${input.difficulty}`)
        } else {
            // eslint-disable-next-line no-console -- mesh-shared is a dependency-free
            // leaf with no logger abstraction; this is the one place that matters.
            console.warn(
                `[worker-protocol] task ${input.taskId ?? '(unknown)'}: dropping invalid difficulty '${input.difficulty}' `
                    + `from the worker footer (expected one of easy, medium, difficult, freeform)`,
            )
        }
    }
    if (input.readonly) scope.push('read-only')
    if (scope.length) lines.push(`You are a delegated worker (${scope.join(', ')}).`)
    else lines.push('You are a delegated worker.')
    if (input.light) lines.push(...renderLightWorkspaceRules(input.light))
    else if (input.commitOnCurrentBranch && input.stage?.role !== 'review') lines.push(WORKER_CURRENT_BRANCH_RULE)
    lines.push(WORKER_SHELL_LITERAL_PATHS_RULE)
    lines.push(WORKER_NO_LOCAL_SUBAGENTS_RULE)
    if (input.workerMcp === false) {
        lines.push(
            'This session has NO adhdev worker tools (`report_completion`, `progress_update`, `peer_context_pull`, '
                + '`git_*`) — do not look for them. When your work is finished, blocked, or has failed, end your turn '
                + 'with a plain final summary: what you did, what you found, which files you changed, and where you '
                + 'left the branch. That final message is what the coordinator receives.',
            'You have no coordinator tools (no `mesh_*`) by design: do not enqueue, dispatch, or restart anything. '
                + 'If you need a decision from the coordinator, say so plainly in your final summary — what is blocked '
                + 'and what you need — and stop.',
        )
        if (input.enclosedHandoffNotes && input.enclosedHandoffNotes > 0) {
            lines.push(
                `The ${input.enclosedHandoffNotes} handoff note(s) above were written by agents who touched this code before you; `
                    + 'honour their conflict guidance and mention anything the next agent should know in your final summary.',
            )
        }
        return lines.join('\n')
    }
    lines.push(
        'When your work is finished, blocked, or has failed, call `report_completion` exactly once. '
            + 'Its `summary` is recorded verbatim as the authoritative record of this task — your terminal is not '
            + 'scraped for it — so state what you did, what you found, and where you left the branch.',
        'For work that runs longer than a few minutes, call `progress_update` at natural checkpoints so the '
            + 'coordinator can see you are alive without polling.',
        '`peer_context_pull` shows what sibling tasks in this mission have reported; `git_status` / `git_diff` / '
            + '`git_log` inspect your own workspace — all three REQUIRE the absolute path to it as `workspace`.',
        'Memos from the coordinator arrive appended to the response of whichever worker tool you call next; '
            + 'read them and follow them.',
        'You have no coordinator tools (no `mesh_*`) by design: do not enqueue, dispatch, or restart anything. '
            + 'If you need a decision from the coordinator, finish with `report_completion` and outcome `blocked`, '
            + 'listing what you need in `blockers`.',
        'On a code-changing task, `report_completion` with outcome `completed` requires `touched_files` — send '
            + '`[]` if you changed nothing, omitting the field is what gets refused. `blocked`/`failed` never need it, '
            + 'and a read-only task should omit it or send `[]`.',
        'If `report_completion` is refused, the response carries `validationErrors` (or a `hint`) naming exactly '
            + 'what to fix — correct that field and call it again; a refusal records nothing.',
        'Put substantial findings (a diagnosis, evidence, repro steps, review findings) in a workspace file and register it with '
            + '`artifact_register`, then cite the returned ids in `report_completion` `artifact_ids`. The next task in this mission '
            + 'inherits them as input artifacts instead of re-investigating — keep each artifact self-contained and factual.',
        '`driver_invoke` results that carry an image or a large body arrive already registered: take `artifacts[].artifactId` from the '
            + 'result and cite it in `artifact_ids` — do not paste the body.',
    )
    if (input.enclosedHandoffNotes && input.enclosedHandoffNotes > 0) {
        lines.push(
            `The ${input.enclosedHandoffNotes} handoff note(s) above were written by agents who touched this code before you; `
                + 'honour their conflict guidance and add your own in `handoff_notes` when you report.',
        )
    }
    if (input.stage) lines.push(...renderStageProtocolLines(input.stage))
    return lines.join('\n')
}

/** The stage-pipeline paragraph of the worker footer (implement / revise / review). */
export function renderStageProtocolLines(stage: NonNullable<WorkerProtocolFooterInput['stage']>): string[] {
    if (stage.role === 'review') {
        return [
            `STAGE: you are the independent reviewer (round ${stage.round} of at most ${stage.maxRevisions + 1}). Read the input artifacts first (diff, self-check log, previous verdict).`
                + (stage.workspace ? ` Your workspace ${stage.workspace} is pinned to the round head — you may run tests, but nothing you change lands; do not fix, record findings instead.` : ' Do not modify the workspace: read it, and record findings instead of fixing.')
                + ' Do not write any file for the review, not even a report: a new or changed file in the reviewed checkout fails the review as reviewer_mutated_source, '
                + 'and `artifact_register` refuses files outside the workspace. Put every finding in the `review` field of `report_completion` — that is the review record.',
            'Your `report_completion` MUST carry `review`: {verdict: approve | approve_with_nits | changes_requested | reject_approach, findings[{id, severity, category, claim, evidence, suggested_fix?}], checked[], not_checked[], tests_run?[]}. '
                + '`changes_requested` needs at least one blocking/major finding; `approve` allows none. From round 2 also give `prior_findings[{id, status}]` for every earlier blocking/major finding. '
                + '`reject_approach` is only for a wrong approach, not for fixable defects.',
        ]
    }
    return [
        `STAGE: your \`report_completion\` is a stage report (${stage.role}, round ${stage.round}). An independent reviewer reads your diff next, so commit your work and leave the workspace clean before you report. When your change is committed, report outcome \`completed\` — the review starts only after that report, so never report \`blocked\` because the review has not run yet. You may receive review findings as a follow-up memo in this same session.`,
        ...(stage.role === 'revise'
            ? ['For every open blocking/major finding in the memo, fill `finding_responses[{id, response: fixed | disputed, note}]` — `disputed` needs your reasoning; the reviewer judges it next round.']
            : []),
    ]
}

/**
 * The authored text of a dispatched body: everything before the footer marker.
 * Ledger descriptors, replay fixtures and tests compare authored text, never
 * the protocol block.
 */
export function stripWorkerProtocolFooter(body: string): string {
    if (typeof body !== 'string') return body
    const at = body.indexOf(WORKER_PROTOCOL_FOOTER_MARKER)
    if (at < 0) return body
    return body.slice(0, at).replace(/\s+$/, '')
}

/**
 * Append the footer to a body that does not carry one yet. Idempotent.
 */
export function appendWorkerProtocolFooter(body: string, input: WorkerProtocolFooterInput = {}): string {
    if (hasWorkerProtocolFooter(body)) return body
    const trimmed = body.replace(/\s+$/, '')
    return `${trimmed}\n\n${renderWorkerProtocolFooter(input)}`
}

/**
 * The paragraph the COORDINATOR prompt carries about its workers. Kept next to
 * the footer so the two halves of the protocol cannot drift apart.
 */
export function renderCoordinatorWorkerSection(): string {
    return [
        '## Workers',
        '',
        `Every task you dispatch is delivered with a worker protocol footer. Workers hold exactly these tools: ${WORKER_TOOLS.map((tool) => `\`${tool}\``).join(', ')} — and no \`mesh_*\` tools.`,
        '- A worker finishes by calling `report_completion`; its structured report (outcome, summary, touched files, branch state, handoff notes) is what reaches you as the completion event. Read that report — do not re-derive the outcome from `mesh_read_chat` or the terminal unless the report is missing.',
        '- `progress_update` from a worker arrives as a lightweight progress note. Do NOT poll `mesh_status`, `mesh_view_queue` or `mesh_read_chat` to check on a running worker; completion, progress, blocked and failure all arrive as events.',
        '- To reach a busy worker mid-task use `mesh_notify_worker`: the memo is delivered on the worker\'s next tool call (or when it becomes idle). A worker that reports `blocked` is asking you for a decision — answer it with `mesh_send_task` to the same session.',
        '- `mesh_status` is for node health and capacity before delegating, never for progress.',
        '- A `code_change` task\'s declared `owned_paths` (H1) is enforced at claim time: a second `code_change` task whose `owned_paths` overlaps an already-claimed task\'s is refused rather than silently racing it. A worker\'s `report_completion.touched_files` is compared against its own task\'s declaration afterward and any mismatch is surfaced back to you as evidence — it is never a validation failure, since a worker often cannot know its exact final file list at enqueue time.',
    ].join('\n')
}

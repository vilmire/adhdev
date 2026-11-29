import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// Standing approval policy (design 2026-11-29): store, L2 auto-answer, risk signal, undo, pushes, digest, prompt.
const testConfigDir = join(tmpdir(), `adhdev-approval-policy-${randomUUID().slice(0, 8)}`, '.adhdev');
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true });
        return testConfigDir;
    },
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));

import { upsertStructuredMission } from '../../src/mesh/mesh-mission-structured.js';
import { answerMissionDecision, buildOwnerDecisions, listRecentlyAnswered } from '../../src/mesh/mesh-mission-decisions.js';
import { registerDecisionRequest } from '../../src/commands/high-family/assistant-decisions-core.js';
import { formatDecisionDelivery } from '../../src/mesh/mesh-mission-decision-delivery.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { setDecisionPushListener } from '../../src/mesh/mesh-mission-decision-push-notifier.js';
import {
    applyApprovalPolicyChange, applyApprovalPreset, approvalPolicyAuditPath, approvalPolicyChangeKey, approvalPolicyPath,
    effectiveApprovalClasses, effectiveRequireApprovalForPush, isClassEnabled, readApprovalPolicy, wideningOf,
} from '../../src/approval-policy/policy-store.js';
import { judgeStandingDecision } from '../../src/approval-policy/decision-judge.js';
import { summarizeStandingApprovals } from '../../src/approval-policy/digest.js';
import { renderStandingApprovalLines } from '../../src/approval-policy/prompt-section.js';
import {
    createApprovalPolicyPushEmitter, notifyApprovalPolicyChanged, notifyScheduledDigest,
    projectApprovalPolicyChangedEvent, projectScheduledDigestEvent,
} from '../../src/approval-policy/push.js';
import { AssistantExecution } from '../../src/assistant/assistant-execution.js';
import { APPROVAL_CLASSES, APPROVAL_CLASSES_DEFAULT_ON, findApprovalRiskSignal, normalizeDecisionInput } from '@adhdev/mesh-shared';

let meshId = '';
const store = () => MeshRuntimeStore.getInstance();
const owner = { source: 'p2p', by: 'owner' } as const;
const on = (...cls: string[]) => applyApprovalPolicyChange({ classes: Object.fromEntries(cls.map(c => [c, true])) }, owner);

beforeEach(() => { meshId = `ap-${randomUUID().slice(0, 8)}`; rmSync(approvalPolicyPath(), { force: true }); rmSync(approvalPolicyAuditPath(), { force: true }); });
afterEach(() => {
    setDecisionPushListener(null);
    try { store().clearMissionsForMesh(meshId); } catch { /* fresh store */ }
    MeshRuntimeStore.resetForTests();
    try { rmSync(dirname(testConfigDir), { recursive: true, force: true }); } catch { /* best effort */ }
});

function ask(decision: Record<string, unknown> = {}) {
    const r = upsertStructuredMission(meshId, {
        title: 'Release', goal: 'g',
        itemsAdd: [{ kind: 'decision', question: 'Remove the stale worktree?', options: [{ label: 'Remove it' }, { label: 'Keep it' }], recommended: 'a', approvalClass: 'worktree_lifecycle', ...decision }],
    }, { actor: 'coordinator' });
    return { missionId: r.record.id, itemId: r.result.itemResults[0].id!, result: r.result.itemResults[0] };
}
const item = (id: string) => store().missionItems().getItem(meshId, id)!;

describe('vocabulary', () => {
    it('has the 17 classes (16 design + file_transfer_routine), 9 default-on, secrets_billing/design_choice/other never on', () => {
        expect(APPROVAL_CLASSES).toHaveLength(17);
        expect(APPROVAL_CLASSES_DEFAULT_ON).toHaveLength(9);
        for (const c of ['force_push', 'published_history_rewrite', 'prod_release', 'delete_unmerged_work', 'file_transfer_routine', 'secrets_billing', 'design_choice', 'other']) expect(APPROVAL_CLASSES_DEFAULT_ON).not.toContain(c);
    });
    it('missing/unknown approvalClass normalizes to other', () => {
        const t: string[] = [];
        expect(normalizeDecisionInput({ question: 'q', options: ['a', 'b'] }, t)!.approvalClass).toBe('other');
        expect(normalizeDecisionInput({ question: 'q', approvalClass: 'nonsense' }, t)!.approvalClass).toBe('other');
        expect(normalizeDecisionInput({ question: 'q', approval_class: 'private_push' }, t)!.approvalClass).toBe('private_push');
    });
    it('risk signals match whole words and fixed phrases', () => {
        expect(findApprovalRiskSignal('Run git push --force?')).toBe('--force');
        expect(findApprovalRiskSignal('Deploy to PROD now')).toBe('prod');
        expect(findApprovalRiskSignal('프로드 배포할까요')).toBe('프로드');
        expect(findApprovalRiskSignal('Rotate the API token')).toBe('token');
        expect(findApprovalRiskSignal('Reproduce the product bug in a worktree')).toBeUndefined();
        expect(findApprovalRiskSignal('Remove the stale worktree?', 'Keep it')).toBeUndefined();
    });
});

describe('policy store', () => {
    it('absent file = everything asks (no class enabled), configured=false', () => {
        expect(readApprovalPolicy()).toBeNull();
        for (const c of APPROVAL_CLASSES) expect(isClassEnabled(meshId, c)).toBe(false);
        expect(effectiveRequireApprovalForPush({ approvedRuntimeBlocksPublish: false, meshPolicyRequires: true, meshId })).toBe(true);
    });
    it('fast preset turns the default set on, careful turns all off; secrets_billing never on', () => {
        const fast = applyApprovalPreset('fast', owner);
        expect(fast.ok && fast.enabled.sort()).toEqual([...APPROVAL_CLASSES_DEFAULT_ON].sort());
        expect(isClassEnabled(meshId, 'public_publish')).toBe(true);
        expect(isClassEnabled(meshId, 'force_push')).toBe(false);
        expect(effectiveRequireApprovalForPush({ approvedRuntimeBlocksPublish: false, meshPolicyRequires: true, meshId })).toBe(false);
        // an approved runtime that must not publish still defers
        expect(effectiveRequireApprovalForPush({ approvedRuntimeBlocksPublish: true, meshPolicyRequires: false, meshId })).toBe(true);
        const careful = applyApprovalPreset('careful', owner);
        expect(careful.ok && careful.disabled.length).toBe(APPROVAL_CLASSES_DEFAULT_ON.length);
        expect(isClassEnabled(meshId, 'public_publish')).toBe(false);
    });
    it('secrets_billing cannot be enabled; unknown class and non-boolean are refused', () => {
        expect(applyApprovalPolicyChange({ classes: { secrets_billing: true } }, owner)).toMatchObject({ ok: false, code: 'class_not_enableable' });
        expect(applyApprovalPolicyChange({ classes: { nope: true } }, owner)).toMatchObject({ ok: false, code: 'unknown_class' });
        expect(applyApprovalPolicyChange({ classes: { public_publish: 'yes' } }, owner)).toMatchObject({ ok: false, code: 'invalid_args' });
        expect(applyApprovalPolicyChange({}, owner)).toMatchObject({ ok: false });
        expect(readApprovalPolicy()).toBeNull();
        // turning secrets_billing OFF is fine (and a hand-edited ON in the file is ignored)
        expect(applyApprovalPolicyChange({ classes: { secrets_billing: false } }, owner).ok).toBe(true);
        expect(isClassEnabled(meshId, 'secrets_billing')).toBe(false);
    });
    it('mesh override beats the global map; file is 0600 and every change is audited', () => {
        on('private_push');
        applyApprovalPolicyChange({ meshId, classes: { private_push: false } }, { source: 'ws', by: 'owner' });
        expect(isClassEnabled(meshId, 'private_push')).toBe(false);
        expect(isClassEnabled('other-mesh', 'private_push')).toBe(true);
        expect(effectiveApprovalClasses(meshId).private_push).toBe(false);
        expect(statSync(approvalPolicyPath()).mode & 0o777).toBe(0o600);
        const lines = readFileSync(approvalPolicyAuditPath(), 'utf-8').trim().split('\n').map(l => JSON.parse(l));
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatchObject({ kind: 'policy_set', cls: 'private_push', from: false, to: true, source: 'p2p', by: 'owner' });
        expect(lines[1]).toMatchObject({ kind: 'policy_set', cls: 'private_push', meshId, from: true, to: false, source: 'ws' });
        expect(typeof lines[0].t).toBe('string');
    });
    it('wideningOf lists only classes going off→on', () => {
        on('private_push');
        expect(wideningOf({ classes: { private_push: true, public_publish: true } })).toEqual(['public_publish']);
        expect(wideningOf({ classes: { private_push: false } })).toEqual([]);
        expect(wideningOf({ preset: 'careful' })).toEqual([]);
        expect(wideningOf({ preset: 'fast' })).not.toContain('private_push');
    });
});

describe('assistant widening authorization (D6 reuse)', () => {
    const state = { sessionId: 's1', enabled: true, runtime: {}, adapter: {}, provider: 'claude-cli', assistant: true, policyRevision: 0 };
    const mk = () => { const e = new AssistantExecution(); e.attest('s1', state.runtime, state.adapter, 'claude-cli', [], 'prompt_only'); return e; };
    it('only an owner source mints it, bound to one exact change, single use', () => {
        const e = mk();
        const key = approvalPolicyChangeKey({ classes: { public_publish: true } });
        expect(e.issuePolicy('ipc', state, key)).toMatchObject({ success: false, code: 'owner_origin_required' });
        const issued = e.issuePolicy('p2p', state, key);
        expect(issued.success).toBe(true);
        const token = (issued as any).authorization;
        expect(e.consumePolicy(token, state, approvalPolicyChangeKey({ classes: { private_push: true } }))).toMatchObject({ success: false, code: 'consent_target_or_action_mismatch' });
        expect(e.consumePolicy(token, state, key)).toMatchObject({ success: true });
        expect(e.consumePolicy(token, state, key)).toMatchObject({ success: false, code: 'invalid_or_replayed_consent' });
    });
    it('is refused while assistant execution is off', () => {
        const e = mk();
        expect(e.issuePolicy('p2p', { ...state, enabled: false }, 'k')).toMatchObject({ success: false, code: 'assistant_execution_off' });
    });
});

describe('L2 decision auto-answer', () => {
    it('a worker-raised decision (report_completion decisions_needed) with approval_class is auto-answered like a coordinator one', async () => {
        const { applyWorkerReportToMission } = await import('../../src/mesh/mesh-mission-structured.js');
        const q = { question: 'Run the flaky suite once more?', options: [{ label: 'Run it' }, { label: 'Skip' }], recommended: 'a', approval_class: 'validation_runs' };
        const off = applyWorkerReportToMission(meshId, 'task_w1', { decisionsNeeded: [q] });
        expect(item(off.decisions[0]!.id!).state).toBe('open');
        on('validation_runs');
        const covered = applyWorkerReportToMission(meshId, 'task_w2', { decisionsNeeded: [{ ...q, question: 'Run the other flaky suite once more?' }] });
        const it2 = item(covered.decisions[0]!.id!);
        expect(it2.state).toBe('answered');
        expect(it2.decision!.answer).toMatchObject({ by: 'standing_policy' });
    });
    it('an agent cannot claim the daemon-only class file_transfer_routine (stored as other, never auto-answered)', () => {
        on('file_transfer_routine');
        const { itemId, result } = ask({ question: 'Copy the build output?', approvalClass: 'file_transfer_routine' });
        expect(item(itemId).decision!.approvalClass).toBe('other');
        expect(item(itemId).state).toBe('open');
        expect(result.autoAnswered).toBeUndefined();
    });
    it('policy off: asks (open, no auto answer)', () => {
        const { itemId, result } = ask();
        expect(item(itemId).state).toBe('open');
        expect(result.autoAnswered).toBeUndefined();
        expect(item(itemId).decision!.approvalClass).toBe('worktree_lifecycle');
    });
    it('enabled class + recommended + no risk: answered at once by standing_policy via auto, result carries the answer, no push', () => {
        on('worktree_lifecycle');
        const pushed: string[] = [];
        setDecisionPushListener(src => pushed.push(src.itemId));
        const { itemId, result } = ask();
        expect(result).toMatchObject({ state: 'answered', autoAnswered: true });
        expect((result.answer as any)).toMatchObject({ optionId: 'a', by: 'standing_policy', via: 'auto' });
        expect(item(itemId).state).toBe('answered');
        expect(item(itemId).decision!.answer).toMatchObject({ by: 'standing_policy', via: 'auto', optionId: 'a' });
        expect(item(itemId).decision!.delivery).toMatchObject({ state: 'pending', kind: 'answered' });
        expect(formatDecisionDelivery(itemId, item(itemId).decision!)).toContain('standing approval policy');
        expect(pushed).toHaveLength(0);
        expect(buildOwnerDecisions(meshId)).toHaveLength(0);
        expect(listRecentlyAnswered(meshId, 0)[0]).toMatchObject({ itemId, autoApplied: true });
        expect(summarizeStandingApprovals(0)).toEqual({ total: 1, byClass: { worktree_lifecycle: 1 } });
    });
    it('is undoable like any answer', () => {
        on('worktree_lifecycle');
        const { itemId } = ask();
        const r = answerMissionDecision({ meshId, itemId, undo: true }, { by: 'owner', via: 'dashboard' });
        expect(r).toMatchObject({ ok: true, action: 'undone' });
        expect(item(itemId).state).toBe('open');
    });
    it('class off, other, design_choice, or missing tag: asks', () => {
        on('worktree_lifecycle');
        for (const approvalClass of ['routing_adjust', 'other', 'design_choice', undefined]) {
            const { itemId, result } = ask({ question: `Q ${String(approvalClass)}?`, approvalClass });
            expect(item(itemId).state).toBe('open');
            expect(result.autoAnswered).toBeUndefined();
        }
        // even an explicitly enabled other/design_choice never auto-answers
        applyApprovalPolicyChange({ classes: { other: true, design_choice: true } }, owner);
        expect(ask({ question: 'Pick X?', approvalClass: 'other' }).result.autoAnswered).toBeUndefined();
        expect(ask({ question: 'Pick Y?', approvalClass: 'design_choice' }).result.autoAnswered).toBeUndefined();
    });
    it('no recommended option: asks', () => {
        on('worktree_lifecycle');
        const { itemId, result } = ask({ recommended: undefined });
        expect(item(itemId).state).toBe('open');
        expect(result.autoAnswered).toBeUndefined();
    });
    it('risk signal in the question or an option: asks and records standingPolicySkipped', () => {
        on('worktree_lifecycle');
        const q = ask({ question: 'Remove the worktree with rm -rf?' });
        expect(item(q.itemId).state).toBe('open');
        expect(q.result).toMatchObject({ standingPolicySkipped: 'risk_signal' });
        expect(item(q.itemId).decision!.standingPolicySkipped).toBe('risk_signal');
        const o = ask({ question: 'Clean up now?', options: [{ label: 'Delete branch -D' }, { label: 'Keep' }] });
        expect(item(o.itemId).state).toBe('open');
        expect(o.result).toMatchObject({ standingPolicySkipped: 'risk_signal' });
        expect(buildOwnerDecisions(meshId)).toHaveLength(2);
        expect(summarizeStandingApprovals(0).total).toBe(0);
    });
    it('a per-mesh override off keeps asking', () => {
        on('worktree_lifecycle');
        applyApprovalPolicyChange({ meshId, classes: { worktree_lifecycle: false } }, owner);
        expect(ask().result.autoAnswered).toBeUndefined();
    });
    it('the assistant decision_request verb path returns the answer in its response', () => {
        on('process_cleanup');
        const out = registerDecisionRequest(meshId, { question: 'Kill the orphaned process?', options: ['Yes', 'No'], recommended: 'a', approvalClass: 'process_cleanup' });
        expect(out).toMatchObject({ success: true, autoAnswered: true });
        expect((out.answer as any)).toMatchObject({ by: 'standing_policy', optionId: 'a' });
        const risky = registerDecisionRequest(meshId, { question: 'Kill the prod process?', options: ['Yes', 'No'], recommended: 'a', approvalClass: 'process_cleanup' });
        expect(risky).toMatchObject({ success: true, standingPolicySkipped: 'risk_signal' });
        expect(risky.autoAnswered).toBeUndefined();
    });
    it('judge is pure over the policy: verdicts', () => {
        on('validation_runs');
        const d = { question: 'Run the suite once?', options: [{ id: 'a', label: 'Run' }, { id: 'b', label: 'Skip' }], recommended: 'a', approvalClass: 'validation_runs' as const };
        expect(judgeStandingDecision(meshId, d)).toEqual({ apply: true, approvalClass: 'validation_runs', optionId: 'a' });
        expect(judgeStandingDecision(meshId, { ...d, recommended: undefined })).toEqual({ apply: false });
        expect(judgeStandingDecision(meshId, { ...d, question: 'Run it with the secret key?' })).toEqual({ apply: false, skipped: 'risk_signal' });
    });
});

describe('pushes (counts and ids only)', () => {
    it('approval_policy_changed keeps only vocabulary class ids and the actor enum', () => {
        const ev = projectApprovalPolicyChangedEvent({
            meshId: 'm_1', classesEnabled: ['public_publish', 'rm -rf /', 'public_publish'], classesDisabled: ['force_push'], by: 'assistant',
            // @ts-expect-error free text must not survive
            note: 'secret text',
        }, 5);
        expect(ev).toEqual({ event: 'agent:approval_policy_changed', timestamp: 5, policy: { meshId: 'm_1', classesEnabled: ['public_publish'], classesDisabled: ['force_push'], by: 'assistant' } });
        expect(JSON.stringify(ev)).not.toContain('secret text');
        expect(projectApprovalPolicyChangedEvent({ meshId: 'bad id!', classesEnabled: [], classesDisabled: [], by: 'x' as any }).policy).toEqual({ classesEnabled: [], classesDisabled: [], by: 'owner' });
    });
    it('scheduled_digest keeps a template id and counters only', () => {
        const ev = projectScheduledDigestEvent({ template: 'approval_digest', total: 5.7, byClass: { public_publish: 3, 'bad key': 2, other: -1 } as any }, 7);
        expect(ev).toEqual({ event: 'agent:scheduled_digest', timestamp: 7, digest: { template: 'approval_digest', total: 5, byClass: { public_publish: 3 } } });
        expect(projectScheduledDigestEvent({ template: 'Has Spaces And Text', total: 1 })).toBeUndefined();
    });
    it('the emitter forwards both events; zero-total digests and empty changes send nothing; no listener = no-op', () => {
        notifyScheduledDigest({ template: 'approval_digest', total: 2 });
        const sent: any[] = [];
        const off = createApprovalPolicyPushEmitter({ sendServer: p => sent.push(p) });
        notifyApprovalPolicyChanged({ classesEnabled: ['private_push'], classesDisabled: [], by: 'assistant' });
        notifyApprovalPolicyChanged({ classesEnabled: [], classesDisabled: [], by: 'owner' });
        notifyScheduledDigest({ template: 'approval_digest', total: 0 });
        notifyScheduledDigest({ template: 'approval_digest', total: 4, byClass: { public_publish: 3, worktree_lifecycle: 1 } });
        off();
        notifyScheduledDigest({ template: 'approval_digest', total: 9 });
        expect(sent.map(p => p.event)).toEqual(['agent:approval_policy_changed', 'agent:scheduled_digest']);
        expect(sent[1].digest).toEqual({ template: 'approval_digest', total: 4, byClass: { public_publish: 3, worktree_lifecycle: 1 } });
    });
});

describe('digest data', () => {
    it('summarizeStandingApprovals counts applied approvals since a time, by class', async () => {
        on('worktree_lifecycle', 'process_cleanup');
        ask({ question: 'Remove worktree A?' });
        ask({ question: 'Remove worktree B?' });
        ask({ question: 'Kill orphan?', approvalClass: 'process_cleanup' });
        expect(summarizeStandingApprovals(0)).toEqual({ total: 3, byClass: { worktree_lifecycle: 2, process_cleanup: 1 } });
        expect(summarizeStandingApprovals(Date.now() + 60_000)).toEqual({ total: 0, byClass: {} });
        // policy edits are in the audit file but are not "approvals handled"
        expect(readFileSync(approvalPolicyAuditPath(), 'utf-8')).toContain('policy_set');
    });
});

describe('coordinator prompt rendering', () => {
    it('no class enabled: nothing added and the ask-before-push line stays', () => {
        expect(renderStandingApprovalLines(meshId)).toEqual({ lines: [], pushAskSuppressed: false });
    });
    it('enabled classes are listed as "do not ask"; ask classes listed; push line dropped only with private_push', () => {
        on('worktree_lifecycle');
        const a = renderStandingApprovalLines(meshId);
        expect(a.lines[0]).toContain('`worktree_lifecycle`');
        expect(a.lines[0]).toContain('do NOT ask');
        expect(a.lines[1]).toContain('`force_push`');
        expect(a.lines[1]).not.toContain('`worktree_lifecycle`');
        expect(a.pushAskSuppressed).toBe(false);
        on('private_push');
        expect(renderStandingApprovalLines(meshId).pushAskSuppressed).toBe(true);
    });
    it('the public-publish policy line follows the standing classes (no blanket "ask the owner" once covered)', async () => {
        const { buildCoordinatorSystemPrompt } = await import('../../src/mesh/coordinator-prompt.js');
        const mesh: any = { id: meshId, name: 'm', repoIdentity: 'github.com/x/y', nodes: [], policy: { allowAutoPublishSubmoduleMainCommits: true } };
        const before = buildCoordinatorSystemPrompt({ mesh, coordinatorCliType: 'claude-cli' });
        expect(before).toContain('is NEVER published automatically');
        on('submodule_publish');
        const after = buildCoordinatorSystemPrompt({ mesh, coordinatorCliType: 'claude-cli' });
        expect(after).not.toContain('is NEVER published automatically');
        expect(after).toContain("covered by the owner's standing approval policy (`submodule_publish`)");
        expect(after).toContain('auto-publish unreachable submodule gitlink commits to a PROVEN PRIVATE');
    });
});

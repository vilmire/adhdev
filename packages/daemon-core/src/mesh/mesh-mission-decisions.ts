/**
 * Owner decisions (structured-missions design 2026-10-28 §6): the owner-side
 * ANSWER path, the `ownerDecisions` projection and the deadline pass.
 *
 * Who may call what is decided by the command layer
 * (commands/high-family/mission-decisions.ts); this module is the pure state
 * machine over the mission item store:
 *
 *   open ──answer──▶ answered ──change──▶ answered (answer_changed)
 *     ▲                  │
 *     └─────undo─────────┘                (answer_undone)
 *
 * Every write: bumps the mission version, appends a mission event, clears the
 * coordinator-prompt watermark (`promptAckedAt`, so the coordinator prompt
 * shows the new answer again), arms `delivery` (`pending`, stable
 * messageId = `decision:<itemId>:r<revision>`; the delivery tick in
 * mesh-mission-decision-delivery.ts sends it exactly once) and notifies the
 * live dashboard. Nothing here is reachable from a coordinator/worker tool.
 */
import { TRANSFER_OWNER_RELAY_INGRESS, transferIdFromDecisionKey } from '../transfer/agent-decision-key.js';
import {
    MISSION_LIMITS,
    isCarryOverMissionRecord,
    truncateMissionText,
    type MissionDecision,
    type MissionDecisionAnswer,
    type MissionDecisionDelivery,
} from '@adhdev/mesh-shared';
import { LOG } from '../logging/logger.js';
import { MeshRuntimeStore } from './mesh-runtime-store.js';
import type { MissionEventType, MissionItemRecord } from './mesh-mission-items-store.js';
import { getMeshMission, getMeshMissions } from './mesh-missions.js';
import { notifyMissionChanged } from './mesh-mission-change-notifier.js';
import { applyOwnerConfirmationAnswer } from './mesh-mission-owner-confirm.js';
import { applyQuotaOverrideAnswer, quotaOverrideAnswerGuard } from './mesh-quota-override.js';
import { notifyDecisionPush } from './mesh-mission-decision-push-notifier.js';
import { notifyDecisionAnswered } from './mesh-mission-decision-answer-notifier.js';

export type DecisionAnswerVia = 'dashboard' | 'assistant' | 'push' | 'cli' | 'watch';
export const DECISION_ANSWER_VIAS: readonly DecisionAnswerVia[] = ['dashboard', 'assistant', 'push', 'cli', 'watch'];

/** Free-text answer clamp (a long answer is truncated, never rejected). */
export const DECISION_ANSWER_TEXT_MAX = 1000;
export const DECISION_INTERPRETED_FROM_MAX = 500;

export type DecisionActor =
    | { by: 'owner'; via: DecisionAnswerVia; /** Provenance when the answer was relayed (e.g. `push_relay`); recorded on the answer and the event. */ ingress?: string }
    | { by: 'auto_recommended'; via: 'auto' }
    /** The owner's standing approval policy answered at creation (approval-policy/, design 2026-11-29). Undoable like any answer. */
    | { by: 'standing_policy'; via: 'auto' };

export interface DecisionAnswerRequest {
    /** Watch snapshots bind edits to the mission version as well as the answer revision. */
    expectedMissionVersion?: number;
    meshId: string;
    /** Optional cross-check only: an item moved to/from the carry-over mission is still found by id. */
    missionId?: string;
    itemId: string;
    optionId?: string;
    text?: string;
    interpretedFrom?: string;
    /** Clear the answer back to open (§6.4). */
    undo?: boolean;
    /** The decision revision the caller saw (`OwnerDecisionEntry.revision`). A different current revision is refused as stale. */
    expectedRevision?: number;
}

export type DecisionAnswerResult =
    | {
        ok: true;
        action: 'answered' | 'changed' | 'undone' | 'unchanged';
        meshId: string;
        missionId: string;
        itemId: string;
        question: string;
        revision: number;
        answer?: MissionDecisionAnswer;
        /** The delivery armed by this write (absent for `unchanged`, or an undo the coordinator never heard about). */
        delivery?: MissionDecisionDelivery;
    }
    | { ok: false; code: string; error: string; validOptions?: string[] };

function store(): MeshRuntimeStore {
    return MeshRuntimeStore.getInstance();
}

export function decisionMessageId(itemId: string, revision: number): string {
    return `decision:${itemId}:r${revision}`;
}

/** The coordinator was (or is about to be) told something about this decision. */
function coordinatorWasTold(prev: MissionDecisionDelivery | undefined): boolean {
    return !!prev && (prev.state !== 'pending' || prev.kind !== 'answered');
}

function fail(code: string, error: string, extra?: { validOptions?: string[] }): DecisionAnswerResult {
    return { ok: false, code, error, ...(extra ?? {}) };
}

/** `a: Label` / free text / both — how an answer reads to a human or the coordinator. */
export function describeDecisionAnswer(d: MissionDecision): string {
    const a = d.answer;
    if (!a) return '(no answer)';
    const opt = a.optionId ? d.options.find(o => o.id === a.optionId) : undefined;
    const parts = [
        a.optionId ? `${a.optionId}${opt ? `: ${opt.label}` : ''}` : '',
        a.text ?? '',
    ].filter(Boolean);
    return parts.join(' — ') || '(no text)';
}

/**
 * Record, change or undo the answer of one decision item. Last-write-wins:
 * answering an answered item replaces it (`answer_changed`); the same answer
 * again is an idempotent `unchanged`.
 */
export function answerMissionDecision(
    req: DecisionAnswerRequest,
    actor: DecisionActor,
    nowMs: number = Date.now(),
): DecisionAnswerResult {
    const s = store();
    const result = s.transaction((): DecisionAnswerResult => {
        const items = s.missionItems();
        const item = items.getItem(req.meshId, req.itemId);
        if (!item || item.kind !== 'decision' || !item.decision) {
            return fail('decision_not_found', `no decision item '${req.itemId}' on this mesh`);
        }
        const d = item.decision;
        if (actor.via === 'watch') {
            // Inside the same SQLite transaction as the write: a stale tap cannot race a
            // dashboard answer, a prompt edit, an expiry or a mission/session replacement.
            const mission = s.getMission(req.meshId, item.missionId);
            if (!('ingress' in actor) || !actor.ingress?.startsWith('watch_companion:')) return fail('decision_answer_not_allowed', 'watch ingress required');
            if (item.state !== 'open') return fail('decision_not_open', 'reload the decision');
            if (!Number.isInteger(req.expectedRevision) || !Number.isInteger(req.expectedMissionVersion)
                || !mission || mission.version !== req.expectedMissionVersion) return fail('stale_revision', 'reload the decision');
            if (d.dueAt && (!Number.isFinite(Date.parse(d.dueAt)) || Date.parse(d.dueAt) <= nowMs)) return fail('decision_expired', 'reload the decision');
        }
        // A transfer-approval decision is answered where the real approvals are sent: the dashboard, or the
        // transfer module after it approved/cancelled on both machines on the owner's chat words (owner-decision.ts).
        // A plain assistant `decision_answer` or the push relay must never stand in for the owner.
        if (transferIdFromDecisionKey(item.dedupeKey) && (actor.via === 'assistant' || actor.via === 'push' || actor.via === 'watch')
            && !(actor.via === 'assistant' && 'ingress' in actor && actor.ingress === TRANSFER_OWNER_RELAY_INGRESS)) {
            return fail('transfer_decision_dashboard_only', 'a file-transfer approval is not answered with decision_answer: approve or reject the transfer itself (file_transfer action approve/reject), or from the dashboard');
        }
        if (item.state !== 'open' && item.state !== 'answered') {
            return fail('decision_not_open', `decision is ${item.state} — it can no longer be answered`);
        }
        const nowIso = new Date(nowMs).toISOString();
        const prevRevision = d.answerRevision ?? (d.answer ? 1 : 0);
        const { promptAckedAt: _seen, ...dRest } = d;
        if (typeof req.expectedRevision === 'number' && req.expectedRevision !== prevRevision) {
            return fail('stale_revision', `this decision changed (revision ${prevRevision}, you saw ${req.expectedRevision}) - reload it and decide again`);
        }

        // ── undo ──
        if (req.undo === true) {
            if (item.state !== 'answered' || !d.answer) return fail('nothing_to_undo', 'this decision has no answer to undo');
            const revision = prevRevision + 1;
            const told = coordinatorWasTold(d.delivery) && d.delivery?.kind !== 'undone';
            const { answer: _a, delivery: _dl, ...rest } = dRest;
            const delivery: MissionDecisionDelivery | undefined = told
                ? { messageId: decisionMessageId(item.id, revision), state: 'pending', kind: 'undone' }
                : undefined;
            items.updateItem(req.meshId, item.id, {
                state: 'open',
                decision: { ...rest, answerRevision: revision, ...(delivery ? { delivery } : {}) },
            });
            items.appendEvent(req.meshId, item.missionId, 'decision_answer_undone', actor.by, {
                itemId: item.id, revision, via: actor.via, wasVia: d.answer.via, wasAnswer: truncateMissionText(describeDecisionAnswer(d), 200), notifyCoordinator: told,
            });
            items.bumpVersion(req.meshId, item.missionId, nowIso);
            return { ok: true, action: 'undone', meshId: req.meshId, missionId: item.missionId, itemId: item.id, question: d.question, revision, ...(delivery ? { delivery } : {}) };
        }

        // ── answer / change ──
        let optionId = typeof req.optionId === 'string' ? req.optionId.trim() : '';
        let rawText = typeof req.text === 'string' ? req.text.trim() : '';
        // A text answer that IS an option ("b", "B", or its exact label) is that option — callers
        // that lack the option list (e.g. the CLI changing an already-answered item) send text.
        if (!optionId && rawText) {
            const t = rawText.toLowerCase();
            const hit = d.options.find(o => o.id.toLowerCase() === t || o.label.trim().toLowerCase() === t);
            if (hit) { optionId = hit.id; rawText = ''; }
        }
        if (!optionId && !rawText) return fail('answer_required', 'give an optionId or a text answer');
        if (optionId && !d.options.some(o => o.id === optionId)) {
            return fail('unknown_option', `option '${optionId}' does not exist on this decision`, { validOptions: d.options.map(o => o.id) });
        }
        if (rawText && !optionId && !d.allowFreeText && d.options.length > 0) {
            return fail('free_text_not_allowed', 'this decision only accepts one of its options', { validOptions: d.options.map(o => o.id) });
        }
        // A quota override is granted by the owner from the dashboard/CLI only (mesh-quota-override.ts).
        const quotaRefusal = quotaOverrideAnswerGuard(item.dedupeKey, actor.via, optionId || undefined);
        if (quotaRefusal) return fail(quotaRefusal.code, quotaRefusal.error);
        const interpretedFrom = typeof req.interpretedFrom === 'string' ? req.interpretedFrom.trim() : '';
        if (actor.via === 'assistant' && !interpretedFrom) {
            return fail('interpreted_from_required', 'an assistant answer must carry the owner\'s words (interpretedFrom)');
        }
        const text = rawText ? truncateMissionText(rawText, DECISION_ANSWER_TEXT_MAX) : '';
        const same = item.state === 'answered' && d.answer
            && (d.answer.optionId ?? '') === optionId && (d.answer.text ?? '') === text;
        if (same) {
            return { ok: true, action: 'unchanged', meshId: req.meshId, missionId: item.missionId, itemId: item.id, question: d.question, revision: prevRevision, answer: d.answer! };
        }

        const wasAnswered = item.state === 'answered';
        const prev = d.delivery;
        const told = coordinatorWasTold(prev);
        // 'changed' = the coordinator holds an earlier answer it must now replace.
        const changed = told && (wasAnswered || prev?.kind === 'undone' && prev.state === 'pending');
        const kind: NonNullable<MissionDecisionDelivery['kind']> = changed ? 'changed' : 'answered';
        const revision = prevRevision + 1;
        const answer: MissionDecisionAnswer = {
            ...(optionId ? { optionId } : {}),
            ...(text ? { text } : {}),
            by: actor.by,
            via: actor.via,
            ...('ingress' in actor && actor.ingress ? { ingress: actor.ingress } : {}),
            ...(interpretedFrom ? { interpretedFrom: truncateMissionText(interpretedFrom, DECISION_INTERPRETED_FROM_MAX) } : {}),
            at: nowIso,
        };
        const delivery: MissionDecisionDelivery = { messageId: decisionMessageId(item.id, revision), state: 'pending', kind };
        items.updateItem(req.meshId, item.id, {
            state: 'answered',
            decision: { ...dRest, answer, answerRevision: revision, delivery },
        });
        const eventType: MissionEventType = wasAnswered ? 'decision_answer_changed' : 'decision_answered';
        items.appendEvent(req.meshId, item.missionId, eventType, actor.by, {
            itemId: item.id, revision,
            ...(optionId ? { optionId } : {}),
            ...(text ? { text: truncateMissionText(text, 200) } : {}),
            via: actor.via,
            ...('ingress' in actor && actor.ingress ? { ingress: actor.ingress } : {}),
            ...(interpretedFrom ? { interpretedFrom: truncateMissionText(interpretedFrom, 200) } : {}),
            ...(wasAnswered && d.answer ? { previous: truncateMissionText(describeDecisionAnswer(d), 200) } : {}),
        });
        items.bumpVersion(req.meshId, item.missionId, nowIso);
        return { ok: true, action: wasAnswered ? 'changed' : 'answered', meshId: req.meshId, missionId: item.missionId, itemId: item.id, question: d.question, revision, answer, delivery };
    });
    if (result.ok && result.action !== 'unchanged') {
        // "Reopen" on a coordinator's owner_abandoned confirmation reopens the mission (acceptance 11).
        if (result.action !== 'undone') applyOwnerConfirmationAnswer(req.meshId, req.itemId);
        try { applyQuotaOverrideAnswer(req.meshId, req.itemId); } catch (e: any) { LOG.warn('MissionDecision', `quota override sync for ${req.itemId} failed: ${e?.message || e}`); }
        notifyMissionChanged(req.meshId);
        notifyDecisionAnswered({
            meshId: req.meshId, missionId: result.missionId, itemId: result.itemId, action: result.action, revision: result.revision,
            ...(result.action !== 'undone' ? { by: actor.by, via: actor.via, ...(result.answer?.optionId ? { optionId: result.answer.optionId } : {}) } : {}),
        });
    }
    return result;
}

// ─── projection (§6.1) ──────────────────────────────────────────────────────

export interface OwnerDecisionEntry {
    meshId: string;
    missionId: string;
    missionTitle: string;
    itemId: string;
    question: string;
    context?: string;
    options: Array<{ id: string; label: string; detail?: string }>;
    recommended?: string;
    allowFreeText: boolean;
    urgency: 'normal' | 'blocking';
    dueAt?: string;
    onDue: 'remind' | 'apply_recommended';
    /** Who asked: the coordinator, a worker report, or the daemon itself (owner-confirmation items). */
    source: 'coordinator' | 'worker' | 'daemon';
    createdAt: string;
    /** True when the item sits in the mesh's carry-over mission. */
    carryOver?: true;
    remindedAt?: string;
    /** Set on a file-transfer approval (agent request): the dashboard renders the preview card and sends the approvals. */
    transferId?: string;
    /** Answer revision (0 = never answered). Callers echo it as `expectedRevision` to refuse answering a changed decision. */
    revision: number;
}

function sourceOf(createdBy: string | undefined): OwnerDecisionEntry['source'] {
    if (createdBy?.startsWith('worker')) return 'worker';
    if (createdBy?.startsWith('daemon')) return 'daemon';
    return 'coordinator';
}

function dueMs(iso: string | undefined): number {
    if (!iso) return Number.POSITIVE_INFINITY;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

/** Blocking first, then nearest dueAt, then oldest. Pure. */
export function compareOwnerDecisions(a: OwnerDecisionEntry, b: OwnerDecisionEntry): number {
    const ba = a.urgency === 'blocking' ? 0 : 1;
    const bb = b.urgency === 'blocking' ? 0 : 1;
    if (ba !== bb) return ba - bb;
    const da = dueMs(a.dueAt);
    const db = dueMs(b.dueAt);
    if (da !== db) return da < db ? -1 : 1;
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}

function toEntry(item: MissionItemRecord, missionTitle: string, carryOver: boolean): OwnerDecisionEntry | null {
    const d = item.decision;
    if (!d) return null;
    return {
        meshId: item.meshId,
        missionId: item.missionId,
        missionTitle,
        itemId: item.id,
        question: d.question || item.text,
        ...(d.context ? { context: d.context } : {}),
        options: d.options.map(o => ({ id: o.id, label: o.label, ...(o.detail ? { detail: o.detail } : {}) })),
        ...(d.recommended ? { recommended: d.recommended } : {}),
        allowFreeText: d.allowFreeText,
        urgency: d.urgency,
        ...(d.dueAt ? { dueAt: d.dueAt } : {}),
        onDue: d.onDue,
        source: sourceOf(item.createdBy),
        createdAt: item.createdAt,
        revision: d.answerRevision ?? (d.answer ? 1 : 0),
        ...(carryOver ? { carryOver: true as const } : {}),
        ...(d.remindedAt ? { remindedAt: d.remindedAt } : {}),
        ...(transferIdFromDecisionKey(item.dedupeKey) ? { transferId: transferIdFromDecisionKey(item.dedupeKey)! } : {}),
    };
}

/** Open (unanswered, not withdrawn/superseded) decisions of one mesh across all its missions, carry-over included. Computed at query time. */
export function buildOwnerDecisions(meshId: string): OwnerDecisionEntry[] {
    const items = store().missionItems().listOpenByKind(meshId, 'decision');
    const missionCache = new Map<string, { title: string; carryOver: boolean }>();
    const out: OwnerDecisionEntry[] = [];
    for (const item of items) {
        let m = missionCache.get(item.missionId);
        if (!m) {
            const rec = getMeshMission(meshId, item.missionId);
            m = { title: rec?.title ?? item.missionId, carryOver: rec ? isCarryOverMissionRecord(rec) : false };
            missionCache.set(item.missionId, m);
        }
        const e = toEntry(item, m.title, m.carryOver);
        if (e) out.push(e);
    }
    return out.sort(compareOwnerDecisions);
}

export interface OpenLiveCheckEntry {
    meshId: string;
    missionId: string;
    missionTitle: string;
    itemId: string;
    text: string;
    machine?: string;
    /** `failed` = the owner reported "doesn't work"; it stays listed until re-checked. */
    state: 'open' | 'failed';
    createdAt: string;
    carryOver?: true;
    /** Carry-over history (from `items_moved` events): last carry time, mission it came from, how many times it was carried. */
    carriedOverAt?: string;
    carriedFromMissionId?: string;
    carryCount?: number;
    /** Old enough (or carried often enough) that the owner should probably retire it; never auto-closed. */
    stale?: true;
}

export const LIVE_CHECK_STALE_AGE_MS = 14 * 24 * 3600 * 1000;
export const LIVE_CHECK_STALE_CARRY_COUNT = 2;

/** Per-item carry history of one mission, read from its inbound `items_moved` events. */
function carryHistory(meshId: string, missionId: string): Map<string, { at: string; from?: string; count: number }> {
    const out = new Map<string, { at: string; from?: string; count: number }>();
    for (const e of store().missionItems().listEvents(meshId, missionId, { types: ['items_moved'], limit: 500 })) {
        if (e.payload.dir !== 'in' || !Array.isArray(e.payload.ids)) continue;
        const from = typeof e.payload.from === 'string' ? e.payload.from : undefined;
        for (const id of e.payload.ids) {
            if (typeof id !== 'string') continue;
            const prev = out.get(id);
            out.set(id, { at: e.at, ...(from ?? prev?.from ? { from: from ?? prev?.from } : {}), count: (prev?.count ?? 0) + 1 });
        }
    }
    return out;
}

/** Open and failed `live_check` items of one mesh (the "needs you" page lists them next to decisions). Oldest first. */
export function buildOpenLiveChecks(meshId: string, nowMs: number = Date.now()): OpenLiveCheckEntry[] {
    const historyCache = new Map<string, ReturnType<typeof carryHistory>>();
    const missionCache = new Map<string, { title: string; carryOver: boolean }>();
    return store().missionItems().listByKindStates(meshId, 'live_check', ['open', 'failed']).map(item => {
        let m = missionCache.get(item.missionId);
        if (!m) {
            const rec = getMeshMission(meshId, item.missionId);
            m = { title: rec?.title ?? item.missionId, carryOver: rec ? isCarryOverMissionRecord(rec) : false };
            missionCache.set(item.missionId, m);
        }
        let history = historyCache.get(item.missionId);
        if (!history) { history = carryHistory(meshId, item.missionId); historyCache.set(item.missionId, history); }
        const carried = history.get(item.id);
        const createdMs = Date.parse(item.createdAt);
        const stale = (carried?.count ?? 0) >= LIVE_CHECK_STALE_CARRY_COUNT || (Number.isFinite(createdMs) && nowMs - createdMs > LIVE_CHECK_STALE_AGE_MS);
        return {
            meshId, missionId: item.missionId, missionTitle: m.title, itemId: item.id, text: item.text,
            ...(carried ? { carriedOverAt: carried.at, carryCount: carried.count, ...(carried.from ? { carriedFromMissionId: carried.from } : {}) } : {}),
            ...(stale ? { stale: true as const } : {}),
            state: item.state === 'failed' ? 'failed' as const : 'open' as const,
            ...(item.machine ? { machine: item.machine } : {}),
            createdAt: item.createdAt,
            ...(m.carryOver ? { carryOver: true as const } : {}),
        };
    });
}

export interface MissionStructureEntry {
    meshId: string;
    missionId: string;
    summary?: string;
    /** Set once the mission is closed (`outcome` / `outcome_reason` as recorded); lets the dashboard flag a missing `scope:` statement. */
    outcome?: string;
    outcomeReason?: string;
    openItems: { remaining: number; live_check: number; decision: number; evidence: number };
    /** The auto carry-over mission (the dashboard localizes its title instead of showing the stored string). */
    carryOver?: true;
}

/**
 * Per-mission structured facts for the dashboard Overview cards (summary, open item
 * counts, carry-over flag). A side channel on the decisions list so the strict
 * mesh.status mission wire does not have to grow. Only missions that carry something.
 */
export function buildMissionStructure(meshId: string): MissionStructureEntry[] {
    const items = store().missionItems();
    const counts = items.openCountsByMission(meshId);
    const out: MissionStructureEntry[] = [];
    for (const m of getMeshMissions(meshId)) {
        const st = items.getStructured(meshId, m.id);
        const openItems = counts.get(m.id) ?? { remaining: 0, live_check: 0, decision: 0, evidence: 0 };
        const carryOver = isCarryOverMissionRecord({ isCarryOver: st?.isCarryOver, title: m.title });
        const total = openItems.remaining + openItems.live_check + openItems.decision + openItems.evidence;
        if (!st?.summary && total === 0 && !carryOver && !st?.outcome) continue;
        out.push({
            meshId, missionId: m.id,
            ...(st?.summary ? { summary: st.summary } : {}),
            ...(st?.outcome ? { outcome: st.outcome } : {}),
            ...(st?.outcomeReason ? { outcomeReason: st.outcomeReason } : {}),
            openItems,
            ...(carryOver ? { carryOver: true as const } : {}),
        });
    }
    return out;
}

export interface RecentlyAnsweredDecision {
    meshId: string;
    missionId: string;
    itemId: string;
    question: string;
    answer: MissionDecisionAnswer;
    revision: number;
    deliveryState?: MissionDecisionDelivery['state'];
    /** Auto-applied answers are shown as such and stay undoable. */
    autoApplied: boolean;
    /** Enough of the question to let the owner change the answer in place (dashboard). */
    options: Array<{ id: string; label: string; detail?: string }>;
    recommended?: string;
    allowFreeText: boolean;
}

/** Answers recorded within `sinceMs` (digest "auto-applied yesterday", undo affordance). Newest first. */
export function listRecentlyAnswered(meshId: string, sinceMs: number): RecentlyAnsweredDecision[] {
    const cutoff = new Date(sinceMs).toISOString();
    return store().missionItems().listByKindStates(meshId, 'decision', ['answered'])
        .filter(i => i.decision?.answer && i.decision.answer.at >= cutoff)
        .map(i => ({
            meshId, missionId: i.missionId, itemId: i.id,
            question: i.decision!.question,
            answer: i.decision!.answer!,
            revision: i.decision!.answerRevision ?? 1,
            ...(i.decision!.delivery ? { deliveryState: i.decision!.delivery.state } : {}),
            autoApplied: i.decision!.answer!.by === 'auto_recommended' || i.decision!.answer!.by === 'standing_policy',
            options: i.decision!.options.map(o => ({ id: o.id, label: o.label, ...(o.detail ? { detail: o.detail } : {}) })),
            ...(i.decision!.recommended ? { recommended: i.decision!.recommended } : {}),
            allowFreeText: i.decision!.allowFreeText,
        }))
        .sort((a, b) => (a.answer.at < b.answer.at ? 1 : -1));
}

// ─── deadlines (§6.5) ───────────────────────────────────────────────────────

export interface DeadlinePassResult {
    autoApplied: string[];
    reminded: string[];
}

/**
 * One deadline pass over a mesh's OPEN decisions. Past `dueAt`:
 * `apply_recommended` (+ a valid recommended option) → auto-answered
 * (`by: auto_recommended`, `via: auto`, undoable, delivered like any answer);
 * otherwise `remind` → `remindedAt` stamped once per due crossing (the push /
 * nudge itself is the notification bundles' job). Withdrawn / superseded /
 * answered items are not open and never visited.
 */
export function processDecisionDeadlines(meshId: string, nowMs: number = Date.now()): DeadlinePassResult {
    const s = store();
    const out: DeadlinePassResult = { autoApplied: [], reminded: [] };
    const nowIso = new Date(nowMs).toISOString();
    for (const item of s.missionItems().listOpenByKind(meshId, 'decision')) {
        const d = item.decision;
        if (!d?.dueAt) continue;
        const due = Date.parse(d.dueAt);
        if (!Number.isFinite(due) || due > nowMs) continue;
        if (d.onDue === 'apply_recommended' && d.recommended && d.options.some(o => o.id === d.recommended)) {
            const r = answerMissionDecision({ meshId, itemId: item.id, optionId: d.recommended }, { by: 'auto_recommended', via: 'auto' }, nowMs);
            if (r.ok) out.autoApplied.push(item.id);
            continue;
        }
        // remind: once per due crossing (a later re-ask with a new dueAt re-arms it)
        if (d.remindedAt && d.remindedAt >= d.dueAt) continue;
        s.transaction(() => {
            const items = s.missionItems();
            items.updateItem(meshId, item.id, { decision: { ...d, remindedAt: nowIso } });
            items.appendEvent(meshId, item.missionId, 'decision_reminded', 'daemon', {
                itemId: item.id, dueAt: d.dueAt, urgency: d.urgency,
                question: truncateMissionText(d.question, MISSION_LIMITS.question),
            });
            items.bumpVersion(meshId, item.missionId, nowIso);
        });
        out.reminded.push(item.id);
        // Only a BLOCKING decision re-pushes; a normal one's remind stays in the inbox/digest.
        if (d.urgency === 'blocking') notifyDecisionPush({ meshId, missionId: item.missionId, itemId: item.id, reason: 'remind' });
        notifyMissionChanged(meshId);
    }
    return out;
}

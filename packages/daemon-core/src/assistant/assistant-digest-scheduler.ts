/**
 * Assistant-facing delivery for scheduled jobs (2026-11-29 scheduled-jobs
 * design). The daily digest used to be decided here (`assistant.json`
 * `digestHour`, once per local day); the WHEN now belongs to the schedule loop
 * (`schedules/`), and this class only answers "can the assistant take this
 * input right now, and if so queue it": the `assistant_summary` template (the
 * old digest, same readiness / modal / followsProjects / relayBusy conditions)
 * and the `assistant_message` template.
 *
 * Same delivery as the idle review turn (relay `enqueueInput`, held until the
 * assistant is ready, pinned to the session it was evaluated for). Delivery is
 * always `queue`: the input never interrupts a busy assistant.
 *
 * `assistant.json` `digestHour` / `lastDigestAt` are legacy: they are read
 * once, on the first boot without `schedules.json`, to seed the morning
 * schedule, and are ignored afterwards.
 */

/** The pre-schedules default digest hour (the morning default schedule's 09:00; migration fallback). */
export const DEFAULT_DIGEST_HOUR = 9;

export const DIGEST_INPUT_TEXT = '[ADHDev digest] Daily summary. For the projects you follow, tell the user in at most three short lines '
    + 'what finished, what is blocked, and what needs their decision since the last summary. Read project_status only where you need to. '
    + 'If nothing changed, say so in one line.';

export interface AssistantDigestPorts {
    liveSessionId(): string | null;
    isReady(sessionId: string): boolean;
    modalOpen(sessionId: string): boolean;
    /** The assistant follows at least one project (open relay thread). */
    followsProjects(): boolean;
    relayBusy(): boolean;
    enqueue(input: { source: 'digest'; text: string; messageId: string; forSessionId: string }): void;
    /** Owner-decision block for the "needs you" part (decision-nudge.ts); empty/absent → none. */
    decisionSection?(now: number): string;
    /** Missions whose git evidence says "landed but still open" / "finished but not landed" (mission-git-digest.ts); empty/absent → none. */
    missionGitSection?(now: number): string;
}

export type DigestOutcome =
    | { fired: true; messageId: string }
    | { fired: false; reason: 'no_session' | 'not_ready' | 'nothing_followed' | 'busy' };

export interface AssistantDigestFireOptions {
    /** Narrow the summary to these project names (`assistant_summary` with scope "selected"). */
    projects?: readonly string[];
    /** Replace the summary text (the `assistant_message` template): sent as is, no decision/git sections. */
    text?: string;
    /** Message id; default `digest:<now>`. */
    messageId?: string;
    /** The summary needs a followed project; a fixed message does not. Default true. */
    requireFollowedProjects?: boolean;
}

export class AssistantDigestScheduler {
    constructor(private readonly ports: AssistantDigestPorts) {}

    /** Queue the digest (or the given text) now if the assistant can take it; never throws on a missing section. */
    fire(now: number, opts: AssistantDigestFireOptions = {}): DigestOutcome {
        const sid = this.ports.liveSessionId();
        if (!sid) return { fired: false, reason: 'no_session' };
        if (!this.ports.isReady(sid) || this.ports.modalOpen(sid)) return { fired: false, reason: 'not_ready' };
        if (opts.requireFollowedProjects !== false && !this.ports.followsProjects()) return { fired: false, reason: 'nothing_followed' };
        if (this.ports.relayBusy()) return { fired: false, reason: 'busy' };
        const messageId = opts.messageId ?? `digest:${now}`;
        if (opts.text !== undefined) {
            this.ports.enqueue({ source: 'digest', text: opts.text, messageId, forSessionId: sid });
            return { fired: true, messageId };
        }
        let section = '';
        try { section = this.ports.decisionSection?.(now) ?? ''; } catch { /* the digest is still worth sending */ }
        let gitSection = '';
        try { gitSection = this.ports.missionGitSection?.(now) ?? ''; } catch { /* the digest is still worth sending */ }
        section = [section, gitSection].filter(Boolean).join('\n\n');
        const scope = opts.projects && opts.projects.length > 0
            ? `\nOnly cover these projects: ${opts.projects.join(', ')}.`
            : '';
        const base = `${DIGEST_INPUT_TEXT}${scope}`;
        this.ports.enqueue({ source: 'digest', text: section ? `${base}\n\n${section}` : base, messageId, forSessionId: sid });
        return { fired: true, messageId };
    }
}

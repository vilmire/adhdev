/**
 * Host-supplied ports of the schedule runtime. The push sink and the
 * standing-approval summary live in other modules (`approval-policy/`); the
 * host registers them here at wiring time and the loop reads them on every
 * tick, so boot order does not matter. Unregistered → a logged no-op (standalone
 * has no server leg; unit tests).
 *
 *   setScheduleHostPorts({
 *     pushDigest: (p) => notifyScheduledDigest(p),                 // approval-policy/push.ts
 *     approvalSummary: (since) => summarizeStandingApprovals(since), // approval-policy/digest.ts
 *   });
 */
import { LOG } from '../logging/logger.js';
import type { ScheduleDigestPayload, ScheduleRunnerPorts } from './schedule-runner.js';

export type ScheduleHostPorts = Partial<Pick<ScheduleRunnerPorts, 'pushDigest' | 'approvalSummary' | 'needsYouSummary' | 'quotaSummary'>>;

let host: ScheduleHostPorts = {};

export function setScheduleHostPorts(ports: ScheduleHostPorts | null): void {
    host = ports ?? {};
}

export function getScheduleHostPorts(): ScheduleHostPorts {
    return host;
}

/** Fallbacks used when the host registered nothing. */
export const NOOP_SCHEDULE_PUSH = (p: ScheduleDigestPayload): void => {
    LOG.info('Schedules', `digest push not wired (${p.template}, total ${p.total}); dropped`);
};

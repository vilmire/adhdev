import { describe, expect, it } from 'vitest';
import { AssistantDigestScheduler, DIGEST_INPUT_TEXT, type AssistantDigestPorts } from '../../src/assistant/assistant-digest-scheduler.js';
import { normalizeAssistantRegistryEntry } from '../../src/assistant/assistant-registry.js';

/**
 * Delivery half of the digest (scheduled-jobs design 2026-11-29): the schedule loop decides WHEN, this
 * decides whether the assistant can take the input now and queues it.
 */
function ports(over: Partial<AssistantDigestPorts> = {}) {
    const enqueued: unknown[] = [];
    const p: AssistantDigestPorts = {
        liveSessionId: () => 'asst',
        isReady: () => true,
        modalOpen: () => false,
        followsProjects: () => true,
        relayBusy: () => false,
        enqueue: (i) => { enqueued.push(i); },
        ...over,
    };
    return { p, enqueued };
}
const NOW = new Date(2026, 9, 18, 9, 5).getTime();

describe('AssistantDigestScheduler.fire', () => {
    it('queues the digest text pinned to the live session', () => {
        const { p, enqueued } = ports();
        const r = new AssistantDigestScheduler(p).fire(NOW);
        expect(r).toEqual({ fired: true, messageId: `digest:${NOW}` });
        expect(enqueued[0]).toMatchObject({ source: 'digest', text: DIGEST_INPUT_TEXT, forSessionId: 'asst' });
    });

    it('waits for a ready, idle assistant that follows something', () => {
        expect(new AssistantDigestScheduler(ports({ liveSessionId: () => null }).p).fire(NOW)).toEqual({ fired: false, reason: 'no_session' });
        expect(new AssistantDigestScheduler(ports({ isReady: () => false }).p).fire(NOW)).toEqual({ fired: false, reason: 'not_ready' });
        expect(new AssistantDigestScheduler(ports({ modalOpen: () => true }).p).fire(NOW)).toEqual({ fired: false, reason: 'not_ready' });
        expect(new AssistantDigestScheduler(ports({ followsProjects: () => false }).p).fire(NOW)).toEqual({ fired: false, reason: 'nothing_followed' });
        expect(new AssistantDigestScheduler(ports({ relayBusy: () => true }).p).fire(NOW)).toEqual({ fired: false, reason: 'busy' });
    });

    it('a fixed message needs no followed project, and is sent as is (no decision/git sections)', () => {
        const { p, enqueued } = ports({ followsProjects: () => false, decisionSection: () => 'DECISIONS' });
        const r = new AssistantDigestScheduler(p).fire(NOW, { text: 'check deps', messageId: 'schedule:j1:1', requireFollowedProjects: false });
        expect(r).toEqual({ fired: true, messageId: 'schedule:j1:1' });
        expect(enqueued[0]).toMatchObject({ text: 'check deps', messageId: 'schedule:j1:1' });
    });

    it('a selected-projects summary names them', () => {
        const { p, enqueued } = ports();
        new AssistantDigestScheduler(p).fire(NOW, { projects: ['blog', 'api'] });
        expect((enqueued[0] as any).text).toBe(`${DIGEST_INPUT_TEXT}\nOnly cover these projects: blog, api.`);
    });

    it('the registry still keeps the legacy digestHour (number or null) and lastDigestAt, and drops a bad hour', () => {
        const base = { cliType: 'claude-cli', workspace: '/w', createdAt: 1 };
        expect(normalizeAssistantRegistryEntry({ ...base, digestHour: 7, lastDigestAt: 5 })).toMatchObject({ digestHour: 7, lastDigestAt: 5 });
        expect(normalizeAssistantRegistryEntry({ ...base, digestHour: null })).toMatchObject({ digestHour: null });
        expect(normalizeAssistantRegistryEntry({ ...base, digestHour: 24 })).not.toHaveProperty('digestHour');
    });
});

describe('AssistantDigestScheduler — mission git section', () => {
    it('appends the git-evidence block after the decision block, and a failing section never blocks the digest', () => {
        const { p, enqueued } = ports({ decisionSection: () => 'DECISIONS', missionGitSection: () => 'GIT MISSIONS' });
        new AssistantDigestScheduler(p).fire(NOW);
        expect((enqueued[0] as any).text).toBe(`${DIGEST_INPUT_TEXT}\n\nDECISIONS\n\nGIT MISSIONS`);

        const broken = ports({ missionGitSection: () => { throw new Error('boom'); } });
        expect(new AssistantDigestScheduler(broken.p).fire(NOW).fired).toBe(true);
        expect((broken.enqueued[0] as any).text).toBe(DIGEST_INPUT_TEXT);
    });
});

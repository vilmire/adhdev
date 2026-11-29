/**
 * Owner-turn authority (design 2026-11-30 §2.2, P1): grant / deny per input source, a fabricated
 * `interpretedFrom` is refused, the authority is turn-scoped (several actions, ends at commit) and every use is audited.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAssistantServices, setAssistantServicesForTests, type AssistantServices } from '../../src/assistant/assistant-services.js';
import { ASSISTANT_INPUT_TEXT_MAX_CHARS } from '../../src/assistant/assistant-input-log.js';
import {
    checkOwnerTurnAction, ownerTurnAuditPath, ownerTurnAuthority, setOwnerTurnAuditDirForTest, verifyInterpretedFrom,
} from '../../src/assistant/owner-turn-authority.js';
import type { AssistantInputSource } from '../../src/assistant/store-guards.js';

const SID = 'assistant-1';
let dir: string;
let svc: AssistantServices;
const SAY = 'please turn on the fast approval preset, I am tired of the prompts';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'adhdev-owner-turn-'));
    svc = createAssistantServices({ configDir: dir, listMeshes: () => [] });
    setAssistantServicesForTests(svc);
    setOwnerTurnAuditDirForTest(dir);
    svc.inputLog.begin(SID);
});
afterEach(() => {
    setOwnerTurnAuditDirForTest(null);
    setAssistantServicesForTests(null);
    rmSync(dir, { recursive: true, force: true });
});

const audit = (): Array<Record<string, unknown>> => existsSync(ownerTurnAuditPath())
    ? readFileSync(ownerTurnAuditPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];

describe('ownerTurnAuthority — which turns grant', () => {
    it('grants a turn opened by the owner\'s message and returns that message', () => {
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY, at: 1234 });
        expect(ownerTurnAuthority(SID)).toEqual({ ok: true, sessionId: SID, turnId: 't1', messageId: 'm1', text: SAY, openedAt: 1234, unverified: false });
    });

    it('grants the unverified standalone dashboard human (same rule as the decision gate)', () => {
        svc.inputLog.append(SID, 'human_unverified', { messageId: 'm1', text: SAY });
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: true, unverified: true });
    });

    it.each<AssistantInputSource>(['relay', 'progress', 'stall', 'restart_note', 'first_run', 'previous_session', 'digest', 'review', 'memory_notice'])(
        'never grants a turn opened by %s',
        (source) => {
            svc.inputLog.append(SID, source, { messageId: 'x1' });
            expect(ownerTurnAuthority(SID)).toEqual({ ok: false, sessionId: SID, code: 'not_owner_turn' });
            expect(checkOwnerTurnAction(SID, 'anything', { action: 'test' })).toMatchObject({ ok: false, code: 'no_owner_utterance' });
        },
    );

    it('a human line that JOINS a relay-opened turn (steer) does not turn it into an owner turn', () => {
        svc.inputLog.append(SID, 'relay', { messageId: 'r1' });
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY });
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: false, code: 'not_owner_turn' });
    });

    it('never grants the server-stamped ws source (strict), only the decision gate\'s lenient reading does', () => {
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY, serverStamped: true });
        expect(ownerTurnAuthority(SID)).toEqual({ ok: false, sessionId: SID, code: 'server_stamped' });
        expect(ownerTurnAuthority(SID, { lenient: true })).toMatchObject({ ok: true });
    });

    it('denies with no session, no turn, and after the turn committed', () => {
        expect(ownerTurnAuthority('')).toMatchObject({ ok: false, code: 'no_session' });
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: false, code: 'no_turn' });
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY });
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: true });
        svc.inputLog.closeTurn(SID);
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: false, code: 'turn_closed' });
    });

    it('truncating the bounded entry list never promotes a later joiner to the opening message', () => {
        svc.inputLog.append(SID, 'relay', { messageId: 'r1' });
        for (let i = 0; i < 70; i++) svc.inputLog.append(SID, 'human', { messageId: `j${i}`, text: 'apply everything' }); // joins the relay-opened turn, pushes the opener out
        expect(svc.inputLog.entries(SID).some((e) => e.messageId === 'r1')).toBe(false);
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: false, code: 'not_owner_turn' });
        svc.inputLog.closeTurn(SID);
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY });
        for (let i = 0; i < 70; i++) svc.inputLog.append(SID, 'human', { messageId: `k${i}`, text: 'apply everything' });
        expect(ownerTurnAuthority(SID)).toMatchObject({ ok: true, messageId: 'm1', text: SAY });
    });
});

describe('verifyInterpretedFrom — the quote must be the owner\'s', () => {
    const auth = () => ownerTurnAuthority(SID);
    beforeEach(() => { svc.inputLog.append(SID, 'human', { messageId: 'm1', text: `  ${SAY}\n\nthanks  ` }); });

    it('accepts a whitespace-normalised substring of the opening message', () => {
        expect(verifyInterpretedFrom(auth(), 'turn on the fast approval preset')).toEqual({ ok: true, quote: 'turn on the fast approval preset' });
        expect(verifyInterpretedFrom(auth(), 'tired   of the\n prompts thanks')).toMatchObject({ ok: true });
    });

    it('refuses a fabricated quote, an empty one and a non-string', () => {
        expect(verifyInterpretedFrom(auth(), 'turn on the careful approval preset')).toEqual({ ok: false, code: 'interpreted_from_not_in_owner_message' });
        expect(verifyInterpretedFrom(auth(), '')).toEqual({ ok: false, code: 'interpreted_from_required' });
        expect(verifyInterpretedFrom(auth(), undefined)).toEqual({ ok: false, code: 'interpreted_from_required' });
        expect(verifyInterpretedFrom(auth(), 'x'.repeat(1001))).toEqual({ ok: false, code: 'interpreted_from_required' });
    });

    it('a very short quote must be the whole message, so one letter cannot match everything', () => {
        expect(verifyInterpretedFrom(auth(), 'p')).toMatchObject({ ok: false });
        svc.inputLog.closeTurn(SID);
        svc.inputLog.append(SID, 'human', { messageId: 'm2', text: '응' });
        expect(verifyInterpretedFrom(auth(), '응')).toMatchObject({ ok: true });
    });

    it('cannot quote a message whose text is unknown (raw terminal typing) or an unauthorised turn', () => {
        svc.inputLog.closeTurn(SID);
        svc.inputLog.append(SID, 'human', { messageId: 'term:1' }); // no text recorded
        expect(verifyInterpretedFrom(auth(), 'anything at all')).toEqual({ ok: false, code: 'interpreted_from_unverifiable' });
        svc.inputLog.closeTurn(SID);
        svc.inputLog.append(SID, 'relay');
        expect(verifyInterpretedFrom(auth(), SAY)).toEqual({ ok: false, code: 'interpreted_from_not_in_owner_message' });
    });

    it('stores the opening message bounded to 4 KB: a quote beyond the bound is refused', () => {
        svc.inputLog.closeTurn(SID);
        const head = 'a'.repeat(ASSISTANT_INPUT_TEXT_MAX_CHARS - 30);
        svc.inputLog.append(SID, 'human', { messageId: 'big', text: `${head} within-bound ${'z'.repeat(50)} beyond-the-bound-marker` });
        expect(verifyInterpretedFrom(auth(), 'beyond-the-bound-marker')).toMatchObject({ ok: false });
        expect(verifyInterpretedFrom(auth(), 'within-bou')).toMatchObject({ ok: true });
    });
});

describe('turn scope and audit', () => {
    it('several actions in one turn pass; the authority ends at commit and a new owner turn is a new authority', () => {
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY });
        const a = checkOwnerTurnAction(SID, 'fast approval preset', { action: 'approval_policy.widen', targets: ['public_publish'] });
        const b = checkOwnerTurnAction(SID, 'tired of the prompts', { action: 'staged.resolve', targets: ['mem-1', 'mem-2'] });
        expect(a).toMatchObject({ ok: true, messageId: 'm1' });
        expect(b).toMatchObject({ ok: true, messageId: 'm1' });
        svc.inputLog.closeTurn(SID);
        expect(checkOwnerTurnAction(SID, 'fast approval preset', { action: 'approval_policy.widen' })).toMatchObject({ ok: false, code: 'no_owner_utterance' });
        svc.inputLog.append(SID, 'human', { messageId: 'm2', text: 'apply those two memories' });
        expect(checkOwnerTurnAction(SID, 'fast approval preset', { action: 'x' })).toMatchObject({ ok: false, code: 'interpreted_from_not_in_owner_message' });
        expect(checkOwnerTurnAction(SID, 'apply those two memories', { action: 'x' })).toMatchObject({ ok: true, messageId: 'm2' });
    });

    it('audits every use, granted or refused: action, targets, quote, message id, time', () => {
        svc.inputLog.append(SID, 'human', { messageId: 'm1', text: SAY });
        checkOwnerTurnAction(SID, 'fast approval preset', { action: 'approval_policy.widen', targets: ['public_publish', 'private_push'] });
        checkOwnerTurnAction(SID, 'something the owner never said', { action: 'staged.resolve', targets: ['mem-1'] });
        const lines = audit();
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatchObject({ action: 'approval_policy.widen', targets: ['public_publish', 'private_push'], granted: true, messageId: 'm1', interpretedFrom: 'fast approval preset' });
        expect(typeof lines[0]!.t).toBe('string');
        expect(lines[1]).toMatchObject({ action: 'staged.resolve', granted: false, code: 'interpreted_from_not_in_owner_message', interpretedFrom: 'something the owner never said' });
    });
});

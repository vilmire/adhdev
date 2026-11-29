/**
 * project_send composition (design 2026-10-07-assistant-layer.md §4.3 step 3;
 * relay diet 2026-11-30): user text verbatim → short labelled note → skill
 * NAMES only (never a SKILL.md body); max 2 skills; the note is capped and
 * refused over the cap, the user's words never are.
 */
import { describe, expect, it } from 'vitest';
import {
    PROJECT_SEND_SUPPLEMENT_MAX_CHARS,
    SKILL_REFERENCE_LABEL,
    SUPPLEMENT_LABEL,
    composeProjectMessage,
    type AttachSkillSource,
} from '../../src/assistant/project-message.js';

const skills = (bodies: Record<string, string>): AttachSkillSource => ({
    readForAttach: (name) => (name in bodies ? { name, origin: 'owner', body: bodies[name] } as { name: string } : null),
});

describe('composeProjectMessage', () => {
    it('keeps the user text verbatim, then the labelled note, then one line naming the skills (no body)', () => {
        const message = '  blog: fix the RSS link  \n(exact words)';
        const r = composeProjectMessage({ message, supplement: 'Context: feed moved last week.', skills: ['release-steps'] }, skills({ 'release-steps': '1. tag\n2. push' }));
        expect(r).toEqual({
            ok: true,
            attached: ['release-steps'],
            text: `${message}\n\n${SUPPLEMENT_LABEL}\nContext: feed moved last week.\n${SKILL_REFERENCE_LABEL} release-steps`,
        });
        expect((r as { text: string }).text).not.toContain('1. tag');
    });

    it('a skill named without a note still goes under the assistant label', () => {
        expect(composeProjectMessage({ message: 'ship it', skills: ['aa', 'bb'] }, skills({ aa: 'A body', bb: 'B body' }))).toEqual({
            ok: true, attached: ['aa', 'bb'], text: `ship it\n\n${SUPPLEMENT_LABEL}\n${SKILL_REFERENCE_LABEL} aa, bb`,
        });
    });

    it('without supplement or skills the text is exactly the message', () => {
        expect(composeProjectMessage({ message: 'do it' }, skills({}))).toEqual({ ok: true, text: 'do it', attached: [] });
        expect(composeProjectMessage({ message: 'do it', supplement: '   ' }, skills({}))).toEqual({ ok: true, text: 'do it', attached: [] });
    });

    it('refuses an empty message, more than two skills, and unknown or invalid skill names', () => {
        expect(composeProjectMessage({ message: '  ' }, skills({}))).toMatchObject({ ok: false, code: 'invalid_args' });
        expect(composeProjectMessage({ message: 'x', skills: ['aa', 'bb', 'cc'] }, skills({ aa: 'a', bb: 'b', cc: 'c' }))).toMatchObject({ ok: false, code: 'invalid_args' });
        expect(composeProjectMessage({ message: 'x', skills: ['missing'] }, skills({}))).toMatchObject({ ok: false, code: 'skill_not_found', skill: 'missing' });
        expect(composeProjectMessage({ message: 'x', skills: ['../etc'] }, skills({ '../etc': 'x' }))).toMatchObject({ ok: false, code: 'skill_not_found' });
    });

    it('a huge skill body no longer matters: it is never copied', () => {
        const big = 'x'.repeat(50_000);
        const r = composeProjectMessage({ message: 'x', skills: ['aa', 'bb'] }, skills({ aa: big, bb: big }));
        expect(r).toMatchObject({ ok: true, attached: ['aa', 'bb'] });
        expect((r as { text: string }).text.length).toBeLessThan(120);
    });

    it('caps the assistant note in code points (refused, never truncated) and never caps the user text', () => {
        const atCap = '한'.repeat(PROJECT_SEND_SUPPLEMENT_MAX_CHARS);
        expect(composeProjectMessage({ message: 'x', supplement: atCap }, skills({}))).toMatchObject({ ok: true });
        const over = composeProjectMessage({ message: 'x', supplement: `${atCap}!` }, skills({}));
        expect(over).toMatchObject({ ok: false, code: 'supplement_too_long', chars: PROJECT_SEND_SUPPLEMENT_MAX_CHARS + 1, limit: PROJECT_SEND_SUPPLEMENT_MAX_CHARS });
        const longMessage = 'y'.repeat(20_000);
        expect(composeProjectMessage({ message: longMessage }, skills({}))).toEqual({ ok: true, text: longMessage, attached: [] });
    });

    it('dedupes a skill named twice', () => {
        expect(composeProjectMessage({ message: 'x', skills: ['aa', 'aa'] }, skills({ aa: 'a' }))).toMatchObject({ ok: true, attached: ['aa'] });
    });
});

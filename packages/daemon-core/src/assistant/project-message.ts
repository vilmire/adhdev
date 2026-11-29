/**
 * `project_send` message composition (design 2026-10-07-assistant-layer.md
 * §4.3 step 3, §4.10.5; relay diet 2026-11-30).
 *
 * Order: the user's words exactly as written → the assistant's short note
 * (under `SUPPLEMENT_LABEL`), which may end with one line naming skills.
 *
 * The relay carries the owner's words, not a work order: the note is capped
 * at `PROJECT_SEND_SUPPLEMENT_MAX_CHARS` (refused, never truncated) and a named
 * skill travels as its NAME only. SKILL.md bodies are never inlined — the
 * coordinator has its own rules, and pasting two procedures on every message
 * buried a one-line status question under ~2,600 chars of checklists.
 * The user's words are never capped or altered.
 */

import { isValidSkillName } from './skills/skill-format.js';

export const PROJECT_SEND_MAX_SKILLS = 2;
/** Assistant note cap (code points). Guidance asks for ≤ 2 sentences / ~300 chars; this is the hard stop. */
export const PROJECT_SEND_SUPPLEMENT_MAX_CHARS = 400;
/** Heads the supplement so the coordinator never mistakes it for the user's words. */
export const SUPPLEMENT_LABEL = "Added by the user's assistant (not the user's words):";
/** Prefix of the one line that names referenced skills (names only, never their text). */
export const SKILL_REFERENCE_LABEL = 'Assistant skills referenced (names only):';

export interface AttachSkillSource {
    /** Existence check only: the body is never copied into the message. */
    readForAttach(name: string): { name: string } | null;
}

export type ComposeProjectMessageResult =
    | { ok: true; text: string; attached: string[] }
    | { ok: false; code: 'invalid_args'; error: string }
    | { ok: false; code: 'supplement_too_long'; error: string; chars: number; limit: number }
    | { ok: false; code: 'skill_not_found'; error: string; skill: string };

export function composeProjectMessage(
    input: { message: string; supplement?: string; skills?: readonly string[] },
    skills: AttachSkillSource,
): ComposeProjectMessageResult {
    if (!input.message.trim()) return { ok: false, code: 'invalid_args', error: 'message required' };
    const names = [...new Set((input.skills ?? []).map((s) => s.trim()).filter(Boolean))];
    if (names.length > PROJECT_SEND_MAX_SKILLS) {
        return { ok: false, code: 'invalid_args', error: `at most ${PROJECT_SEND_MAX_SKILLS} skills can be named` };
    }
    for (const name of names) {
        if (!isValidSkillName(name) || !skills.readForAttach(name)) {
            return { ok: false, code: 'skill_not_found', error: `skill not found or unreadable: ${name}`, skill: name };
        }
    }
    const supplement = input.supplement?.trim() ?? '';
    const chars = Array.from(supplement).length;
    if (chars > PROJECT_SEND_SUPPLEMENT_MAX_CHARS) {
        return {
            ok: false,
            code: 'supplement_too_long',
            error: `supplement is ${chars} chars (limit ${PROJECT_SEND_SUPPLEMENT_MAX_CHARS}): keep it to what the project cannot see, in at most 2 sentences; never restate the user's words or paste a procedure`,
            chars,
            limit: PROJECT_SEND_SUPPLEMENT_MAX_CHARS,
        };
    }
    const note = [supplement, ...(names.length ? [`${SKILL_REFERENCE_LABEL} ${names.join(', ')}`] : [])].filter(Boolean).join('\n');
    const text = note ? `${input.message}\n\n${SUPPLEMENT_LABEL}\n${note}` : input.message;
    return { ok: true, text, attached: names };
}

import { describe, expect, it } from 'vitest';
import { branchTipCoveredForDelete } from '../../src/mesh/worktree-discard-archive.js';

function git(tip: string | null, ancestorOfDefault: boolean) {
    return async (args: string[]) => {
        if (args[0] === 'rev-parse') { if (tip === null) throw new Error('missing'); return `${tip}\n`; }
        if (args[0] === 'merge-base') { if (!ancestorOfDefault) throw new Error('not ancestor'); return ''; }
        throw new Error(`unexpected ${args.join(' ')}`);
    };
}

describe('branchTipCoveredForDelete', () => {
    it('allows delete when the branch tip is the archived/proven commit', async () => {
        expect(await branchTipCoveredForDelete(git('abc', false), '/r', 'b', 'abc', 'origin/main')).toEqual({ ok: true });
    });
    it('preserves a branch that moved past the archived commit', async () => {
        expect(await branchTipCoveredForDelete(git('def', false), '/r', 'b', 'abc', 'origin/main'))
            .toEqual({ ok: false, reason: 'branch_tip_not_archived_preserved' });
    });
    it('allows delete when the moved tip is already in the default ref', async () => {
        expect(await branchTipCoveredForDelete(git('def', true), '/r', 'b', 'abc', 'origin/main')).toEqual({ ok: true });
    });
    it('an absent ref has nothing to lose', async () => {
        expect(await branchTipCoveredForDelete(git(null, false), '/r', 'b', 'abc', 'origin/main')).toEqual({ ok: true });
    });
});

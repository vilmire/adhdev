import { describe, expect, it } from 'vitest';
import { resolveSourceRepoRoot } from '../../src/mesh/mesh-worktree-retention.js';

const D = 'daemon_mach_aaaa';
const base = { id: 'node_base', daemonId: D, isLocalWorktree: false, repoRoot: '/repo/main', workspace: '/repo/main' };
const remoteBase = { id: 'node_remote', daemonId: 'daemon_mach_bbbb', isLocalWorktree: false, repoRoot: '/other/main' };

describe('resolveSourceRepoRoot', () => {
    it('uses the direct source when its path exists', () => {
        const wt = { id: 'w1', daemonId: D, isLocalWorktree: true, clonedFromNodeId: 'node_base', workspace: '/wt/w1' };
        expect(resolveSourceRepoRoot({ nodes: [base, wt] }, wt, p => p === '/repo/main')).toBe('/repo/main');
    });
    it('walks a clone chain past removed worktree sources to the first existing one', () => {
        const mid = { id: 'w_mid', daemonId: D, isLocalWorktree: true, clonedFromNodeId: 'node_base', workspace: '/wt/mid' };
        const wt = { id: 'w2', daemonId: D, isLocalWorktree: true, clonedFromNodeId: 'w_mid', workspace: '/wt/w2' };
        expect(resolveSourceRepoRoot({ nodes: [base, mid, wt] }, wt, p => p === '/repo/main')).toBe('/repo/main');
    });
    it('falls back to this daemon\'s base when the source node record is gone (never another daemon\'s base)', () => {
        const wt = { id: 'w3', daemonId: D, isLocalWorktree: true, clonedFromNodeId: 'node_deleted', workspace: '/wt/w3' };
        expect(resolveSourceRepoRoot({ nodes: [remoteBase, base, wt] }, wt, p => p === '/repo/main' || p === '/other/main')).toBe('/repo/main');
        expect(resolveSourceRepoRoot({ nodes: [remoteBase, wt] }, wt, () => true)).toBe('');
    });
    it('survives a clone cycle and keeps the first recorded path when nothing exists', () => {
        const a = { id: 'a', daemonId: D, isLocalWorktree: true, clonedFromNodeId: 'b', workspace: '/wt/a' };
        const b = { id: 'b', daemonId: D, isLocalWorktree: true, clonedFromNodeId: 'a', workspace: '/wt/b' };
        expect(resolveSourceRepoRoot({ nodes: [a, b] }, a, () => false)).toBe('/wt/b');
    });
});

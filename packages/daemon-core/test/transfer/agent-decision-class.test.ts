/**
 * W6 (owner-words design 2026-11-30): an agent file-transfer decision is tagged `file_transfer_routine` ONLY when
 * the record positively shows nothing is replaced, no secret-flagged path, and a request made on this machine;
 * anything undetermined stays `other`.
 */
import { describe, expect, it } from 'vitest';
import { transferDecisionApprovalClass } from '../../src/transfer/agent-decision.js';
import type { TransferRecord } from '../../src/transfer/store.js';

function rec(over: Record<string, unknown> = {}, selection: Record<string, unknown> = {}): TransferRecord {
  return {
    v: 1, id: 't1', role: 'source', peerDaemonId: 'daemon_mach_b',
    selection: { entries: [{ kind: 'file', path: 'a.txt', size: 1 }], excluded: [], ...selection },
    requestedBy: { role: 'coordinator', sessionId: 'c1' },
    ...over,
  } as unknown as TransferRecord;
}

describe('transferDecisionApprovalClass', () => {
  it('a new-folder transfer between the user\'s machines, nothing excluded for secrets, is routine', () => {
    expect(transferDecisionApprovalClass(rec())).toBe('file_transfer_routine');
    expect(transferDecisionApprovalClass(rec({}, { targetMode: 'new_folder' }))).toBe('file_transfer_routine');
  });

  it('an existing_path transfer that replaces nothing is routine; one that replaces files is other', () => {
    expect(transferDecisionApprovalClass(rec({ overwrite: { newFiles: ['a.txt'], replaced: [] } }, { targetMode: 'existing_path' }))).toBe('file_transfer_routine');
    expect(transferDecisionApprovalClass(rec({ overwrite: { newFiles: [], replaced: [{ path: 'a.txt' }] } }, { targetMode: 'existing_path' }))).toBe('other');
    expect(transferDecisionApprovalClass(rec({ overwrite: { newFiles: [], replaced: [{ path: 'a.txt' }] } }))).toBe('other');
  });

  it('an existing_path transfer whose overwrite preview is unknown cannot be shown to replace nothing: other', () => {
    expect(transferDecisionApprovalClass(rec({}, { targetMode: 'existing_path' }))).toBe('other');
  });

  it('a secret-flagged path in the selection makes it other (other exclusions do not)', () => {
    expect(transferDecisionApprovalClass(rec({}, { excluded: [{ path: '.env', reason: 'secret:env-file' }] }))).toBe('other');
    expect(transferDecisionApprovalClass(rec({}, { excluded: [{ path: 'big.bin', reason: 'too-deep' }] }))).toBe('file_transfer_routine');
  });

  it('a request relayed through another daemon, or with no requester / no peer, is not known to be the same user: other', () => {
    expect(transferDecisionApprovalClass(rec({ requestedBy: { role: 'assistant', sessionId: 'a1', viaDaemonId: 'daemon_mach_c' } }))).toBe('other');
    expect(transferDecisionApprovalClass(rec({ requestedBy: undefined }))).toBe('other');
    expect(transferDecisionApprovalClass(rec({ peerDaemonId: '' }))).toBe('other');
  });
});

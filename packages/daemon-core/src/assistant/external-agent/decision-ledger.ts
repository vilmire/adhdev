/**
 * Creator-source ledger for owner decisions registered by a remote assistant.
 *
 * Design §6: a decision created by an `external_agent` call cannot be answered by an
 * `external_agent` call — otherwise a prompt-injected remote agent could ask itself a
 * question and answer it. The mission item schema carries no creator field, so the
 * creator source is kept here: `<meshId>::<itemId>` → `external_agent`, persisted at
 * 0600 next to the other daemon config (atomic write), capped at 500 entries (oldest
 * evicted). Ids only — never the question text.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getConfigDir } from '../../config/config.js';
import { writeFileAtomic600 } from '../store-guards.js';

export const REMOTE_DECISION_LEDGER_FILE = 'assistant-remote-decisions.json';
const MAX_ENTRIES = 500;

interface LedgerShape { entries: Array<{ key: string; source: 'external_agent'; at: number }> }

const keyOf = (meshId: string, itemId: string) => `${meshId}::${itemId}`;

function pathOf(configDir?: string): string {
    return join(configDir ?? getConfigDir(), REMOTE_DECISION_LEDGER_FILE);
}

function read(path: string): LedgerShape {
    if (!existsSync(path)) return { entries: [] };
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<LedgerShape> | null;
        const entries = Array.isArray(parsed?.entries)
            ? parsed!.entries!.filter((e): e is LedgerShape['entries'][number] => !!e && typeof e.key === 'string' && e.source === 'external_agent')
            : [];
        return { entries };
    } catch {
        return { entries: [] };
    }
}

/** Remember that a remote assistant created this decision. */
export function recordRemoteCreatedDecision(meshId: string, itemId: string, opts: { configDir?: string; now?: number } = {}): void {
    if (!meshId || !itemId) return;
    const path = pathOf(opts.configDir);
    const ledger = read(path);
    const key = keyOf(meshId, itemId);
    if (ledger.entries.some((e) => e.key === key)) return;
    ledger.entries.push({ key, source: 'external_agent', at: opts.now ?? Date.now() });
    writeFileAtomic600(path, JSON.stringify({ entries: ledger.entries.slice(-MAX_ENTRIES) }));
}

/** True when a remote assistant created the decision (so a remote assistant may not answer it). */
export function wasDecisionCreatedByRemote(meshId: string, itemId: string, opts: { configDir?: string } = {}): boolean {
    const key = keyOf(meshId, itemId);
    return read(pathOf(opts.configDir)).entries.some((e) => e.key === key);
}

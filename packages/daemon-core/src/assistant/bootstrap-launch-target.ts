import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { daemonIdsEquivalent, meshNodeIdMatches } from '@adhdev/mesh-shared';
import { getMesh } from '../config/mesh-config.js';
import { getMachineId } from '../config/config.js';
import { resolveConfigDir } from '../config/config-dir.js';
import { resolveMeshHostStatus } from '../mesh/mesh-host-ownership.js';
import { normalizeInputEnvelope } from '../providers/contracts.js';
import { outgoingInputDigest, readOutgoingReceipt } from '../seqscribe/outgoing-receipt.js';
import { persistedBindingEvidence } from '../session-host/binding-owner.js';
import { OutgoingReceiptStore } from '../sessions/outgoing-receipt-store.js';

const BOOTSTRAP_REQUEST_ID_RE = /^new-[a-f0-9]{64}$/;

export function bootstrapFirstTaskPrompt(goal: string): string {
    return `Work only in this new project folder on the approved first task. Keep publishing, paid resources, account changes, and any Git operations outside the approved setup for separate owner decisions.\n\n${goal}`;
}

export function bootstrapFirstTaskMessageId(meshId: string, requestId: string, taskAttempt: number): string {
    return taskAttempt > 0 ? `assistant:${meshId}:${requestId}:${taskAttempt}` : `assistant:${meshId}:${requestId}`;
}

export function hasDurableBootstrapSubmittedReceipt(
    configDir: string,
    params: { meshId: string; requestId: string; sessionId: string; taskAttempt: number; goal: string },
): boolean {
    try {
        const messageId = bootstrapFirstTaskMessageId(params.meshId, params.requestId, params.taskAttempt);
        const expectedInputDigest = outgoingInputDigest(normalizeInputEnvelope({ text: bootstrapFirstTaskPrompt(params.goal) }));
        const receiptStore = new OutgoingReceiptStore(join(configDir, 'outgoing-receipts'));
        if (receiptStore.isUnverified(messageId)) return false;
        const receipt = readOutgoingReceipt(receiptStore.get(messageId));
        return Boolean(
            receipt
            && receipt.messageId === messageId
            && receipt.sessionId === params.sessionId
            && receipt.inputDigest === expectedInputDigest
            && receipt.state === 'submitted'
            && receipt.proof === 'native_write_ack',
        );
    } catch {
        return false;
    }
}

export interface TrustedBootstrapLaunchTarget {
    meshId: string;
    nodeId: string;
    expectedDaemonId?: string;
    localDaemonId?: string;
    workspace: string;
    directoryKey: string;
    requestId?: string;
}

export interface BootstrapLaunchTargetFailure {
    code: 'project_coordinator_changed' | 'project_path_exists';
    error: string;
}

export class BootstrapLaunchTargetError extends Error {
    constructor(readonly code: BootstrapLaunchTargetFailure['code'], message: string) {
        super(message);
        this.name = 'BootstrapLaunchTargetError';
    }
}

export function isTrustedBootstrapLaunchTarget(value: unknown): value is TrustedBootstrapLaunchTarget {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const raw = value as Record<string, unknown>;
    return typeof raw.meshId === 'string' && raw.meshId.trim().length > 0
        && typeof raw.nodeId === 'string' && raw.nodeId.trim().length > 0
        && typeof raw.workspace === 'string' && raw.workspace.trim().length > 0
        && typeof raw.directoryKey === 'string'
        && (raw.expectedDaemonId === undefined || typeof raw.expectedDaemonId === 'string')
        && (raw.localDaemonId === undefined || typeof raw.localDaemonId === 'string')
        && (raw.requestId === undefined || typeof raw.requestId === 'string');
}

export function verifyBootstrapWorkspaceIdentity(workspace: string, expectedDirectoryKey: string): boolean {
    if (!expectedDirectoryKey) return true;
    const entry = lstatSync(workspace, { throwIfNoEntry: false });
    if (!entry?.isDirectory()) return false;
    try {
        if (realpathSync(workspace) !== workspace) return false;
    } catch {
        return false;
    }
    return `${entry.dev}:${entry.ino}` === expectedDirectoryKey;
}

/**
 * Synchronously revalidate live mesh ownership, approved node binding, and
 * physical directory identity against the immutable bootstrap target.
 */
export function verifyTrustedBootstrapLaunchTarget(
    target: TrustedBootstrapLaunchTarget | undefined,
    resolvedWorkspace: string,
): BootstrapLaunchTargetFailure | null {
    if (!target) return null;
    const liveMesh = getMesh(target.meshId);
    const liveNodes = Array.isArray(liveMesh?.nodes) ? liveMesh.nodes : [];
    const liveNode = liveNodes.find(n => meshNodeIdMatches({ id: n.id }, target.nodeId));
    const hostStatus = liveMesh
        ? resolveMeshHostStatus(liveMesh, target.localDaemonId ? { localDaemonId: target.localDaemonId } : undefined)
        : null;
    if (!liveMesh
        || !hostStatus?.canOwnCoordinator
        || !liveNode
        || resolvedWorkspace !== target.workspace
        || liveNode.workspace !== target.workspace
        || liveNodes.some((n: any) => n?.workspace !== target.workspace)
        || (target.expectedDaemonId && (!daemonIdsEquivalent(target.localDaemonId, target.expectedDaemonId)
            || (liveNode.daemonId && !daemonIdsEquivalent(liveNode.daemonId, target.expectedDaemonId))
            || liveNodes.some((n: any) => n?.daemonId && !daemonIdsEquivalent(n.daemonId, target.expectedDaemonId))))) {
        return {
            code: 'project_coordinator_changed',
            error: 'The coordinator node does not match the approved project folder.',
        };
    }
    if (!verifyBootstrapWorkspaceIdentity(resolvedWorkspace, target.directoryKey)) {
        return {
            code: 'project_path_exists',
            error: 'The original project folder was replaced.',
        };
    }
    return null;
}

export function assertTrustedBootstrapLaunchTarget(
    target: TrustedBootstrapLaunchTarget | undefined,
    resolvedWorkspace: string,
): void {
    const failure = verifyTrustedBootstrapLaunchTarget(target, resolvedWorkspace);
    if (failure) throw new BootstrapLaunchTargetError(failure.code, failure.error);
}

export interface BootstrapReplayEvidence {
    sessionId: string;
    workspace?: string;
    expectedWorkspaceIdentity?: string;
    meta?: Record<string, unknown>;
    settings?: Record<string, unknown>;
    coordinatorEntry?: { meshId?: string; bootstrapRequestId?: string } | null;
    namespace?: string;
    localDaemonId?: string;
    configDir?: string;
}

function readTrimmed(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function readBootstrapApprovalJournal(configDir: string, requestId: string): {
    meshId?: string;
    coordinatorNodeId?: string;
    directory?: string;
    workspace?: string;
    daemonId?: string;
} | null {
    if (!BOOTSTRAP_REQUEST_ID_RE.test(requestId)) return null;
    const file = join(configDir, 'assistant', 'project-bootstrap', `${requestId}.json`);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
            id?: unknown;
            meshId?: unknown;
            coordinatorNodeId?: unknown;
            directory?: unknown;
            plan?: { path?: unknown; daemonId?: unknown };
        };
        if (parsed.id !== requestId) return null;
        return {
            meshId: readTrimmed(parsed.meshId) || undefined,
            coordinatorNodeId: readTrimmed(parsed.coordinatorNodeId) || undefined,
            directory: readTrimmed(parsed.directory) || undefined,
            workspace: readTrimmed(parsed.plan?.path) || undefined,
            daemonId: readTrimmed(parsed.plan?.daemonId) || undefined,
        };
    } catch {
        throw new BootstrapLaunchTargetError('project_coordinator_changed', 'The approved project bootstrap record could not be verified.');
    }
}

function hasBootstrapMarkers(record: { expectedWorkspaceIdentity?: unknown; meta?: Record<string, unknown> } | undefined): boolean {
    if (!record) return false;
    return Boolean(
        readTrimmed(record.expectedWorkspaceIdentity)
        || readTrimmed(record.meta?.bootstrapRequestId)
        || readTrimmed(record.meta?.bootstrapDirectoryKey)
        || readTrimmed(record.meta?.bootstrapNodeId),
    );
}

function isCompactExitTombstone(entry: { kind?: 'runtime' | 'tombstone'; record: Record<string, unknown> }): boolean {
    if (entry.kind === 'tombstone') return true;
    const keys = Object.keys(entry.record);
    return keys.length > 0
        && keys.every(k => k === 'sessionId' || k === 'termination' || k === 'updatedAt')
        && Boolean(entry.record.termination);
}

/**
 * Recover the approved bootstrap mesh/node/daemon/directory binding from trusted
 * persisted runtime and approval-journal evidence for hosted restart/resume.
 * Returns null for ordinary non-bootstrap sessions.
 */
export function resolveTrustedBootstrapReplayTarget(evidence: BootstrapReplayEvidence): TrustedBootstrapLaunchTarget | null {
    const configDir = evidence.configDir || resolveConfigDir();
    let persistedRecord: { workspace?: string; expectedWorkspaceIdentity?: string; meta?: Record<string, unknown> } | undefined;
    try {
        const entries = persistedBindingEvidence(evidence.sessionId, configDir);
        const scoped = evidence.namespace
            ? entries.filter(e => e.namespace === evidence.namespace)
            : entries;
        // Ignore compact termination tombstones written alongside a stopped or
        // restarted runtime record; only genuinely competing runtime records are ambiguous.
        const runtimeEntries = scoped.filter(e => !isCompactExitTombstone(e));
        if (runtimeEntries.length === 1) {
            persistedRecord = runtimeEntries[0].record as { workspace?: string; expectedWorkspaceIdentity?: string; meta?: Record<string, unknown> };
        } else if (runtimeEntries.length > 1) {
            const matching = runtimeEntries.find(e => hasBootstrapMarkers(e.record as { expectedWorkspaceIdentity?: unknown; meta?: Record<string, unknown> }));
            if (matching) {
                throw new BootstrapLaunchTargetError('project_coordinator_changed', 'Ambiguous persisted bootstrap runtime evidence; respawn refused.');
            }
        }
    } catch (error) {
        if (error instanceof BootstrapLaunchTargetError) throw error;
    }

    const isBootstrap = hasBootstrapMarkers(persistedRecord)
        || hasBootstrapMarkers({ expectedWorkspaceIdentity: evidence.expectedWorkspaceIdentity, meta: evidence.meta })
        || Boolean(
            readTrimmed(evidence.settings?.bootstrapRequestId)
            || readTrimmed(evidence.settings?.bootstrapDirectoryKey)
            || readTrimmed(evidence.settings?.bootstrapNodeId)
            || readTrimmed(evidence.coordinatorEntry?.bootstrapRequestId),
        );
    if (!isBootstrap) return null;

    if (persistedRecord && evidence.meta) {
        const persistedReq = readTrimmed(persistedRecord.meta?.bootstrapRequestId);
        const liveReq = readTrimmed(evidence.meta.bootstrapRequestId);
        const persistedMesh = readTrimmed(persistedRecord.meta?.meshCoordinatorFor);
        const liveMesh = readTrimmed(evidence.meta.meshCoordinatorFor);
        const persistedNode = readTrimmed(persistedRecord.meta?.bootstrapNodeId);
        const liveNode = readTrimmed(evidence.meta.bootstrapNodeId);
        if ((persistedReq && liveReq && persistedReq !== liveReq)
            || (persistedMesh && liveMesh && persistedMesh !== liveMesh)
            || (persistedNode && liveNode && !meshNodeIdMatches({ id: liveNode }, persistedNode))) {
            throw new BootstrapLaunchTargetError('project_coordinator_changed', 'The hosted runtime record does not match persisted bootstrap evidence.');
        }
        const persistedDirKey = readTrimmed(persistedRecord.expectedWorkspaceIdentity) || readTrimmed(persistedRecord.meta?.bootstrapDirectoryKey);
        const liveDirKey = readTrimmed(evidence.expectedWorkspaceIdentity) || readTrimmed(evidence.meta.bootstrapDirectoryKey);
        if (persistedDirKey && liveDirKey && persistedDirKey !== liveDirKey) {
            throw new BootstrapLaunchTargetError('project_path_exists', 'The original project folder was replaced.');
        }
    }

    const requestId = readTrimmed(persistedRecord?.meta?.bootstrapRequestId)
        || readTrimmed(evidence.meta?.bootstrapRequestId)
        || readTrimmed(evidence.coordinatorEntry?.bootstrapRequestId)
        || readTrimmed(evidence.settings?.bootstrapRequestId)
        || undefined;
    const journal = requestId ? readBootstrapApprovalJournal(configDir, requestId) : null;

    const recordMeshId = readTrimmed(persistedRecord?.meta?.meshCoordinatorFor)
        || readTrimmed(evidence.meta?.meshCoordinatorFor)
        || readTrimmed(evidence.coordinatorEntry?.meshId)
        || readTrimmed(evidence.settings?.meshCoordinatorFor);
    const recordNodeId = readTrimmed(persistedRecord?.meta?.bootstrapNodeId)
        || readTrimmed(evidence.meta?.bootstrapNodeId)
        || readTrimmed(evidence.settings?.bootstrapNodeId);
    const recordWorkspace = readTrimmed(persistedRecord?.workspace) || readTrimmed(evidence.workspace);
    const recordDirKey = readTrimmed(persistedRecord?.expectedWorkspaceIdentity)
        || readTrimmed(evidence.expectedWorkspaceIdentity)
        || readTrimmed(persistedRecord?.meta?.bootstrapDirectoryKey)
        || readTrimmed(evidence.meta?.bootstrapDirectoryKey)
        || readTrimmed(evidence.settings?.bootstrapDirectoryKey);

    if (journal) {
        if ((journal.meshId && recordMeshId && journal.meshId !== recordMeshId)
            || (journal.coordinatorNodeId && recordNodeId && !meshNodeIdMatches({ id: recordNodeId }, journal.coordinatorNodeId))
            || (journal.workspace && recordWorkspace && journal.workspace !== recordWorkspace)) {
            throw new BootstrapLaunchTargetError('project_coordinator_changed', 'The bootstrap coordinator binding does not match the approved project.');
        }
        if (journal.directory && recordDirKey && journal.directory !== recordDirKey) {
            throw new BootstrapLaunchTargetError('project_path_exists', 'The original project folder was replaced.');
        }
    }

    const meshId = journal?.meshId || recordMeshId;
    const nodeId = journal?.coordinatorNodeId || recordNodeId;
    const workspace = journal?.workspace || recordWorkspace;
    const directoryKey = journal?.directory || recordDirKey;
    if (!meshId || !nodeId || !workspace || !directoryKey) {
        throw new BootstrapLaunchTargetError('project_coordinator_changed', 'The approved bootstrap coordinator binding is incomplete; respawn refused.');
    }
    if (evidence.workspace && evidence.workspace !== workspace) {
        throw new BootstrapLaunchTargetError('project_coordinator_changed', 'The coordinator workspace does not match the approved project folder.');
    }
    if (evidence.expectedWorkspaceIdentity && evidence.expectedWorkspaceIdentity !== directoryKey) {
        throw new BootstrapLaunchTargetError('project_path_exists', 'The original project folder was replaced.');
    }

    const localDaemonId = readTrimmed(evidence.localDaemonId) || getMachineId() || undefined;
    return {
        meshId,
        nodeId,
        workspace,
        directoryKey,
        ...(journal?.daemonId ? { expectedDaemonId: journal.daemonId } : {}),
        ...(localDaemonId ? { localDaemonId } : {}),
        ...(requestId ? { requestId } : {}),
    };
}

export function hasPersistedBootstrapMarkers(sessionId: string, namespace?: string, configDir?: string): boolean {
    try {
        const entries = persistedBindingEvidence(sessionId, configDir || resolveConfigDir());
        const scoped = namespace ? entries.filter(e => e.namespace === namespace) : entries;
        return scoped.some(e => !isCompactExitTombstone(e)
            && hasBootstrapMarkers(e.record as { expectedWorkspaceIdentity?: unknown; meta?: Record<string, unknown> }));
    } catch {
        return false;
    }
}

export function assertTrustedBootstrapReplayTarget(evidence: BootstrapReplayEvidence): void {
    const target = resolveTrustedBootstrapReplayTarget(evidence);
    if (!target) return;
    assertTrustedBootstrapLaunchTarget(target, target.workspace);
}

import { parseSessionLaunchRecord } from '@adhdev/mesh-shared';
import type { HostedCliRuntimeDescriptor } from './cli-manager.js';
import { persistedBindingEvidence, readHostedBindingOwner, resolveHostedBindingOwner, sameHostedBindingOwner,
    type HostedBindingOwner } from '../session-host/binding-owner.js';
import { getCoordinatorForSession, listCoordinatorsForMesh, loadMeshCoordinatorRegistry, registerMeshCoordinator,
    type CoordinatorRegistryEntry } from '../mesh/coordinator-registry.js';
import { readCoordinatorMeshAssociation } from '../session-host/coordinator-association.js';
import { LOG } from '../logging/logger.js';
import { shouldRestoreHostedRuntime } from './hosted-runtime-restore.js';
import { readMeshConfigFromDisk } from '../config/mesh-config-store.js';
import { resolveMeshHostStatus } from '../mesh/mesh-host-ownership.js';

function refuseCoordinatorRestore(reason: string): never {
    throw Object.assign(new Error('coordinator_identity_conflict: ' + reason), { code: 'coordinator_identity_conflict' });
}

export function isCoordinatorRestoreConflict(error: unknown): boolean {
    return !!error && typeof error === 'object' && ('code' in error && error.code === 'coordinator_identity_conflict'
        || 'message' in error && typeof error.message === 'string' && error.message.startsWith('coordinator_identity_'));
}

/** A refused role is a per-runtime diagnostic, never authority to block its peers. */
export function diagnoseCoordinatorRestoreConflict(runtimeId: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : 'coordinator evidence unverifiable';
    LOG.warn('CLI', `coordinator_identity_conflict: runtime ${runtimeId} coordinator role refused: ${detail}`);
}

export interface CoordinatorRestorePlanning {
    plans: Map<string, CoordinatorRestorePlan>;
    registryAvailable: boolean;
}

function readCoordinatorEvidence(sessionId: string) {
    try { return persistedBindingEvidence(sessionId); }
    catch { refuseCoordinatorRestore('persisted coordinator evidence unavailable or invalid'); }
}

function isCompactExitTombstone(entry: { kind?: 'runtime' | 'tombstone'; record: Record<string, any> }): boolean {
    if (entry.kind === 'tombstone') return true;
    const keys = Object.keys(entry.record);
    return keys.length > 0
        && keys.every(k => k === 'sessionId' || k === 'termination' || k === 'updatedAt')
        && Boolean(entry.record.termination);
}

/**
 * Select the single live runtime record for `owner.namespace`, ignoring any
 * compact exit tombstone left behind by a predecessor incarnation of the same
 * session ID in the same namespace. Foreign namespaces, competing runtime
 * records, tombstone-only evidence, and terminal runtime records all return null.
 */
function selectExactLiveRuntimeEvidence(
    evidence: ReturnType<typeof readCoordinatorEvidence>,
    owner: HostedBindingOwner | undefined,
): ReturnType<typeof readCoordinatorEvidence>[number] | null {
    if (!owner?.namespace) return null;
    if (evidence.some(e => e.namespace !== owner.namespace)) return null;
    const runtimeEntries = evidence.filter(e => !isCompactExitTombstone(e));
    if (runtimeEntries.length !== 1 || runtimeEntries[0].terminal) return null;
    return runtimeEntries[0];
}

function hasCoordinatorLaunch(record: HostedCliRuntimeDescriptor): boolean {
    const launch = parseSessionLaunchRecord(record.launchRecord);
    return !!launch && launch.sessionId === record.runtimeId && launch.providerType === record.cliType
        && (!launch.workspace || launch.workspace === record.workspace)
        && launch.roleLaunch?.role === 'coordinator' && launch.roleLaunch.selection.provider === record.cliType
        && (launch.launchedBy === 'mesh' || launch.launchedBy === 'restore');
}

/** Missing registry recovery requires independent exact persisted evidence in this
 * host's namespace. Neither a caller-supplied descriptor nor workspace/title can
 * confer a role. A legacy mark without launch provenance needs an exact registry row. */
function verifyPersistedCoordinator(record: HostedCliRuntimeDescriptor, owner?: HostedBindingOwner): void {
    if (!readHostedBindingOwner(owner) || !owner?.namespace || record.managedBy !== owner.managedBy
        || !Number.isFinite(record.startedAtMs) || !(record.startedAtMs! > 0)
        || !hasCoordinatorLaunch(record)) refuseCoordinatorRestore('unverified coordinator launch or host owner');
    if (record.assistant === true) refuseCoordinatorRestore('conflicting assistant and coordinator roles');
    const evidence = readCoordinatorEvidence(record.runtimeId);
    const liveEvidence = selectExactLiveRuntimeEvidence(evidence, owner);
    if (!liveEvidence) {
        refuseCoordinatorRestore('missing, foreign, ambiguous or terminated runtime evidence');
    }
    const persisted = liveEvidence.record;
    if (persisted.category !== 'cli' || !['running', 'interrupted'].includes(persisted.lifecycle)
        || persisted.providerType !== record.cliType || persisted.workspace !== record.workspace
        || persisted.meta?.managedBy !== owner.managedBy || persisted.meta?.assistant === true
        || persisted.meta?.providerSessionId !== record.providerSessionId
        || persisted.startedAt !== record.startedAtMs
        || readCoordinatorMeshAssociation(persisted.meta?.meshCoordinatorFor) !== record.meshCoordinatorFor
        || !hasCoordinatorLaunch({ ...record, launchRecord: persisted.meta?.launchRecord })) {
        refuseCoordinatorRestore('persisted runtime identity or coordinator provenance does not match');
    }
}

export interface RestoredBootstrapBinding {
    bootstrapRequestId: string;
    bootstrapDirectoryKey: string;
    bootstrapNodeId: string;
}

export interface CoordinatorRestorePlan {
    entry: CoordinatorRegistryEntry;
    /** Compare again after attach so another binding generation cannot be overwritten. */
    registrySnapshot: string;
    recovered: boolean;
    /** Verified from persisted session-host runtime metadata in this host's namespace. */
    managedByAssistant?: true;
    /** Verified from persisted session-host runtime metadata in this host's namespace. */
    bootstrapBinding?: RestoredBootstrapBinding;
}

function readTrimmedMeta(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function verifyPersistedAssistantCoordinatorMeta(
    record: HostedCliRuntimeDescriptor,
    owner: HostedBindingOwner | undefined,
    meshId: string,
    evidence: ReturnType<typeof readCoordinatorEvidence>,
    exactBootstrapRequestId?: string,
): { managedByAssistant?: true; bootstrapBinding?: RestoredBootstrapBinding } {
    if (!readHostedBindingOwner(owner) || !owner?.namespace) return {};
    const liveEvidence = selectExactLiveRuntimeEvidence(evidence, owner);
    if (!liveEvidence) return {};
    const persisted = liveEvidence.record;
    if (persisted.category !== 'cli' || !['running', 'interrupted'].includes(persisted.lifecycle)
        || persisted.providerType !== record.cliType || persisted.workspace !== record.workspace
        || persisted.meta?.managedBy !== owner.managedBy || persisted.meta?.assistant === true
        || persisted.meta?.providerSessionId !== record.providerSessionId
        || (Number.isFinite(record.startedAtMs) && record.startedAtMs! > 0 && persisted.startedAt !== record.startedAtMs)
        || readCoordinatorMeshAssociation(persisted.meta?.meshCoordinatorFor) !== meshId) {
        return {};
    }
    if (record.managedByAssistant !== true || persisted.meta?.managedByAssistant !== true) return {};
    const bootstrapRequestId = readTrimmedMeta(persisted.meta?.bootstrapRequestId);
    const bootstrapDirectoryKey = readTrimmedMeta(persisted.meta?.bootstrapDirectoryKey);
    const bootstrapNodeId = readTrimmedMeta(persisted.meta?.bootstrapNodeId);
    if (!bootstrapRequestId || !bootstrapDirectoryKey || !bootstrapNodeId
        || readTrimmedMeta(record.bootstrapRequestId) !== bootstrapRequestId
        || readTrimmedMeta(record.bootstrapDirectoryKey) !== bootstrapDirectoryKey
        || readTrimmedMeta(record.bootstrapNodeId) !== bootstrapNodeId
        || (exactBootstrapRequestId && exactBootstrapRequestId !== bootstrapRequestId)) {
        return { managedByAssistant: true };
    }
    return {
        managedByAssistant: true,
        bootstrapBinding: { bootstrapRequestId, bootstrapDirectoryKey, bootstrapNodeId },
    };
}

function meshSnapshot(meshId: string): string {
    return JSON.stringify(listCoordinatorsForMesh(meshId));
}

function planCoordinatorRestore(record: HostedCliRuntimeDescriptor, owner: HostedBindingOwner | undefined,
    liveIds: ReadonlySet<string>): CoordinatorRestorePlan | undefined {
    const exact = getCoordinatorForSession(record.runtimeId);
    const meshId = readCoordinatorMeshAssociation(record.meshCoordinatorFor);
    let owned = false;
    try {
        owned = !!exact && sameHostedBindingOwner(
            resolveHostedBindingOwner(exact.sessionId, exact.hostOwner, owner, liveIds), owner);
    } catch { refuseCoordinatorRestore('coordinator binding owner unverifiable'); }
    if (exact && !owned) {
        if (meshId) refuseCoordinatorRestore('exact binding belongs to a foreign or unknown host');
        return undefined;
    }
    if (!exact && !meshId) return undefined;
    const projectConfig = readMeshConfigFromDisk();
    if (!projectConfig) refuseCoordinatorRestore('project host authority unavailable');
    const project = projectConfig?.meshes.find(m => m.id === (meshId || exact!.meshId));
    if (!project || !resolveMeshHostStatus(project).canOwnCoordinator) {
        refuseCoordinatorRestore('project host authority was fenced or transferred');
    }
    const evidence = readCoordinatorEvidence(record.runtimeId);
    const ownedRuntimeEvidence = evidence.filter(e => e.namespace === owner?.namespace && !isCompactExitTombstone(e));
    if (ownedRuntimeEvidence.some(e => e.terminal)
        || (ownedRuntimeEvidence.length === 0 && evidence.some(e => e.namespace === owner?.namespace && e.terminal))) {
        refuseCoordinatorRestore('terminated coordinator runtime');
    }
    if (exact && ((meshId && meshId !== exact.meshId) || (exact.cliType && exact.cliType !== record.cliType)
        || (exact.workspace && exact.workspace !== record.workspace))) refuseCoordinatorRestore('registry and runtime identity disagree');
    // Existing exact bindings remain the authority for legacy records. New
    // recovery requires the mark AND validated persisted launch provenance.
    const recovered = !exact;
    if (recovered || (meshId && record.launchRecord !== undefined)) verifyPersistedCoordinator(record, owner);
    const targetMeshId = exact ? exact.meshId : meshId!;
    const verifiedAssistantMeta = verifyPersistedAssistantCoordinatorMeta(
        record, owner, targetMeshId, evidence, exact?.bootstrapRequestId,
    );
    const entry: CoordinatorRegistryEntry = exact ? { ...exact, hostOwner: owner } : {
        sessionId: record.runtimeId, meshId: targetMeshId, cliType: record.cliType, workspace: record.workspace,
        ...(verifiedAssistantMeta.bootstrapBinding ? { bootstrapRequestId: verifiedAssistantMeta.bootstrapBinding.bootstrapRequestId } : {}),
        startedAt: record.startedAtMs ?? 0, hostOwner: owner,
    };
    if (listCoordinatorsForMesh(entry.meshId).some(e => e.sessionId !== record.runtimeId)) {
        refuseCoordinatorRestore('another coordinator binding already exists for this mesh');
    }
    return {
        entry,
        registrySnapshot: meshSnapshot(entry.meshId),
        recovered,
        ...verifiedAssistantMeta,
    };
}

export function planCoordinatorRestores(records: HostedCliRuntimeDescriptor[], owner: HostedBindingOwner | undefined,
    liveIds: ReadonlySet<string>, inventory = records): CoordinatorRestorePlanning {
    const plans = new Map<string, CoordinatorRestorePlan>();
    try { loadMeshCoordinatorRegistry({ strict: true }); }
    catch (error) {
        for (const record of records) {
            if (record.meshCoordinatorFor || getCoordinatorForSession(record.runtimeId)) {
                diagnoseCoordinatorRestoreConflict(record.runtimeId, error);
            }
        }
        return { plans, registryAvailable: false };
    }
    for (const record of records) {
        try {
            const plan = planCoordinatorRestore(record, owner, liveIds);
            if (!plan) continue;
            // A verified exact registry owner wins over unbound retained marks.
            // Only missing-row recovery must exclude all competing candidates,
            // including starting/stopping and foreign-managed hosted sessions.
            if (plan.recovered && inventory.some(peer => peer.runtimeId !== record.runtimeId
                && (!peer.lifecycle || ['starting', 'running', 'stopping', 'interrupted'].includes(peer.lifecycle))
                && readCoordinatorMeshAssociation(peer.meshCoordinatorFor) === plan.entry.meshId)) {
                refuseCoordinatorRestore('another hosted coordinator candidate exists for this mesh');
            }
            plans.set(record.runtimeId, plan);
        } catch (error) {
            diagnoseCoordinatorRestoreConflict(record.runtimeId, error);
        }
    }
    return { plans, registryAvailable: true };
}

/** Called only after attach succeeds and its cancellation fence passes. Keep
 * cleanup/prompt ownership only when an existing exact entry supplied it. */
export function repairCoordinatorBinding(plan: CoordinatorRestorePlan, record: HostedCliRuntimeDescriptor,
    owner: HostedBindingOwner | undefined, liveIds: ReadonlySet<string>): void {
    loadMeshCoordinatorRegistry({ strict: true });
    if (meshSnapshot(plan.entry.meshId) !== plan.registrySnapshot) refuseCoordinatorRestore('binding changed during attach');
    if (plan.recovered) verifyPersistedCoordinator(record, owner);
    const current = planCoordinatorRestore(record, owner, liveIds);
    if (!current || current.entry.meshId !== plan.entry.meshId) refuseCoordinatorRestore('coordinator identity changed during attach');
    registerMeshCoordinator(current.entry);
}

/** A partial adoption cannot certify the absence of a newer hosted coordinator.
 * Require the trusted endpoint's complete census, including after awaited attach. */
export async function verifyCoordinatorRecoveryInventory(plan: CoordinatorRestorePlan, record: HostedCliRuntimeDescriptor,
    owner: HostedBindingOwner | undefined, list?: () => Promise<HostedCliRuntimeDescriptor[]>): Promise<void> {
    if (!list) refuseCoordinatorRestore('complete hosted inventory required for coordinator recovery');
    let inventory: HostedCliRuntimeDescriptor[];
    try { inventory = await list(); } catch { refuseCoordinatorRestore('coordinator recovery inventory unavailable'); }
    if (!Array.isArray(inventory)) refuseCoordinatorRestore('coordinator recovery inventory unavailable');
    const eligible = inventory.filter(r => (!r.lifecycle || ['running', 'interrupted'].includes(r.lifecycle))
        && shouldRestoreHostedRuntime(r, owner?.managedBy));
    const exact = eligible.find(r => r.runtimeId === record.runtimeId);
    if (!exact || exact.cliType !== record.cliType || exact.workspace !== record.workspace
        || exact.startedAtMs !== record.startedAtMs || exact.providerSessionId !== record.providerSessionId
        || exact.meshCoordinatorFor !== record.meshCoordinatorFor) refuseCoordinatorRestore('recovered runtime absent or changed in hosted inventory');
    const { plans } = planCoordinatorRestores(eligible, owner, new Set(inventory.map(r => r.runtimeId)), inventory);
    const current = plans.get(record.runtimeId);
    if (!current || current.registrySnapshot !== plan.registrySnapshot) refuseCoordinatorRestore('coordinator binding changed during recovery');
}

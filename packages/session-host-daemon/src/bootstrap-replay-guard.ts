import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveInstanceConfigDir, type CreateSessionPayload, type SessionHostRecord } from '@adhdev/session-host-core';

const BOOTSTRAP_REQUEST_ID_RE = /^new-[a-f0-9]{64}$/;
const DAEMON_ID_PREFIXES = ['daemon_', 'standalone_'] as const;

export type HostBootstrapBindingTarget = Pick<
  SessionHostRecord | CreateSessionPayload,
  'workspace' | 'expectedWorkspaceIdentity' | 'meta'
>;

function readTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeNodeId(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const raw = node as Record<string, unknown>;
  return readTrimmed(raw.id) || readTrimmed(raw.nodeId) || readTrimmed(raw.node_id);
}

function normalizeNodeDaemonId(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const raw = node as Record<string, unknown>;
  return readTrimmed(raw.daemonId) || readTrimmed(raw.daemon_id);
}

function machineCore(id: string | null | undefined): string | undefined {
  const trimmed = readTrimmed(id);
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  for (const prefix of DAEMON_ID_PREFIXES) {
    if (lower.startsWith(prefix)) {
      const core = trimmed.slice(prefix.length).trim();
      if (!core) return undefined;
      return /^mach_/i.test(core) ? `mach_${core.slice(5)}` : core;
    }
  }
  return /^mach_/i.test(trimmed) ? `mach_${trimmed.slice(5)}` : trimmed;
}

function daemonIdsEquivalent(a: string | null | undefined, b: string | null | undefined): boolean {
  const coreA = machineCore(a);
  const coreB = machineCore(b);
  return Boolean(coreA && coreB && coreA === coreB);
}

export function hasHostBootstrapMarkers(target: HostBootstrapBindingTarget | null | undefined): boolean {
  if (!target) return false;
  return Boolean(
    readTrimmed(target.expectedWorkspaceIdentity)
    || readTrimmed(target.meta?.bootstrapRequestId)
    || readTrimmed(target.meta?.bootstrapDirectoryKey)
    || readTrimmed(target.meta?.bootstrapNodeId),
  );
}

function readApprovalJournal(configDir: string, requestId: string): {
  meshId?: string;
  coordinatorNodeId?: string;
  directory?: string;
  workspace?: string;
  daemonId?: string;
} | null {
  if (!BOOTSTRAP_REQUEST_ID_RE.test(requestId)) {
    throw new Error('project_coordinator_changed: The approved project bootstrap record identifier is invalid.');
  }
  const filePath = path.join(configDir, 'assistant', 'project-bootstrap', `${requestId}.json`);
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      id?: unknown;
      meshId?: unknown;
      coordinatorNodeId?: unknown;
      directory?: unknown;
      plan?: { path?: unknown; daemonId?: unknown };
    };
    if (parsed.id !== requestId) {
      throw new Error('project_coordinator_changed: The approved project bootstrap record does not match.');
    }
    return {
      meshId: readTrimmed(parsed.meshId) || undefined,
      coordinatorNodeId: readTrimmed(parsed.coordinatorNodeId) || undefined,
      directory: readTrimmed(parsed.directory) || undefined,
      workspace: readTrimmed(parsed.plan?.path) || undefined,
      daemonId: readTrimmed(parsed.plan?.daemonId) || undefined,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('project_coordinator_changed:')) throw error;
    throw new Error('project_coordinator_changed: The approved project bootstrap record could not be verified.');
  }
}

function readLocalMachineId(configDir: string): string | undefined {
  const configPath = path.join(configDir, 'config.json');
  const stat = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { machineId?: unknown };
    return readTrimmed(parsed.machineId) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Host-side spawn-boundary guard for project-bootstrap coordinator creation
 * and replay. Runs synchronously on the receiving host immediately before
 * initial PTY creation, resume, and restart so neither post-write transport
 * races nor direct CLI/IPC callers can spawn a bootstrap coordinator when
 * current host identity, mesh ownership, node binding, or directory changed.
 */
export function assertHostBootstrapBinding(
  target: HostBootstrapBindingTarget,
  explicitConfigDir?: string,
): void {
  if (!hasHostBootstrapMarkers(target)) return;

  const configDir = explicitConfigDir || resolveInstanceConfigDir(process.env);
  const requestId = readTrimmed(target.meta?.bootstrapRequestId) || undefined;
  const journal = requestId ? readApprovalJournal(configDir, requestId) : null;

  const recordMeshId = readTrimmed(target.meta?.meshCoordinatorFor);
  const recordNodeId = readTrimmed(target.meta?.bootstrapNodeId);
  const recordWorkspace = readTrimmed(target.workspace);
  const recordDirKey = readTrimmed(target.expectedWorkspaceIdentity)
    || readTrimmed(target.meta?.bootstrapDirectoryKey);

  if (journal) {
    if ((journal.meshId && recordMeshId && journal.meshId !== recordMeshId)
      || (journal.coordinatorNodeId && recordNodeId && journal.coordinatorNodeId !== recordNodeId)
      || (journal.workspace && recordWorkspace && journal.workspace !== recordWorkspace)) {
      throw new Error('project_coordinator_changed: The bootstrap coordinator binding does not match the approved project.');
    }
    if (journal.directory && recordDirKey && journal.directory !== recordDirKey) {
      throw new Error('project_path_exists: The original project folder was replaced.');
    }
  }

  const meshId = journal?.meshId || recordMeshId;
  const nodeId = journal?.coordinatorNodeId || recordNodeId;
  const workspace = journal?.workspace || recordWorkspace;
  const directoryKey = journal?.directory || recordDirKey;
  if (!meshId || !nodeId || !workspace || !directoryKey) {
    throw new Error('project_coordinator_changed: The approved bootstrap coordinator binding is incomplete; spawn refused.');
  }
  if (recordWorkspace !== workspace) {
    throw new Error('project_coordinator_changed: The coordinator workspace does not match the approved project folder.');
  }
  const explicitDirKey = readTrimmed(target.expectedWorkspaceIdentity);
  if (explicitDirKey && explicitDirKey !== directoryKey) {
    throw new Error('project_path_exists: The original project folder was replaced.');
  }

  // Positive current host identity is mandatory for every bootstrap spawn/replay.
  const localMachineId = readLocalMachineId(configDir);
  if (!localMachineId) {
    throw new Error('project_coordinator_changed: Local host identity could not be verified; bootstrap spawn refused.');
  }

  const meshesPath = path.join(configDir, 'meshes.json');
  const meshesStat = fs.lstatSync(meshesPath, { throwIfNoEntry: false });
  if (!meshesStat?.isFile()) {
    throw new Error('project_coordinator_changed: Project mesh configuration is unavailable; bootstrap spawn refused.');
  }
  let meshes: Array<Record<string, unknown>>;
  try {
    const parsed = JSON.parse(fs.readFileSync(meshesPath, 'utf8')) as { meshes?: unknown };
    if (!Array.isArray(parsed?.meshes)) {
      throw new Error('invalid');
    }
    meshes = parsed.meshes as Array<Record<string, unknown>>;
  } catch {
    throw new Error('project_coordinator_changed: Project mesh configuration could not be read; bootstrap spawn refused.');
  }

  const liveMesh = meshes.find((m) => readTrimmed(m?.id) === meshId);
  if (!liveMesh) {
    throw new Error('project_coordinator_changed: The approved project mesh is missing; spawn refused.');
  }
  const rawHost = liveMesh.meshHost && typeof liveMesh.meshHost === 'object'
    ? liveMesh.meshHost as Record<string, unknown>
    : null;
  const fenced = rawHost?.handoffFence !== undefined;
  const hostRole = fenced ? 'member' : (rawHost?.role === 'host' || rawHost?.role === 'member' ? rawHost.role : 'host');
  if (hostRole !== 'host') {
    throw new Error('project_coordinator_changed: This host no longer owns the approved project coordinator.');
  }

  const liveNodes = Array.isArray(liveMesh.nodes) ? liveMesh.nodes as Array<Record<string, unknown>> : [];
  const liveNode = liveNodes.find((n) => normalizeNodeId(n) === nodeId);
  const journalDaemonId = journal?.daemonId;
  const liveHostDaemonId = readTrimmed(rawHost?.hostDaemonId) || undefined;
  const declaredHostNode = liveNodes.find((n) => n?.role === 'host');
  const declaredHostNodeDaemonId = declaredHostNode ? normalizeNodeDaemonId(declaredHostNode) || undefined : undefined;

  // Independently verify every pinned daemon identity against local host identity and each other.
  if ((journalDaemonId && !daemonIdsEquivalent(localMachineId, journalDaemonId))
    || (liveHostDaemonId && !daemonIdsEquivalent(localMachineId, liveHostDaemonId))
    || (journalDaemonId && liveHostDaemonId && !daemonIdsEquivalent(journalDaemonId, liveHostDaemonId))
    || (declaredHostNodeDaemonId && !daemonIdsEquivalent(localMachineId, declaredHostNodeDaemonId))) {
    throw new Error('project_coordinator_changed: The approved host daemon identity does not match this host.');
  }

  const matchesAllDaemonPins = (candidateDaemonId: string): boolean => {
    if (!candidateDaemonId) return true;
    if (!daemonIdsEquivalent(candidateDaemonId, localMachineId)) return false;
    if (journalDaemonId && !daemonIdsEquivalent(candidateDaemonId, journalDaemonId)) return false;
    if (liveHostDaemonId && !daemonIdsEquivalent(candidateDaemonId, liveHostDaemonId)) return false;
    return true;
  };

  if (!liveNode
    || readTrimmed(liveNode.workspace) !== workspace
    || liveNodes.some((n) => readTrimmed(n?.workspace) !== workspace)
    || !matchesAllDaemonPins(normalizeNodeDaemonId(liveNode))
    || liveNodes.some((n) => !matchesAllDaemonPins(normalizeNodeDaemonId(n)))) {
    throw new Error('project_coordinator_changed: The coordinator node does not match the approved project folder.');
  }

  const wsEntry = fs.lstatSync(workspace, { throwIfNoEntry: false });
  if (!wsEntry?.isDirectory()) {
    throw new Error('project_path_exists: The original project folder was replaced.');
  }
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspace);
  } catch {
    throw new Error('project_path_exists: The original project folder was replaced.');
  }
  if (realWorkspace !== workspace || `${wsEntry.dev}:${wsEntry.ino}` !== directoryKey) {
    throw new Error('project_path_exists: The original project folder was replaced.');
  }
}

export function assertHostBootstrapReplayBinding(
  record: SessionHostRecord,
  explicitConfigDir?: string,
): void {
  assertHostBootstrapBinding(record, explicitConfigDir);
}

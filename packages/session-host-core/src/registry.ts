import { generateUUID } from './uuid.js';
import type {
  AcquireWritePayload,
  AttachSessionPayload,
  CreateSessionPayload,
  DetachSessionPayload,
  ReleaseWritePayload,
  SessionAttachedClient,
  SessionHostRecord,
  SessionHostRequest,
  SessionTermination,
} from './types.js';
import { SessionRingBuffer } from './buffer.js';
import { resolveSessionHostCols, resolveSessionHostRows } from './defaults.js';
import { buildRuntimeDisplayName, buildRuntimeKey, getWorkspaceLabel } from './runtime-labels.js';

interface SessionRuntimeState {
  record: SessionHostRecord;
  buffer: SessionRingBuffer;
}

export class SessionHostRegistry {
  private sessions = new Map<string, SessionRuntimeState>();
  /** This registry's lifetime; every inputEpoch it mints starts with it. */
  private readonly lifetimeId = generateUUID();
  private epochCounter = 0;

  private mintInputEpoch(): string {
    this.epochCounter += 1;
    return `${this.lifetimeId}:${this.epochCounter}`;
  }

  createSession(payload: CreateSessionPayload): SessionHostRecord {
    const sessionId = payload.sessionId || generateUUID();
    if (this.sessions.has(sessionId)) {
      throw new Error(`Session already exists: ${sessionId}`);
    }
    const now = Date.now();
    const initialClient = payload.clientId
      ? [{
          clientId: payload.clientId,
          type: payload.clientType || 'daemon',
          readOnly: false,
          attachedAt: now,
          lastSeenAt: now,
        } satisfies SessionAttachedClient]
      : [];

    const expectedWorkspaceIdentity = typeof payload.expectedWorkspaceIdentity === 'string'
      && payload.expectedWorkspaceIdentity.trim()
      ? payload.expectedWorkspaceIdentity.trim()
      : undefined;

    const record: SessionHostRecord = {
      sessionId,
      runtimeKey: buildRuntimeKey(
        payload,
        Array.from(this.sessions.values(), (state) => state.record.runtimeKey),
      ),
      displayName: buildRuntimeDisplayName(payload),
      workspaceLabel: getWorkspaceLabel(payload.workspace),
      transport: 'pty',
      providerType: payload.providerType,
      category: payload.category,
      workspace: payload.workspace,
      ...(expectedWorkspaceIdentity ? { expectedWorkspaceIdentity } : {}),
      launchCommand: payload.launchCommand,
      createdAt: now,
      lastActivityAt: now,
      lifecycle: 'starting',
      writeOwner: null,
      attachedClients: initialClient,
      inputSeq: 0,
      inputEpoch: this.mintInputEpoch(),
      buffer: {
        scrollbackBytes: 0,
        snapshotSeq: 0,
      },
      meta: payload.meta || {},
    };

    record.meta = {
      sessionHostCols: resolveSessionHostCols(payload.cols),
      sessionHostRows: resolveSessionHostRows(payload.rows),
      ...record.meta,
    };

    this.sessions.set(sessionId, {
      record,
      buffer: new SessionRingBuffer(),
    });

    return this.cloneRecord(record);
  }

  restoreSession(record: SessionHostRecord, snapshot?: { seq: number; text: string } | null): SessionHostRecord {
    const cloned = this.cloneRecord(record);
    // A record persisted by a host that predates inputSeq: this host counts from here.
    if (typeof cloned.inputSeq !== 'number') cloned.inputSeq = 0;
    // A new counter lifetime unless this is the SAME live record restored in
    // place with its count intact (resize does that): a record loaded into
    // this process for the first time, or one whose count went backwards,
    // cannot be compared with anything announced before (review R8-2).
    const live = this.sessions.get(cloned.sessionId)?.record;
    const sameLifetime = !!live && typeof live.inputEpoch === 'string' && cloned.inputEpoch === live.inputEpoch
      && cloned.inputSeq >= (live.inputSeq ?? 0);
    if (!sameLifetime) cloned.inputEpoch = this.mintInputEpoch();
    this.sessions.set(cloned.sessionId, {
      record: cloned,
      buffer: (() => {
        const buffer = new SessionRingBuffer();
        if (snapshot) buffer.restore(snapshot);
        return buffer;
      })(),
    });
    return this.cloneRecord(cloned);
  }

  /** Census projection: omit launch arguments/environment and summarize stopped
   * sessions. Full details remain available through getSession. */
  listSessionSummaries(activeOnly = false): SessionHostRecord[] {
    return Array.from(this.sessions.values()).map(s => s.record)
      .filter(r => !activeOnly || (!r.termination && r.lifecycle !== 'stopped' && r.lifecycle !== 'failed'))
      .map(r => this.cloneRecord({ ...r, launchCommand: { command: r.launchCommand.command, args: [] },
        meta: r.termination || r.lifecycle === 'stopped' || r.lifecycle === 'failed' ? {} : { ...r.meta, cliArgs: [], cliArgsOmitted: true } }))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  listSessions(): SessionHostRecord[] {
    return Array.from(this.sessions.values())
      .map(state => this.cloneRecord(state.record))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  /** No launch bodies are cloned. Unknown role evidence stays conservative. */
  getSessionCensus(sessionIds: string[]): { liveSessionIds: string[]; hasOtherAssistantCandidates: boolean } {
    if (!Array.isArray(sessionIds) || sessionIds.length > 128
      || sessionIds.some(id => typeof id !== 'string' || id.length === 0 || id.length > 256)) {
      throw new Error('Invalid session census: at most 128 identities of 256 characters');
    }
    const requested = new Set(sessionIds);
    const liveSessionIds: string[] = [];
    let hasOtherAssistantCandidates = false;
    for (const { record } of this.sessions.values()) {
      if (record.category !== 'cli' || record.termination
        || !['starting', 'running', 'stopping', 'interrupted'].includes(record.lifecycle)) continue;
      if (requested.has(record.sessionId)) liveSessionIds.push(record.sessionId);
      else {
        const launch = record.meta?.launchRecord as { launchedBy?: unknown; roleLaunch?: { role?: unknown } } | undefined;
        // This is uncertainty, never positive provenance or permission to attach.
        // A role-marked writer created since the caller's disk scan must still
        // prevent a duplicate, without returning any of its user-authored data.
        if (record.meta?.assistant === true || launch?.launchedBy === 'assistant' || launch?.roleLaunch?.role === 'assistant') {
          hasOtherAssistantCandidates = true;
        }
      }
    }
    return { liveSessionIds, hasOtherAssistantCandidates };
  }

  getSession(sessionId: string): SessionHostRecord | null {
    const state = this.sessions.get(sessionId);
    return state ? this.cloneRecord(state.record) : null;
  }

  attachClientIfIncarnation(payload: Extract<SessionHostRequest, { type: 'attach_session_if_incarnation' }>['payload']): SessionHostRecord {
    const record = this.requireSession(payload.sessionId).record;
    const expected = payload.expectedIncarnation;
    if (!expected || expected.sessionId !== record.sessionId
      || typeof expected.runtimeKey !== 'string' || !expected.runtimeKey
      || !Number.isFinite(expected.startedAt) || expected.startedAt <= 0
      || expected.runtimeKey !== record.runtimeKey || expected.startedAt !== record.startedAt) {
      throw new Error(`Runtime not found for session: ${payload.sessionId} (incarnation changed)`);
    }
    // No await between comparison and mutation; a failed pin cannot evict an
    // existing daemon, clear its owner, or grant this client an attachment.
    return this.attachClient(payload);
  }

  attachClient(payload: AttachSessionPayload): SessionHostRecord {
    const state = this.requireSession(payload.sessionId);
    const now = Date.now();
    let removedDaemonOwner = false;

    if (payload.clientType === 'daemon') {
      const staleDaemonClientIds = state.record.attachedClients
        .filter(client => client.type === 'daemon' && client.clientId !== payload.clientId)
        .map(client => client.clientId);
      if (staleDaemonClientIds.length > 0) {
        state.record.attachedClients = state.record.attachedClients.filter(
          client => !(client.type === 'daemon' && client.clientId !== payload.clientId),
        );
        if (state.record.writeOwner && staleDaemonClientIds.includes(state.record.writeOwner.clientId)) {
          removedDaemonOwner = true;
        }
      }
    }

    const existing = state.record.attachedClients.find(client => client.clientId === payload.clientId);

    if (existing) {
      existing.type = payload.clientType;
      existing.readOnly = !!payload.readOnly;
      existing.lastSeenAt = now;
    } else {
      state.record.attachedClients.push({
        clientId: payload.clientId,
        type: payload.clientType,
        readOnly: !!payload.readOnly,
        attachedAt: now,
        lastSeenAt: now,
      });
    }

    if (removedDaemonOwner) {
      state.record.writeOwner = null;
    }

    state.record.lastActivityAt = now;
    return this.cloneRecord(state.record);
  }

  detachClient(payload: DetachSessionPayload): SessionHostRecord {
    const state = this.requireSession(payload.sessionId);
    state.record.attachedClients = state.record.attachedClients.filter(client => client.clientId !== payload.clientId);
    if (state.record.writeOwner?.clientId === payload.clientId) {
      state.record.writeOwner = null;
    }
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  /** Count one accepted input (see SessionHostRecord.inputSeq); returns its number. */
  recordInput(sessionId: string): number {
    const state = this.requireSession(sessionId);
    state.record.inputSeq = (typeof state.record.inputSeq === 'number' ? state.record.inputSeq : 0) + 1;
    if (typeof state.record.inputEpoch !== 'string') state.record.inputEpoch = this.mintInputEpoch();
    return state.record.inputSeq;
  }

  /** The current input counter (see SessionHostInputState). */
  getInputState(sessionId: string): { inputSeq: number; inputEpoch: string } {
    const state = this.requireSession(sessionId);
    if (typeof state.record.inputSeq !== 'number') state.record.inputSeq = 0;
    if (typeof state.record.inputEpoch !== 'string') state.record.inputEpoch = this.mintInputEpoch();
    return { inputSeq: state.record.inputSeq, inputEpoch: state.record.inputEpoch };
  }

  acquireWrite(payload: AcquireWritePayload): SessionHostRecord {
    const state = this.requireSession(payload.sessionId);
    if (state.record.writeOwner && state.record.writeOwner.clientId !== payload.clientId && !payload.force) {
      throw new Error(`Write owned by ${state.record.writeOwner.clientId}`);
    }
    const attachedClient = state.record.attachedClients.find(client => client.clientId === payload.clientId);
    if (attachedClient) {
      attachedClient.readOnly = false;
      attachedClient.lastSeenAt = Date.now();
    }
    state.record.writeOwner = {
      clientId: payload.clientId,
      ownerType: payload.ownerType,
      acquiredAt: Date.now(),
    };
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  releaseWrite(payload: ReleaseWritePayload): SessionHostRecord {
    const state = this.requireSession(payload.sessionId);
    const attachedClient = state.record.attachedClients.find(client => client.clientId === payload.clientId);
    if (attachedClient) {
      attachedClient.readOnly = false;
      attachedClient.lastSeenAt = Date.now();
    }
    if (state.record.writeOwner?.clientId === payload.clientId) {
      state.record.writeOwner = null;
    }
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  appendOutput(sessionId: string, data: string): { record: SessionHostRecord; seq: number } {
    const state = this.requireSession(sessionId);
    const seq = state.buffer.append(data);
    state.record.buffer = state.buffer.getState();
    state.record.lastActivityAt = Date.now();
    return { record: this.cloneRecord(state.record), seq };
  }

  getSnapshot(sessionId: string, sinceSeq?: number) {
    const state = this.requireSession(sessionId);
    state.record.buffer = state.buffer.getState();
    return state.buffer.snapshot(sinceSeq);
  }

  clearBuffer(sessionId: string): SessionHostRecord {
    const state = this.requireSession(sessionId);
    state.buffer.clear();
    state.record.buffer = state.buffer.getState();
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  updateSessionMeta(sessionId: string, meta: Record<string, unknown>, replace = false): SessionHostRecord {
    const state = this.requireSession(sessionId);
    state.record.meta = replace
      ? { ...meta }
      : {
          ...(state.record.meta || {}),
          ...meta,
        };
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  markStarted(sessionId: string, pid?: number): SessionHostRecord {
    const state = this.requireSession(sessionId);
    state.record.lifecycle = 'running';
    // Clear predecessor termination when resuming or restarting the same session ID;
    // the historical termination remains preserved in tombstones/<sessionId>.json.
    delete state.record.termination;
    state.record.startedAt = state.record.startedAt || Date.now();
    if (typeof pid === 'number') state.record.osPid = pid;
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  markStopped(sessionId: string, lifecycle: 'stopped' | 'failed' = 'stopped', termination?: SessionTermination): SessionHostRecord {
    const state = this.requireSession(sessionId);
    state.record.lifecycle = lifecycle;
    state.record.lastActivityAt = Date.now();
    if (termination) state.record.termination = termination;
    return this.cloneRecord(state.record);
  }

  setLifecycle(sessionId: string, lifecycle: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed' | 'interrupted'): SessionHostRecord {
    const state = this.requireSession(sessionId);
    state.record.lifecycle = lifecycle;
    if (lifecycle === 'starting' || lifecycle === 'running') {
      delete state.record.termination;
    }
    state.record.lastActivityAt = Date.now();
    return this.cloneRecord(state.record);
  }

  deleteSession(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  private requireSession(sessionId: string): SessionRuntimeState {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Unknown session: ${sessionId}`);
    return state;
  }

  private cloneRecord(record: SessionHostRecord): SessionHostRecord {
    return {
      ...record,
      launchCommand: {
        ...record.launchCommand,
        args: [...record.launchCommand.args],
        env: record.launchCommand.env ? { ...record.launchCommand.env } : undefined,
      },
      writeOwner: record.writeOwner ? { ...record.writeOwner } : null,
      attachedClients: record.attachedClients.map(client => ({ ...client })),
      buffer: { ...record.buffer },
      // Deep: meta carries nested records (e.g. the daemon's `launchRecord`,
      // wiring-unification Phase E), and a caller mutating a returned record
      // must never reach into the registry's own copy.
      meta: cloneMeta(record.meta),
    };
  }
}

function cloneMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!meta) return {};
  try {
    return structuredClone(meta);
  } catch {
    // A non-cloneable value (function, class instance) — keep the old shallow copy.
    return { ...meta };
  }
}

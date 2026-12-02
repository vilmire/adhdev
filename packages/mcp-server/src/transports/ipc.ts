/**
 * IpcTransport — WebSocket client for the cloud daemon's local IPC server.
 *
 * This is used by Repo Mesh coordinators launched by `adhdev daemon` (cloud
 * daemon). They run on the same machine as the daemon, but not against the
 * standalone HTTP server at localhost:3847.
 *
 * Uses a persistent connection pool (one WS per port+path) so concurrent
 * mesh tool calls share a single connection instead of opening a new socket
 * per request.
 */

import { IDENTITY, ADHDEV_MCP_SESSION_CREDENTIAL_ENV } from '@adhdev/daemon-core';
import { daemonSkew } from '../daemon-skew.js';

// Track-scoped default (19222 stable / 19223 preview). A hardcoded 19222 here
// made a PREVIEW coordinator silently drive the STABLE daemon whenever the
// caller omitted --port, because nothing downstream re-derived the track.
const DEFAULT_IPC_PORT = IDENTITY.defaultPort;
const DEFAULT_IPC_PATH = '/ipc';
const DEFAULT_IPC_COMMAND_TIMEOUT_MS = 15_000;
// P5 (2026-08-18 freeze RCA): the 15s default is now env-overridable as an
// operator escape hatch. This is symptom relief ONLY — it cannot prevent the
// daemon event-loop freeze that caused the timeouts; the fixes for that are
// the Refinery concurrency cap and the probe retry below. Per-command table
// entries above still win over this default.
//
// D2 follow-up: getTimeoutMs() (below) is reused by LocalTransport (HTTP to the
// standalone daemon, local.ts) as well as this file's own WS/IPC path, so the
// name ADHDEV_IPC_COMMAND_TIMEOUT_MS is no longer accurate — it now governs the
// default command budget for BOTH transports, not just IPC. COMMAND_TIMEOUT_ENV
// is the neutral name going forward; the old IPC-scoped name is kept as a
// fallback (checked when the new one is unset) so an operator who already set
// it in their environment keeps working unchanged.
const COMMAND_TIMEOUT_ENV = 'ADHDEV_COMMAND_TIMEOUT_MS';
const LEGACY_IPC_COMMAND_TIMEOUT_ENV = 'ADHDEV_IPC_COMMAND_TIMEOUT_MS';
// IPC (layer-1) is the OUTERMOST deadline. For a REMOTE node the coordinator wraps
// the verb in `mesh_relay_command` (120s here), so getTimeoutMs() already covers the
// relay/responder budget. But for a LOCAL node commandForNode() sends the BARE verb
// (transport.command), so the only deadline is this table — and any heavy verb missing
// an entry fell back to the 15s default and false-timed-out while the responder was
// still working (e.g. a local `clone_mesh_node` worktree create). Entries below keep
// IPC ≥ the relay budget (daemon-cloud resultTimeoutForCommand) ≥ the responder budget.
const IPC_COMMAND_TIMEOUTS_MS: Record<string, number> = {
  mesh_relay_command: 120_000,
  agent_command: 30_000,
  git_status: 45_000,
  git_diff_summary: 45_000,
  fast_forward_mesh_node: 120_000,
  mesh_status: 120_000,
  // mesh_status_view is the daemon-side handler that mesh_status delegates to; it
  // fans out local + remote node git_status probes (up to 45s) and session-host
  // reconcile reads, so it needs the same 120s outer budget as mesh_status instead
  // of falling through to the 15s default.
  mesh_status_view: 120_000,
  // Heavy repo-mutating worktree ops (relay budgets: clone 90s, remove 60s). A local
  // clone synchronously creates a worktree (~30s) plus a bounded setup-wait (~14s);
  // 120s leaves headroom and matches the relay-wrapped remote path.
  clone_mesh_node: 120_000,
  remove_mesh_node: 60_000,
  // Retention plan/execute runs the same git probes as a remove dry-run plus
  // queue/session/ledger reads; 60s matches the remove budget.
  cleanup_worktree_nodes: 60_000,
  // A5: plan_mesh_refine_node is the SYNCHRONOUS refine dry-run — it runs several git
  // probes (status/merge-tree/submodule) inline before replying, which can approach the
  // 15s default on a slow (Windows) host. 45s defensively, matching git_status/diff.
  plan_mesh_refine_node: 45_000,
  // refine_mesh_node / batch_refine_mesh_nodes are async-job-ack: the responder returns
  // { async:true, status:'accepted' } and runs the convergence pipeline in the background.
  //
  // IPC-ACCEPT-ASYNC-BOUNDARY (2026-09-13): the ack is now genuinely sub-ms. It used to
  // be only HALF async — startMeshRefineBatchJob awaited the full plan (per-node git
  // probes: branch resolution, a 30s-bounded `git fetch origin <base>`, rev-parse,
  // change-area diff — scaling with node count) BEFORE replying, so the "immediate ack"
  // this comment once described was contradicted by the implementation and a 6-node
  // batch could exceed the deadline below. The plan now runs AFTER the accept reply
  // (setImmediate), and its order/orderingRationale/plan are delivered on the
  // refine:accepted / terminal refine events instead of in the accept response.
  //
  // 30s is therefore a defensive regression floor, not a cost budget: it guards a future
  // change that re-introduces synchronous pre-accept work. It is intentionally BELOW the
  // relay 90s budget because the ack reply is never bounded by the relay deadline.
  //
  // refine_mesh_node's DEFAULT call is not an async ack, though: without execute:true it
  // is the synchronous dry-run that returns the plan (the same git probes as
  // plan_mesh_refine_node above). Since the mesh_refine_plan alias was removed
  // (2026-10-08) every coordinator plan goes through it, so it carries the same 45s
  // budget as plan_mesh_refine_node — still below the relay 90s.
  refine_mesh_node: 45_000,
  batch_refine_mesh_nodes: 30_000,
  // trigger_mesh_queue: previously UNREGISTERED, so a local bare dispatch fell through to
  // the bare 15s default while the responder could far exceed it — triggerMeshQueue's
  // auto-launch awaited a real session spawn (detectCLI's sequential --version chain, a
  // remote launch_cli dispatch, plus waitForRemote/LocalSessionReady). That spawn is now
  // backgrounded (the assignment result returns without awaiting it), so what remains
  // synchronous is the idle-session drain scan. 45s is the defensive floor for that
  // residual scan and for the spawn path should it ever become blocking again.
  trigger_mesh_queue: 45_000,
  // P0 (2026-08-28 RCA, false 15s timeouts on 4 unregistered commands): these commands
  // fell through to the bare 15s default and violated IPC >= relay >= responder for a
  // LOCAL node (no relay layer wraps a local dispatch — see the module comment above).
  //
  // plan_mesh_onboarding: relay classifies it as a git-status probe (30s, daemon-cloud
  // GIT_STATUS_PROBE_COMMANDS). Server-side CLI inventory detection reuses the cached
  // CLI inventory (5m TTL, invalidated on provider reload/config change) and bounds
  // cold-cache detection (`includeVersion: false`, CLI_INVENTORY_DETECT_BUDGET_MS = 5s)
  // without spawning `--version` probes on the clone hot path, stacked with
  // mesh-onboarding-plan.ts's git discovery probes (GIT_TIMEOUT_MS 15s).
  // 45s covers the relay's 30s plus headroom for local git discovery.
  plan_mesh_onboarding: 45_000,
  // get_runtime_snapshot / session_host_get_diagnostics: both are answered by the
  // session-host process via SessionHostClient.request(), which has its own hard 30s
  // timeout (session-host-core/src/ipc.ts). IPC must stay >= that responder budget.
  get_runtime_snapshot: 45_000,
  session_host_get_diagnostics: 45_000,
  // get_mesh: the default (no refresh) read is in-memory/synchronous, but
  // args.refresh/forceRefresh fans out a direct mesh probe per remote node with its own
  // 25s timeout + 25s retry (mesh-node-identity.ts MESH_DIRECT_PROBE_TIMEOUT_MS /
  // MESH_DIRECT_PROBE_RETRY_TIMEOUT_MS), up to ~50s for that node's own probe+retry
  // chain (nodes run in parallel, so this is not multiplied by node count). 60s covers
  // that refresh path with headroom.
  get_mesh: 60_000,
  // cleanup_mesh_sessions: Mutating command for cleaning up stale sessions,
  // needs sufficient time to terminate processes and clear state.
  cleanup_mesh_sessions: 60_000,
  // Authenticated remote project attach: the daemon-cloud bridge waits up to 300s
  // (REMOTE_ATTACH_FETCH_TIMEOUT_MS) for four sequential server relay steps. Mutating
  // and deliberately NOT in the probe-retry allowlist below.
  attach_remote_project: 320_000,
  assistant_project_attach_remote: 320_000,
};

// IPC-PROBE-TIMEOUT-RETRY (2026-08-18 RCA, verdict D — whole-process freeze):
// the daemon's event loop blacked out for 28–34s under Refinery load and probe
// commands false-timed-out 0.6s before the process resumed; a manual retry
// 1–2 minutes later succeeded. Automate that: a read-only probe that TIMES OUT
// gets one automatic retry after a short backoff (a fresh full deadline
// window), instead of surfacing a spurious failure to the user.
//
// SAFETY: retry is restricted to this allowlist of pure read-only probes —
// commands with no state to mutate, so re-sending them can never duplicate an
// effect. Mutating verbs (task dispatch, merge, push, refine, queue ops,
// mesh_forward_event — which CONSUMES pending events on some handlers) are
// deliberately ABSENT: a retried dispatch could double-execute, which is
// strictly worse than the timeout it was meant to hide. Never add a verb here
// without proving its handler is side-effect free.
const IPC_PROBE_RETRYABLE_COMMANDS: ReadonlySet<string> = new Set([
  'get_status_metadata',
  'get_mesh',
  'mesh_status',
  'mesh_status_view',
  'git_status',
  'git_diff_summary',
  'git_log',
  'git_diff_file',
  'read_chat',
  'get_spec_debug',
  'get_chat_debug_bundle',
  'list_provider_availability',
  // P0 (2026-08-28): added alongside the timeout-tier fix above. All four are
  // read-only queries (onboarding plan preview, session-host snapshot/diagnostics
  // reads, in-memory mesh graph read) with nothing to mutate, so a timed-out retry
  // can never double-execute an effect — same safety bar as the entries above.
  'plan_mesh_onboarding',
  'get_runtime_snapshot',
  'session_host_get_diagnostics',
  // Pure read-only SQLite / mesh routing queries (mesh-ipc-handlers.ts):
  // side-effect-free SELECTs and dry-run routing evaluations that can stall behind
  // an event-loop spike or connection rotation and are safe to retry once.
  'ledger_query',
  'mission_list_query',
  'mission_query',
  'queue_query',
  'active_work_query',
  'recovery_context_query',
  'task_stats_query',
  'mesh_node_route',
  'mesh_dispatch_route',
]);
const IPC_PROBE_RETRY_MAX_ENV = 'ADHDEV_IPC_PROBE_RETRY_MAX';
const IPC_PROBE_RETRY_BACKOFF_MS_ENV = 'ADHDEV_IPC_PROBE_RETRY_BACKOFF_MS';
const DEFAULT_IPC_PROBE_RETRY_MAX = 1;
const DEFAULT_IPC_PROBE_RETRY_BACKOFF_MS = 2_000;

// IPC-CONNECT-RETRY: a daemon upgrade/restart takes ~10-20 s, during which the
// IPC socket refuses connections. A failure where the command frame was never
// written (tagged `ipcNotSent`) is safe to re-send for ANY command, so retry it
// with exponential backoff (0.5, 1, 2, 4, 8, ... s) until a total wait budget
// (default 45 s) is spent. The budget counts only reconnect waiting; once a
// connection is up the command gets its normal per-command timeout, so the
// budget never shortens (or stacks onto) that deadline. A frame that WAS sent
// (socket closed with the request pending) is never retried here.
const IPC_CONNECT_RETRY_BUDGET_MS_ENV = 'ADHDEV_IPC_CONNECT_RETRY_BUDGET_MS';
const IPC_CONNECT_RETRY_BASE_MS_ENV = 'ADHDEV_IPC_CONNECT_RETRY_BASE_MS';
const DEFAULT_IPC_CONNECT_RETRY_BUDGET_MS = 45_000;
const DEFAULT_IPC_CONNECT_RETRY_BASE_MS = 500;
const IPC_CONNECT_RETRY_MAX_BACKOFF_MS = 8_000;

export function resolveConnectRetryBudgetMs(): number {
  return parsePositiveInt(process.env[IPC_CONNECT_RETRY_BUDGET_MS_ENV], DEFAULT_IPC_CONNECT_RETRY_BUDGET_MS);
}

export function resolveConnectRetryBaseMs(): number {
  const v = parsePositiveInt(process.env[IPC_CONNECT_RETRY_BASE_MS_ENV], DEFAULT_IPC_CONNECT_RETRY_BASE_MS);
  return v > 0 ? v : DEFAULT_IPC_CONNECT_RETRY_BASE_MS;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolveDefaultCommandTimeoutMs(): number {
  // New neutral name wins; the legacy IPC-scoped name is a fallback for
  // operators who set it before this default was shared with LocalTransport.
  const raw = process.env[COMMAND_TIMEOUT_ENV] ?? process.env[LEGACY_IPC_COMMAND_TIMEOUT_ENV];
  const parsed = parsePositiveInt(raw, DEFAULT_IPC_COMMAND_TIMEOUT_MS);
  return parsed > 0 ? parsed : DEFAULT_IPC_COMMAND_TIMEOUT_MS;
}

export function resolveProbeRetryMax(): number {
  return parsePositiveInt(process.env[IPC_PROBE_RETRY_MAX_ENV], DEFAULT_IPC_PROBE_RETRY_MAX);
}

export function resolveProbeRetryBackoffMs(): number {
  return parsePositiveInt(process.env[IPC_PROBE_RETRY_BACKOFF_MS_ENV], DEFAULT_IPC_PROBE_RETRY_BACKOFF_MS);
}

/** Probe-class allowlist check (exported for tests and for the retry loop). */
export function isRetryableProbeCommand(type: string, args?: Record<string, unknown>): boolean {
  if (!IPC_PROBE_RETRYABLE_COMMANDS.has(type)) return false;
  // SAFETY: mesh_status_view is pure read-only UNLESS the caller piggies an inbox
  // drain (`pendingEvents`) or coordinator rate-limit write (`toolCall`). Never
  // auto-retry an uncertain inbox drain or write; its 120s outer deadline in
  // IPC_COMMAND_TIMEOUTS_MS already covers the full local+remote status fan-out.
  if (type === 'mesh_status_view' && (args?.pendingEvents != null || args?.toolCall != null)) {
    return false;
  }
  return true;
}

// WS readyState constants (same as browser)
const WS_CONNECTING = 0;
const WS_OPEN = 1;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  command: string;
  sentAt: number;
  /** True once the ext:command frame was written to an open socket. */
  frameSent: boolean;
}

// ORPHAN-RESPONSE TRACKING (IPC timeout diagnostics): once a request's timeout
// fires, its entry is removed from `pending` so a same-requestId response that
// arrives afterward has nowhere to be correlated — it would previously be
// silently dropped by the `if (!req) return;` guard in the message handler.
// That silence is exactly the gap that makes "did the daemon's reply get lost
// in transit, or did it just arrive late" unanswerable from logs alone. Record
// timed-out requestIds (bounded, short-lived) so a late arrival can be logged
// as an orphan with its actual lateness, instead of vanishing.
const ORPHAN_TRACKING_TTL_MS = 60_000;
const ORPHAN_TRACKING_MAX_ENTRIES = 500;
interface TimedOutRequestInfo {
  command: string;
  timedOutAt: number;
}
const timedOutRequests = new Map<string, TimedOutRequestInfo>();

function trackTimedOutRequest(requestId: string, command: string): void {
  timedOutRequests.set(requestId, { command, timedOutAt: Date.now() });
  if (timedOutRequests.size > ORPHAN_TRACKING_MAX_ENTRIES) {
    // Evict the oldest entry (Map preserves insertion order) — a bounded ring
    // rather than an unbounded leak if orphan responses never arrive.
    const oldestKey = timedOutRequests.keys().next().value;
    if (oldestKey !== undefined) timedOutRequests.delete(oldestKey);
  }
}

/** Drop entries older than the TTL so the map can't accumulate forever. */
function pruneTimedOutRequests(now: number): void {
  for (const [requestId, info] of timedOutRequests) {
    if (now - info.timedOutAt > ORPHAN_TRACKING_TTL_MS) timedOutRequests.delete(requestId);
  }
}

const POOL_IDLE_EVICT_MS = 5 * 60_000;   // evict connections idle for >5 min
const POOL_MAX_AGE_MS = 10 * 60_000;     // force-refresh connections older than 10 min once quiet
const POOL_MAX_AGE_IDLE_GRACE_MS = 30_000; // do not tear down an aged socket in the middle of an active turn

interface PooledConnection {
  ws: WebSocket;
  ready: boolean;
  commandQueue: Array<{ type: string; args: Record<string, unknown>; requestId: string; mcpAuth?: IpcMcpAuth }>;
  pending: Map<string, PendingRequest>;
  lastUsedAt: number;
  createdAt: number;
}

const connectionPool = new Map<string, PooledConnection>();

/**
 * MCP authority envelope carried NEXT TO `args` on an `ext:command` frame (never
 * inside it). The daemon verifies it with the same primitives its standalone
 * HTTP gate uses; absent/unknown credentials leave the command unprivileged.
 */
interface IpcMcpAuth {
  /** Daemon version this MCP process started under (content-free; not authority). */
  mcpStartedUnder?: string;
  sessionCredential?: string;
  workerCredential?: string;
}

function buildRequestId(): string {
  return `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getTimeoutMs(type: string, nestedCommand: string): number {
  const fallback = resolveDefaultCommandTimeoutMs();
  return Math.max(
    IPC_COMMAND_TIMEOUTS_MS[type] ?? fallback,
    IPC_COMMAND_TIMEOUTS_MS[nestedCommand] ?? fallback,
  );
}

function getOrCreateConnection(
  WebSocketCtor: typeof WebSocket,
  url: string,
): PooledConnection {
  const existing = connectionPool.get(url);
  if (existing) {
    const { readyState } = existing.ws;
    const now = Date.now();
    const isAlive = readyState === WS_CONNECTING || readyState === WS_OPEN;
    const isIdle = now - existing.lastUsedAt > POOL_IDLE_EVICT_MS && existing.pending.size === 0;
    const isTooOld =
      now - existing.createdAt > POOL_MAX_AGE_MS
      && existing.pending.size === 0
      && now - existing.lastUsedAt > POOL_MAX_AGE_IDLE_GRACE_MS;
    if (isAlive && !isIdle && !isTooOld) {
      return existing;
    }
    if (isAlive && (isIdle || isTooOld)) {
      try { existing.ws.close(); } catch { /* noop */ }
      connectionPool.delete(url);
    }
    // Stale — remove and recreate
    connectionPool.delete(url);
  }

  const now = Date.now();
  const conn: PooledConnection = {
    ws: new WebSocketCtor(url),
    ready: false,
    commandQueue: [],
    pending: new Map(),
    lastUsedAt: now,
    createdAt: now,
  };
  connectionPool.set(url, conn);

  const drainQueue = () => {
    conn.ready = true;
    const queued = conn.commandQueue.splice(0, conn.commandQueue.length);
    for (const { type, args, requestId, mcpAuth } of queued) {
      const queuedReq = conn.pending.get(requestId);
      if (!queuedReq) continue;
      queuedReq.frameSent = true;
      conn.ws.send(JSON.stringify({ type: 'ext:command', payload: { command: type, args, requestId, ...(mcpAuth ? { mcpAuth } : {}) } }));
    }
  };

  let tornDown = false;
  const teardown = (error: Error) => {
    if (tornDown) return;
    tornDown = true;
    if (connectionPool.get(url) === conn) {
      connectionPool.delete(url);
    }
    conn.ready = false;
    conn.commandQueue.length = 0;
    const pendingEntries = Array.from(conn.pending.values());
    conn.pending.clear();
    for (const req of pendingEntries) {
      clearTimeout(req.timer);
      // CONNECT-RETRY: tag a failure whose command frame never left this
      // process (socket never opened / welcome never arrived) so the send loop
      // can safely re-send it. A frame that was written has uncertain
      // delivery and is left untagged.
      if (!req.frameSent) {
        const tagged = new Error(error.message);
        (tagged as any).ipcNotSent = true;
        req.reject(tagged);
      } else {
        req.reject(error);
      }
    }
  };

  conn.ws.addEventListener('open', () => {
    conn.ws.send(JSON.stringify({
      type: 'ext:register',
      payload: {
        ideType: 'mcp-server',
        ideVersion: '1.0.0',
        extensionVersion: '1.0.0',
        instanceId: `mcp-server-${process.pid}`,
        machineId: 'mcp-server',
        workspaceFolders: [],
      },
    }));
  });

  conn.ws.addEventListener('message', (event: MessageEvent) => {
    try {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      const msg = JSON.parse(raw);
      if (msg?.type === 'daemon:welcome') {
        // Version-skew detection (daemon-skew.ts): every connect re-reads the daemon's CURRENT version.
        daemonSkew.observeDaemonVersion(msg?.payload?.daemonVersion);
        conn.lastUsedAt = Date.now();
        drainQueue();
        return;
      }
      if (msg?.type !== 'ext:command_result') return;
      conn.lastUsedAt = Date.now();
      const requestId = msg?.payload?.requestId;
      const req = conn.pending.get(requestId);
      if (!req) {
        if (typeof requestId === 'string') {
          const timedOut = timedOutRequests.get(requestId);
          if (timedOut) {
            timedOutRequests.delete(requestId);
            const lateByMs = Date.now() - timedOut.timedOutAt;
            // This is the decisive "lost vs late" signal: the daemon DID reply,
            // just after the client had already given up and freed the slot —
            // so it was a transport/scheduling delay, not a dropped frame.
            console.error(`[ipc] orphan response: command='${timedOut.command}' requestId=${requestId} arrived ${lateByMs}ms after client timeout (ts=${new Date().toISOString()})`);
          }
        }
        return;
      }
      conn.pending.delete(requestId);
      clearTimeout(req.timer);
      const payload = msg.payload;
      // A structured `result` means the responder actually processed the command
      // and produced a semantic outcome — including a legitimate FAILURE such as a
      // `blocked` fast-forward carrying `blockingReasons` (success:false, no top-level
      // `error`). That is NOT a transport failure; rejecting here would discard the
      // result and surface an opaque "Daemon IPC command failed" to the coordinator.
      // Only reject when the reply carries no structured result to preserve (i.e. a
      // genuine transport/handler failure with just an error string).
      const hasStructuredResult = payload != null && payload.result != null;
      if (payload?.success === false && !hasStructuredResult) {
        req.reject(new Error(payload.error || 'Daemon IPC command failed'));
      } else {
        req.resolve(payload?.result ?? payload);
      }
    } catch {
      // Ignore non-JSON or unrelated daemon messages.
    }
  });

  conn.ws.addEventListener('error', () => {
    teardown(new Error(`Cannot connect to daemon IPC at ${url}`));
  });

  conn.ws.addEventListener('close', () => {
    teardown(new Error(`Daemon IPC connection closed: ${url}`));
  });

  return conn;
}

interface IpcTransportOptions {
  port?: number;
  path?: string;
  /** Session-bound MCP credential (defaults to the launch env `ADHDEV_MCP_SESSION_CREDENTIAL`). */
  sessionCredential?: string;
  /** Worker session bind / task token (worker MCP servers only). */
  workerCredential?: string;
}

export class IpcTransport {
  private port: number;
  private path: string;
  private readonly sessionCredential: string | null;
  private readonly workerCredential: string | null;

  constructor(opts: IpcTransportOptions = {}) {
    this.port = opts.port ?? DEFAULT_IPC_PORT;
    this.path = opts.path || DEFAULT_IPC_PATH;
    this.sessionCredential = opts.sessionCredential?.trim() || null;
    this.workerCredential = opts.workerCredential?.trim() || null;
  }

  /** A worker presents only its worker credential; everyone else only the session credential. */
  private mcpAuth(): IpcMcpAuth | undefined {
    if (this.workerCredential) return { workerCredential: this.workerCredential };
    const session = this.sessionCredential || process.env[ADHDEV_MCP_SESSION_CREDENTIAL_ENV]?.trim() || '';
    if (!session) return undefined;
    // The daemon version this process started under lets the daemon flag the session as outdated.
    const startedUnder = daemonSkew.startedUnder();
    return { sessionCredential: session, ...(startedUnder ? { mcpStartedUnder: startedUnder } : {}) };
  }

  /** Remote-node relay capability (transports/mode.ts) — a prototype getter so a
   *  prototype-built test double carries it too. */
  get supportsMeshRelay(): true {
    return true;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/health`);
      return res.ok;
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<any> {
    return this.command('get_status_metadata');
  }

  async command(type: string, args: Record<string, unknown> = {}): Promise<any> {
    return this.sendIpcCommand(type, args);
  }

  async meshCommand(
    targetDaemonId: string,
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<any> {
    return this.sendIpcCommand('mesh_relay_command', {
      targetDaemonId,
      command,
      args,
    });
  }

  private async sendIpcCommand(type: string, args: Record<string, unknown>): Promise<any> {
    // IPC-PROBE-TIMEOUT-RETRY: one bounded retry, only for allowlisted
    // read-only probes, and only on a TIMEOUT (the freeze symptom) — never on
    // a semantic failure reply and never for a mutating verb (see the
    // allowlist's safety note). A relayed probe (mesh_relay_command wrapping
    // get_status_metadata) is intentionally NOT retried here: its 120s budget
    // already dwarfs the observed freeze windows.
    const maxRetries = isRetryableProbeCommand(type, args) ? resolveProbeRetryMax() : 0;
    const connectBudgetMs = resolveConnectRetryBudgetMs();
    const connectStartedAt = Date.now();
    let connectAttempt = 0;
    for (let attempt = 0; ; ) {
      try {
        return await this.sendIpcCommandOnce(type, args);
      } catch (e: any) {
        if (e?.ipcNotSent) {
          const remainingMs = connectBudgetMs - (Date.now() - connectStartedAt);
          if (remainingMs <= 0) {
            throw new Error(`${e.message} (daemon IPC unreachable; gave up after the ${connectBudgetMs}ms reconnect budget, ${connectAttempt} retries)`);
          }
          const waitMs = Math.min(
            resolveConnectRetryBaseMs() * 2 ** connectAttempt,
            IPC_CONNECT_RETRY_MAX_BACKOFF_MS,
            remainingMs,
          );
          connectAttempt += 1;
          console.error(`[ipc] daemon IPC unreachable for '${type}'; command not sent, retrying (${connectAttempt}) in ${waitMs}ms (reconnect budget ${connectBudgetMs}ms)`);
          await new Promise(resolve => setTimeout(resolve, waitMs));
          continue;
        }
        if (!e?.ipcTimeout || attempt >= maxRetries) throw e;
        attempt += 1;
        const backoffMs = resolveProbeRetryBackoffMs();
        console.error(`[ipc] probe command '${type}' timed out; retrying (${attempt}/${maxRetries}) in ${backoffMs}ms — read-only command, safe to re-send`);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      }
    }
  }

  private sendIpcCommandOnce(type: string, args: Record<string, unknown>): Promise<any> {
    const WebSocketCtor = globalThis.WebSocket;
    if (!WebSocketCtor) {
      return Promise.reject(new Error('WebSocket is not available in this Node runtime; Node 20+ is required for daemon IPC mode'));
    }

    const requestId = buildRequestId();
    const nestedCommand = typeof args?.command === 'string' ? args.command : '';
    const timeoutMs = getTimeoutMs(type, nestedCommand);
    const targetDaemonId = typeof args?.targetDaemonId === 'string' ? args.targetDaemonId : '';

    const diagnosticParts = [
      `command='${type}'`,
      ...(nestedCommand ? [`relayedCommand='${nestedCommand}'`] : []),
      ...(targetDaemonId ? [`targetDaemonId='${targetDaemonId.slice(0, 12)}'`] : []),
      ...(typeof args?.nodeId === 'string' ? [`nodeId='${args.nodeId}'`] : []),
      ...(typeof args?.workspace === 'string' ? [`workspace='${args.workspace}'`] : []),
    ];

    const url = `ws://127.0.0.1:${this.port}${this.path}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = (val: any) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      let conn: PooledConnection;
      try {
        conn = getOrCreateConnection(WebSocketCtor as typeof WebSocket, url);
      } catch (e: any) {
        return settleReject(new Error(`Failed to create IPC connection: ${e?.message || e}`));
      }

      const sentAt = Date.now();
      const timer = setTimeout(() => {
        const pendingCountBeforeRemoval = conn.pending.size;
        conn.pending.delete(requestId);
        const queueIdx = conn.commandQueue.findIndex(item => item.requestId === requestId);
        if (queueIdx !== -1) {
          conn.commandQueue.splice(queueIdx, 1);
        }
        const elapsedMs = Date.now() - sentAt;
        const error = new Error(`Daemon IPC ${diagnosticParts.join(' ')} timed out after ${Math.round(timeoutMs / 1000)}s (requestId=${requestId})`);
        // Tagged so the retry loop in sendIpcCommand can tell a TIMEOUT (the
        // freeze symptom, retryable for read-only probes) apart from a
        // semantic failure reply or a connection error (neither retried), and
        // downstream error classifiers can distinguish local IPC commands from
        // relayed P2P commands without substring-matching workspace paths.
        (error as any).ipcTimeout = true;
        (error as any).ipcCommand = type;
        if (nestedCommand) (error as any).ipcRelayedCommand = nestedCommand;
        if (targetDaemonId) (error as any).ipcTargetDaemonId = targetDaemonId;
        // UTC ISO timestamp + requestId make this correlatable against the
        // daemon's own local-ipc-server response-write log by requestId, even
        // across separate log files/clocks. pendingCountBeforeRemoval helps
        // distinguish "this one command stalled" from "the whole connection is
        // backed up" (many requests timing out around the same moment).
        console.error(`[ipc] timeout: command='${type}' requestId=${requestId} elapsedMs=${elapsedMs} pendingBeforeRemoval=${pendingCountBeforeRemoval} ts=${new Date().toISOString()}`);
        pruneTimedOutRequests(Date.now());
        trackTimedOutRequest(requestId, type);
        settleReject(error);
      }, timeoutMs);

      const pendingReq: PendingRequest = { resolve: settleResolve, reject: settleReject, timer, command: type, sentAt, frameSent: false };
      conn.pending.set(requestId, pendingReq);
      conn.lastUsedAt = Date.now();

      const mcpAuth = this.mcpAuth();
      if (conn.ready) {
        pendingReq.frameSent = true;
        conn.ws.send(JSON.stringify({ type: 'ext:command', payload: { command: type, args, requestId, ...(mcpAuth ? { mcpAuth } : {}) } }));
      } else {
        conn.commandQueue.push({ type, args, requestId, ...(mcpAuth ? { mcpAuth } : {}) });
      }
    });
  }
}

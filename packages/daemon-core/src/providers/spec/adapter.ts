/**
 * PTY + terminal-screen adapter for the spec driver.
 *
 * Spawns a PTY, feeds bytes into a TerminalScreen (ghostty-vt when available,
 * xterm fallback otherwise) so a visible-screen snapshot is always available,
 * and exposes a small hook surface for the SpecDriver to consume:
 *
 *   init({ pid })               — PTY spawned
 *   on_pty_data(chunk)          — raw PTY byte chunk received
 *   on_screen_changed(snapshot) — coalesced visible-screen change
 *   on_exit(exitInfo)           — PTY exited (including a session-host tombstone, when available)
 *   tick()                      — periodic tick (if tickIntervalMs > 0)
 */
'use strict';

import { TerminalScreen } from '../../cli-adapters/terminal-screen.js';
import type {
    PtyRuntimeExitInfo,
    PtyRuntimeTransport,
    PtyTransportFactory,
} from '../../cli-adapters/pty-transport.js';
import { DEFAULT_SESSION_HOST_COLS, DEFAULT_SESSION_HOST_ROWS } from '@adhdev/session-host-core';
import { LOG } from '../../logging/logger.js';

export type { PtyTransportFactory };

export interface TerminalAdapterOpts {
    binary: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    /**
     * When true, `env` is already a COMPLETE, sanitized environment (the spawn
     * planner merged + stripped process.env already) and must be passed to the
     * PTY verbatim — NOT overlaid on top of process.env. Overlaying would
     * re-introduce the npm_/PNPM_/parent-session keys the planner explicitly
     * stripped, so the spec path's spawn env would diverge from the legacy
     * path's. Defaults to false (legacy overlay behaviour) for any caller that
     * still passes a partial env.
     */
    envIsComplete?: boolean;
    envOverrides?: Record<string, string>;
    cols?: number;
    rows?: number;
    /** Coalesce screen snapshots: emit on_screen_changed at most this often. */
    screenChangeDebounceMs?: number;
    tickIntervalMs?: number;
    transportFactory?: PtyTransportFactory;
}

export interface TerminalAdapterHandlers {
    init?(info: { pid: number }): void;
    on_pty_data?(chunk: string): void;
    on_screen_changed?(snapshot: string): void;
    on_exit?(info: PtyRuntimeExitInfo): void;
    tick?(): void;
}

export interface PrimeWriteContext {
    source: 'spawn-prime' | 'stall-refocus';
    specTag: string;
}

/**
 * One entry in the PTY input/output event timeline (debug-only). Captured at
 * the single common point every spec@4 provider funnels through — this adapter
 * — so the Spec Debug Snapshot can answer "what input / output preceded a status
 * transition?". Observation only; nothing here feeds the FSM decision.
 */
export interface SpecPtyEvent {
    /** Wall-clock ms. */
    ts: number;
    kind: 'spawn' | 'input' | 'output' | 'resize' | 'cursor' | 'exit';
    /** Human-readable, control-char-escaped, length-capped preview. */
    content: string;
    /** Raw byte length before truncation (output/input only). */
    bytes?: number;
}

const MAX_PTY_EVENTS = 300;
const EVENT_CONTENT_CAP = 240;

/** Escape control characters into a visible form so the timeline is readable
 *  (CR/LF/ESC/tab become \r \n \x1b \t; other C0 controls become \xNN). */
function escapeControl(text: string): string {
    // eslint-disable-next-line no-control-regex
    return String(text).replace(/[\x00-\x1f\x7f]/g, (ch) => {
        const code = ch.charCodeAt(0);
        if (ch === '\r') return '\\r';
        if (ch === '\n') return '\\n';
        if (ch === '\t') return '\\t';
        if (code === 0x1b) return '\\x1b';
        return '\\x' + code.toString(16).padStart(2, '0');
    });
}

function capPreview(text: string): string {
    return text.length > EVENT_CONTENT_CAP ? text.slice(0, EVENT_CONTENT_CAP) + `…(+${text.length - EVENT_CONTENT_CAP})` : text;
}

export class TerminalAdapter {
    private rows: number;
    private cols: number;
    private readonly screenDebounceMs: number;
    private readonly tickIntervalMs: number;
    private factory: PtyTransportFactory | null = null;
    private screen: TerminalScreen;
    private pty: PtyRuntimeTransport | null = null;
    private screenTimer: ReturnType<typeof setTimeout> | null = null;
    private tickTimer: ReturnType<typeof setInterval> | null = null;
    private lastScreen = '';
    private screenVersion = 0;
    private cachedScreen = '';
    private cachedScreenVersion = -1;
    /** Debug-only ring buffer of PTY input/output/resize/cursor events. */
    private events: SpecPtyEvent[] = [];
    private lastCursorKey = '';
    private spawnedAtMs = 0;

    constructor(
        private readonly opts: TerminalAdapterOpts,
        private readonly handlers: TerminalAdapterHandlers,
    ) {
        this.cols = opts.cols ?? DEFAULT_SESSION_HOST_COLS;
        this.rows = opts.rows ?? DEFAULT_SESSION_HOST_ROWS;
        this.screenDebounceMs = opts.screenChangeDebounceMs ?? 80;
        this.tickIntervalMs = opts.tickIntervalMs ?? 0;
        // NodePtyTransportFactory resolution is deferred to start(): with the
        // legacy adapter gone, instance-level tests construct the REAL
        // SpecCliAdapter (and thus this TerminalAdapter) without ever
        // spawning — a constructor-time require of node-pty made every such
        // test pay for (and possibly fail on) the native module.
        if (opts.transportFactory) this.factory = opts.transportFactory;
        this.screen = new TerminalScreen(this.rows, this.cols);
    }

    start(): void {
        if (!this.factory) {
            const { NodePtyTransportFactory } = require('../../cli-adapters/pty-transport.js');
            this.factory = new NodePtyTransportFactory();
        }
        const env = this.opts.envIsComplete
            ? ((this.opts.env ?? {}) as Record<string, string>)
            : ({ ...process.env, ...(this.opts.env ?? {}) } as Record<string, string>);
        const factory = this.factory!;
        this.pty = factory.spawn(this.opts.binary, this.opts.args ?? [], {
            cwd: this.opts.cwd ?? process.cwd(),
            env,
            envOverrides: this.opts.envOverrides ?? (this.opts.envIsComplete ? undefined : this.opts.env),
            cols: this.cols,
            rows: this.rows,
        });
        this.spawnedAtMs = Date.now();
        this.recordEvent('spawn', `${this.opts.binary} (${this.cols}x${this.rows})`);
        this.handlers.init?.({ pid: this.pty.pid });
        this.pty.onData((chunk) => this.onChunk(chunk));
        this.pty.onExit((info) => {
            this.stopTimers();
            const exitCode = typeof info.exitCode === 'number' ? info.exitCode : null;
            const signal = typeof info.signal === 'number' ? info.signal : null;
            this.recordEvent(
                'exit',
                `exitCode=${exitCode === null ? 'unknown' : exitCode}${signal ? ` signal=${signal}` : ''}`,
            );
            if (this.cachedScreenVersion !== this.screenVersion) {
                try { this.computeScreen(); } catch { /* ignore */ }
            }
            // Preserve the authoritative session-host tombstone all the way to
            // SpecCliAdapter. Collapsing null to 0 or narrowing this to only an
            // exit code reopens the mesh ledger blind spot for external deaths.
            this.handlers.on_exit?.({ ...info, exitCode, signal });
            this.pty = null;
        });
        if (this.tickIntervalMs > 0) {
            this.tickTimer = setInterval(() => this.handlers.tick?.(), this.tickIntervalMs);
        }
    }

    getPid(): number | undefined {
        return this.pty?.pid;
    }

    waitForReady(): Promise<void> {
        return this.pty?.ready ?? Promise.resolve();
    }

    waitForInitialAttach(): Promise<void> {
        return this.pty?.initialAttachReady ?? this.pty?.ready ?? Promise.resolve();
    }

    resize(cols: number, rows: number): void {
        this.cols = cols; this.rows = rows;
        this.recordEvent('resize', `${cols}x${rows}`);
        this.pty?.resize(cols, rows);
        this.screen.resize(rows, cols);
        this.screenVersion += 1;
    }

    snapshot(): string {
        if (this.cachedScreenVersion === this.screenVersion) {
            return this.cachedScreen;
        }
        return this.pty !== null ? this.computeScreen() : (this.lastScreen || this.computeScreen());
    }

    /**
     * Full-buffer snapshot including scrollback history. Unlike snapshot()
     * (visible viewport only), this survives a tall prompt whose top has
     * scrolled off-screen — used for content-pattern extraction (modal
     * buttons / approval anchors), NOT for cursor-relative conditions.
     */
    snapshotWithScrollback(): string {
        return this.screen.getTextWithScrollback();
    }

    getCursorPosition(): { row: number; col: number } {
        const pos = this.screen.getCursorPosition();
        return { row: pos.row, col: pos.col };
    }

    /** SUBMIT-UNCONFIRMED-RECLAIM: every write into the PTY, from any caller
     *  (the one choke point), so the send engine can tell its own from others. */
    private writeCount = 0;
    getWriteCount(): number { return this.writeCount; }

    /** SUBMIT-UNCONFIRMED-RECLAIM: called synchronously after each output chunk
     *  reached the screen (before any debounce), so a reader sees every frame. */
    private readonly screenWriteListeners = new Set<() => void>();
    onScreenWrite(listener: () => void): () => void {
        this.screenWriteListeners.add(listener);
        return () => { this.screenWriteListeners.delete(listener); };
    }

    /** SUBMIT-UNCONFIRMED-RECLAIM: could anyone but this daemon type into the
     *  PTY? false only for a transport no one else can reach, or a hosted
     *  session with no other writable client attached; unknown counts as yes. */
    otherWritersPossible(): boolean {
        const pty = this.pty;
        if (!pty) return true;
        if (typeof pty.otherWritableClients !== 'function') return false;
        try { return pty.otherWritableClients() !== false; } catch { return true; }
    }

    /** SUBMIT-UNCONFIRMED-RECLAIM: a key for the session host's account of
     *  input by others (PtyRuntimeTransport.inputProvenance). Equal keys at two
     *  moments = no foreign input, ownership move or lost announcement between
     *  them. Null when unknown: an older host, announcements still in flight,
     *  no PTY — and a transport with no session host at all (a raw node-pty
     *  fallback): nothing authoritative accounts for its input (review R7-1),
     *  so recovery never runs there. */
    inputProvenanceKey(): string | null {
        const pty = this.pty;
        if (!pty || typeof pty.inputProvenance !== 'function') return null;
        try {
            const p = pty.inputProvenance();
            return p && p.complete ? `${p.foreign}:${p.ownerAway}:${p.gaps}` : null;
        } catch { return null; }
    }

    /** SUBMIT-UNCONFIRMED-RECLAIM: a write the session host performs only if
     *  no input reached the runtime since the transport's accounted point
     *  (PtyRuntimeTransport.writeIfInputUnchanged). Counted like every write.
     *  Resolves false when refused, or on a transport without it (raw pty). */
    writeIfInputUnchanged(text: string): Promise<boolean> {
        const pty = this.pty;
        if (!pty || typeof pty.writeIfInputUnchanged !== 'function') return Promise.resolve(false);
        this.writeCount += 1;
        this.recordEvent('input', capPreview(escapeControl(text)), text.length);
        try { return Promise.resolve(pty.writeIfInputUnchanged(text)).then((ok) => ok === true, () => false); } catch { return Promise.resolve(false); }
    }

    /** The cursor's row read exactly from the native viewport — null when the
     *  terminal cannot read it exactly (see TerminalViewportBackend.getCursorRow). */
    getCursorRow(): { row: number; col: number; left: string; right: string } | null {
        return this.screen.getCursorRow();
    }

    /** Every active row while the CLI hides the terminal cursor, else null (drawn-cursor composers). */
    getRowsIfCursorHidden(): { row: number; text: string }[] | null {
        return this.screen.getRowsIfCursorHidden();
    }

    /** Current terminal geometry (columns × rows). Tracked here rather than
     *  read off the screen buffer so a resize is reflected immediately, before
     *  the next repaint. Consumed by the mesh_read_terminal viewport read. */
    getScreenSize(): { cols: number; rows: number } {
        return { cols: this.cols, rows: this.rows };
    }

    /** True while a runtime transport is attached — false before start() and
     *  after exit/kill/detach. The FSM driver gates state evaluation on this:
     *  with no PTY the screen is frozen forever, so any transition a timer or
     *  an on-demand refresh could fire is time-synthesized from a stale frame
     *  (the DEAD-PTY-APPROVAL-WEDGE defect), never a real screen change. */
    hasActivePty(): boolean {
        return this.pty !== null;
    }

    send_keys(text: string, primeContext?: PrimeWriteContext): boolean | void | Promise<boolean | void> {
        this.writeCount += 1;
        this.recordEvent('input', capPreview(escapeControl(text)), text.length);
        if (!primeContext) {
            return this.pty?.write(text);
        }
        return this.writeInput(text, primeContext);
    }

    private async writeInput(text: string, primeContext: PrimeWriteContext): Promise<boolean> {
        const bytes = Buffer.byteLength(text, 'utf8');
        const source = primeContext.source;
        const prefix = `[${primeContext.specTag}] `;
        const afterSpawnMs = Math.max(0, Date.now() - this.spawnedAtMs);
        const pty = this.pty;
        if (!pty) {
            LOG.warn('FsmDriver', `${prefix}PTY write skipped source=${source} bytes=${bytes} afterSpawnMs=${afterSpawnMs} outcome=no-active-pty`);
            return false;
        }
        LOG.debug('FsmDriver', `${prefix}PTY write before source=${source} bytes=${bytes} afterSpawnMs=${afterSpawnMs}`);
        try {
            const result = await pty.write(text);
            const completedAfterSpawnMs = Math.max(0, Date.now() - this.spawnedAtMs);
            if (result === false) {
                LOG.warn('FsmDriver', `${prefix}PTY write after source=${source} bytes=${bytes} afterSpawnMs=${completedAfterSpawnMs} outcome=false`);
                return false;
            }
            LOG.debug('FsmDriver', `${prefix}PTY write after source=${source} bytes=${bytes} afterSpawnMs=${completedAfterSpawnMs} outcome=success`);
            return true;
        } catch (error) {
            const completedAfterSpawnMs = Math.max(0, Date.now() - this.spawnedAtMs);
            const message = error instanceof Error ? error.message : String(error);
            LOG.warn('FsmDriver', `${prefix}PTY write after source=${source} bytes=${bytes} afterSpawnMs=${completedAfterSpawnMs} outcome=error error=${message}`);
            return false;
        }
    }

    /** Forward runtime metadata (meshNodeId, workspaceLabel, lifecycle, …) to
     *  the underlying transport so it reaches the session registry. The spec
     *  path previously dropped everything but providerSessionId here, which
     *  left autoLaunch's meshNodeId stamp unbound on the record (see
     *  SESSION-ACCUMULATION-LEAK). No-op when the transport does not support
     *  metadata updates (e.g. plain node-pty). */
    updateMeta(meta: Record<string, unknown>, replace = false): void {
        if (!this.pty || typeof this.pty.updateMeta !== 'function') return;
        this.pty.updateMeta(meta, replace);
    }

    getMetadata(): import('../../cli-adapters/pty-transport.js').PtyRuntimeMetadata | null {
        if (!this.pty || typeof this.pty.getMetadata !== 'function') return null;
        return this.pty.getMetadata() ?? null;
    }
    verifyMeta(expected: Record<string, unknown>): Promise<boolean> {
        return this.pty?.verifyMeta?.(expected) ?? Promise.resolve(false);
    }
    stopMeshWriter(target: import('@adhdev/session-host-core').MeshWriterStopTarget): Promise<boolean> {
        return this.pty?.stopMeshWriter?.(target) ?? Promise.resolve(false);
    }

    /** Debug-only: most-recent PTY input/output/resize/cursor events, oldest
     *  first. Pure observation — never consulted by the FSM. */
    getEventTimeline(limit = MAX_PTY_EVENTS): SpecPtyEvent[] {
        const n = Math.max(0, Math.min(limit, this.events.length));
        return this.events.slice(this.events.length - n);
    }

    private recordEvent(kind: SpecPtyEvent['kind'], content: string, bytes?: number): void {
        const ev: SpecPtyEvent = { ts: Date.now(), kind, content };
        if (typeof bytes === 'number') ev.bytes = bytes;
        this.events.push(ev);
        if (this.events.length > MAX_PTY_EVENTS) this.events.splice(0, this.events.length - MAX_PTY_EVENTS);
    }

    kill(): void {
        this.stopTimers();
        if (this.cachedScreenVersion !== this.screenVersion) {
            try { this.computeScreen(); } catch { /* ignore */ }
        }
        try { this.pty?.kill(); } catch { /* ignore */ }
        this.pty = null;
        this.screen.dispose();
    }

    /** Let go of the runtime WITHOUT ending it — a session-host runtime keeps
     *  running and the next daemon boot re-attaches it (restoreHostedSessions).
     *  A transport that cannot detach (a direct node-pty child dies with us
     *  anyway) is killed, as before. */
    detach(): void {
        this.stopTimers();
        if (this.cachedScreenVersion !== this.screenVersion) {
            try { this.computeScreen(); } catch { /* ignore */ }
        }
        try {
            if (typeof this.pty?.detach === 'function') this.pty.detach();
            else this.pty?.kill();
        } catch { /* ignore */ }
        this.pty = null;
        this.screen.dispose();
    }

    private onChunk(chunk: string): void {
        this.recordEvent('output', capPreview(escapeControl(chunk)), chunk.length);
        // C6 ordering fix (wiring-unification): the screen MUST see this chunk
        // before `on_pty_data` fires. `on_pty_data` is where the FSM's own
        // pty_data handling lives (`cli-adapter.ts`'s `handleEvent('pty_data')`,
        // via `fsm-driver.ts`'s `on_pty_data` wiring), which calls
        // `maybeCaptureClaudeTuiPrompt()`/`maybeUpgradeClaudeTuiMultiSelect()` —
        // both read the adapter's screen snapshot (`driver.snapshot()` ->
        // `adapter.snapshot()` -> `this.lastScreen || this.computeScreen()`).
        // With the OLD order (handler before write), a snapshot taken
        // synchronously inside `on_pty_data` saw the screen from BEFORE this
        // chunk — a real ordering defect, not a refactor nicety, since prompt
        // detection could miss content that just arrived on the same tick.
        // `screen.write` is synchronous (ghostty-vt / xterm fallback), so this
        // flip has no behavioural cost beyond making `on_pty_data` observers
        // see up-to-date screen state.
        //
        // RawTail hook point (C6): a `RawTail` instance (owned by
        // `SpecCliAdapter`, `src/providers/spec/raw-tail.ts`) is appended to
        // in the SAME place `on_pty_data` fires downstream (`cli-adapter.ts`'s
        // `handleEvent('pty_data')`, not in this generic adapter, which has no
        // session/cliType context) — after this reordering, that append also
        // happens after the screen already reflects the chunk, so a
        // `rawTailSeq` recorded alongside evidence built from `on_pty_data`
        // is guaranteed to correspond to a screen state that includes it.
        this.screen.write(chunk);
        this.screenVersion += 1;
        for (const listener of this.screenWriteListeners) { try { listener(); } catch { /* observer side */ } }
        try { this.handlers.on_pty_data?.(chunk); } catch { /* user side */ }
        // Coalesce snapshot emission — rapid bursts shouldn't fire 200x.
        if (this.screenTimer) return;
        this.screenTimer = setTimeout(() => {
            this.screenTimer = null;
            const snap = this.snapshot();
            // Record cursor movement at the (debounced) screen-change boundary
            // rather than per output chunk, so the timeline isn't flooded.
            const cur = this.screen.getCursorPosition();
            const curKey = `${cur.row},${cur.col}`;
            if (curKey !== this.lastCursorKey) {
                this.lastCursorKey = curKey;
                this.recordEvent('cursor', `(${cur.row},${cur.col})`);
            }
            if (snap === this.lastScreen) return;
            this.lastScreen = snap;
            try { this.handlers.on_screen_changed?.(snap); } catch { /* user side */ }
        }, this.screenDebounceMs);
    }

    private computeScreen(): string {
        const text = this.screen.getText();
        this.cachedScreen = text;
        this.cachedScreenVersion = this.screenVersion;
        return text;
    }

    private stopTimers(): void {
        if (this.screenTimer) { clearTimeout(this.screenTimer); this.screenTimer = null; }
        if (this.tickTimer)   { clearInterval(this.tickTimer); this.tickTimer = null; }
    }
}

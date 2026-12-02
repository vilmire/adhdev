/**
 * MCP-server <-> daemon version skew (2026-12-02 incident).
 *
 * A coordinator CLI session spawns its ADHDev MCP server once, at session start, and keeps it for
 * the whole session. After the fleet daemons were upgraded rc.6 -> rc.7 that process kept serving
 * the rc.6 tool schemas, so new arguments were rejected as "Unknown parameter(s)" and nothing told
 * the coordinator (or the owner) that its tools were outdated; only a session restart fixed it.
 *
 * ★How the "MCP build" is known without embedding a version: this bundle is vendored verbatim and
 * guarded by a byte-drift gate, so it can NOT carry the release version (see MCP_SERVER_VERSION in
 * server.ts). The vendored bundle is, however, always the daemon's own build, so the daemon version
 * this process FIRST saw (the `daemonVersion` of the IPC `daemon:welcome`, which both the cloud and
 * the standalone IPC servers send on every connect) IS the build its tool schemas belong to. Every
 * later welcome (a new connection after a daemon restart) is the daemon's CURRENT version. Skew =
 * the two differ. Local (HTTP) transport has no welcome, so it never reports skew.
 *
 * Reported skew is content-free: two version strings and a boolean.
 */

export interface DaemonSkewState {
  outdated: boolean;
  /** Daemon version this MCP process started under (its tool schemas' build). */
  mcpBuild: string | null;
  /** Daemon version most recently observed. */
  daemonBuild: string | null;
}

/** Every Nth skewed tool result carries the visible one-line notice (the first always does). */
export const SKEW_NOTICE_EVERY_N_CALLS = 10;

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

function cleanVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().replace(/^v/, '');
  return VERSION_RE.test(v) ? v : null;
}

export class DaemonSkewTracker {
  private baseline: string | null = null;
  private current: string | null = null;
  private skewedCalls = 0;

  /** Feed the `daemonVersion` of a `daemon:welcome` payload. Unparseable values are ignored. */
  observeDaemonVersion(value: unknown): void {
    const v = cleanVersion(value);
    if (!v) return;
    if (this.baseline === null) this.baseline = v;
    this.current = v;
  }

  state(): DaemonSkewState {
    return {
      outdated: this.baseline !== null && this.current !== null && this.baseline !== this.current,
      mcpBuild: this.baseline,
      daemonBuild: this.current,
    };
  }

  /** The build this process started under, for the daemon-side per-session record. */
  startedUnder(): string | null { return this.baseline; }

  /** Count one skewed call; true when this one should carry the visible notice (1st, 11th, 21st…). */
  private takeNoticeSlot(): boolean {
    const n = this.skewedCalls++;
    return n % SKEW_NOTICE_EVERY_N_CALLS === 0;
  }

  /**
   * Annotate one tool result. Equal versions (or no observation) return the result untouched.
   * On skew: `_meta.adhdev.mcpOutdated` on every result; the visible one-line notice on the first
   * and then every Nth; an "Unknown parameter(s)" rejection always names the skew as the likely cause.
   */
  annotate<R extends { content?: Array<{ type: string; text?: string }>; isError?: boolean; _meta?: Record<string, unknown> }>(result: R): R {
    const s = this.state();
    if (!s.outdated || !result || typeof result !== 'object') return result;
    const content = Array.isArray(result.content) ? [...result.content] : [];
    const firstText = content.find(c => c?.type === 'text' && typeof c.text === 'string');
    const unknownParam = result.isError === true && typeof firstText?.text === 'string' && /^Unknown parameter\(s\) for /.test(firstText.text);
    const notice = this.takeNoticeSlot() || unknownParam;
    if (notice) {
      content.push({ type: 'text', text: unknownParam ? skewUnknownParamText(s) : skewNoticeText(s) });
    }
    return {
      ...result,
      content,
      _meta: { ...(result._meta ?? {}), adhdev: { ...((result._meta?.adhdev as object) ?? {}), mcpOutdated: { mcpBuild: s.mcpBuild, daemonBuild: s.daemonBuild } } },
    };
  }

  /** Test seam. */
  reset(): void { this.baseline = null; this.current = null; this.skewedCalls = 0; }
}

export function skewNoticeText(s: DaemonSkewState): string {
  return `\n\n[ADHDev MCP tools are from ${s.mcpBuild}, the daemon is ${s.daemonBuild}: new tools/arguments are unavailable until this session restarts. `
    + 'Ask the owner to restart this session (assistant: session_control restart).]';
}

export function skewUnknownParamText(s: DaemonSkewState): string {
  return `\n\nThis rejection is most likely version skew, not a typo: this session's MCP tools are from ${s.mcpBuild} but the daemon is now ${s.daemonBuild}, `
    + 'so a parameter added by the newer daemon is unknown here. It will not work until this session restarts. '
    + 'Ask the owner to restart this session (assistant: session_control restart).';
}

/** The one tracker of this process, fed by the IPC transport. */
export const daemonSkew = new DaemonSkewTracker();

type ToolResultLike = { content?: Array<{ type: string; text?: string }>; isError?: boolean; _meta?: Record<string, unknown> };

/** Wrap a CallTool handler so every result is skew-annotated. A handler that throws is left alone. */
export function withDaemonSkewNotice<A extends unknown[], R extends ToolResultLike>(
  handler: (...args: A) => Promise<R>,
  tracker: DaemonSkewTracker = daemonSkew,
): (...args: A) => Promise<R> {
  return async (...args: A) => tracker.annotate(await handler(...args));
}

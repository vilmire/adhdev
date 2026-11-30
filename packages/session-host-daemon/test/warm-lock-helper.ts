import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * Run a freshly compiled instance-lock helper once before a test measures it. macOS scans a new binary on its
 * first exec (seconds on a loaded host), which ate the production 3 s lock deadline and failed the first
 * lease start in a file (native_host_lock_timeout, train gate 2026-11-30). The warm run takes and releases a
 * scratch lock: the helper prints LOCKED, then exits when stdin closes.
 */
export function warmLockHelper(helperPath: string, scratchDir: string): void {
  const r = spawnSync(helperPath, [join(scratchDir, 'warm.lock')], { input: '', encoding: 'utf8', timeout: 60_000, windowsHide: true });
  if (r.error) throw r.error;
  if (r.stdout !== 'LOCKED\n') throw new Error(`lock helper warm-up failed: ${JSON.stringify(r.stdout)} (exit ${r.status})`);
}

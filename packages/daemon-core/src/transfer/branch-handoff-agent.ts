/**
 * Agent-facing branch handoff verbs (see branch-handoff.ts): `handoff` creates the bundles on the machine that
 * holds the node and requests a transfer of them marked kind `branch_handoff` (the owner must approve it on the
 * dashboard: never auto/standing approval; the opt-ins and every limit of the transfer path apply); `handoff_result` reads what the TARGET machine
 * imported. Nothing here approves a transfer.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getConfigDir } from '../config/config.js';
import { LOG } from '../logging/logger.js';
import { findWorkspace } from './workspace-lookup.js';
import { bad, requestLocal, str, type AgentCaller, type R } from './agent-core.js';
import {
  HANDOFF_FOLDER_PREFIX, HANDOFF_STAGE_PREFIX, createHandoffBundles, handoffResultsDir, handoffStagingRoot,
  importHandoffFolder, removeHandoffStage, removeReceivedHandoffFolder, sweepHandoffStaging,
} from './branch-handoff.js';
import { TRANSFER_KIND_BRANCH_HANDOFF } from './manifest.js';
import type { ProjectTransferEngine } from './engine.js';
import type { TransferRecord } from './store.js';

const TRANSFER_ID = /^[0-9a-f]{32}$/;

/** Source side: bundle the node's committed work and request the transfer. */
export async function handoffLocal(
  engine: ProjectTransferEngine, caller: AgentCaller, a: Record<string, unknown>, allowedSourceWorkspaceIds: ReadonlySet<string> | null,
  configDir: string = getConfigDir(),
): Promise<R> {
  const toDaemonId = str(a.toDaemonId);
  if (!toDaemonId) return bad('INVALID_TARGET', 'toDaemonId is required');
  const from = findWorkspace(str(a.fromWorkspace), engine.selfId());
  if (!from || !allowedSourceWorkspaceIds?.has(from.id)) return bad('WORKSPACE_NOT_IN_SCOPE', 'fromWorkspace is not a workspace of this project on that machine (use its workspace id or label)');
  sweepHandoffStaging(configDir);
  const hex = randomBytes(16).toString('hex');
  const stageDir = path.join(handoffStagingRoot(configDir), hex);
  const made = await createHandoffBundles({ repoPath: from.path, stageDir, fromNodeId: str(a.fromNodeId), branch: str(a.branch), base: str(a.base) });
  if (!made.ok) { try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ } return bad(made.code, made.error); }
  const stageId = `${HANDOFF_STAGE_PREFIX}${hex}`;
  const res = await requestLocal(engine, caller, {
    fromWorkspace: stageId, selected: made.files, toDaemonId, toWorkspace: a.toWorkspace,
    targetMode: 'new_folder', finalName: `${HANDOFF_FOLDER_PREFIX}${hex.slice(0, 12)}`,
  }, new Set([stageId]), { handoff: made.info });
  if (res.success !== true) { removeHandoffStage(configDir, stageId); return res; }
  if (Number(res.excluded ?? 0) > 0) {
    // A secret-looking name/content in a bundle (practically impossible): refuse rather than send a partial handoff.
    if (typeof res.transferId === 'string') await engine.cancel(res.transferId);
    removeHandoffStage(configDir, stageId);
    return bad('HANDOFF_EXCLUDED', 'the transfer guard excluded part of the handoff bundles; nothing was sent');
  }
  return {
    ...res,
    handoff: {
      branch: made.manifest.branch, fromNodeId: made.manifest.fromNodeId, totalBytes: made.totalBytes,
      repos: made.manifest.bundles.map((b) => ({ path: b.path, commits: b.commits, tip: b.tip })),
      skipped: made.manifest.skipped,
      importRef: `refs/handoff/${made.manifest.fromNodeId}/${made.manifest.branch}`,
      changedPaths: made.info.changedPathsTotal,
      next: 'After the transfer completes the target imports it automatically; read the outcome with action "handoff_result" and the transfer id.',
    },
  };
}

interface StoredResult { transferId: string; status: 'imported' | 'failed'; at: number; refs?: unknown; skipped?: unknown; code?: string; error?: string }

/** What the target imported for `transferId` (reply fields are re-projected: ids, ref names and shas only). */
export function handoffResultLocal(transferId: string, configDir: string = getConfigDir()): R {
  if (!TRANSFER_ID.test(transferId)) return bad('NOT_FOUND', 'unknown handoff');
  let raw: StoredResult;
  try { raw = JSON.parse(fs.readFileSync(path.join(handoffResultsDir(configDir), `${transferId}.json`), 'utf8')); }
  catch { return { success: true, status: 'pending', note: 'nothing imported on this machine for that transfer yet (not approved/finished, or this is not the target machine)' }; }
  const refs = Array.isArray(raw.refs) ? raw.refs.slice(0, 101).map((r: any) => ({ repo: String(r?.repo ?? '').slice(0, 200), ref: String(r?.ref ?? '').slice(0, 300), sha: String(r?.sha ?? '').slice(0, 64) })) : undefined;
  const skipped = Array.isArray(raw.skipped) ? raw.skipped.slice(0, 100).map((s: any) => ({ path: String(s?.path ?? '').slice(0, 120), reason: String(s?.reason ?? '').slice(0, 80) })) : undefined;
  return {
    success: true, status: raw.status === 'imported' ? 'imported' : 'failed', at: Number(raw.at) || 0,
    ...(refs ? { refs } : {}), ...(skipped ? { skipped } : {}),
    ...(raw.code ? { code: String(raw.code).slice(0, 60) } : {}), ...(raw.error ? { error: String(raw.error).slice(0, 400) } : {}),
  };
}

/**
 * Target side: when a handoff folder was published into a workspace, import it into refs/handoff/* and remove
 * the folder. Only a transfer this machine approved (an ordinary completed transfer) ever gets here.
 */
export function installHandoffImporter(engine: ProjectTransferEngine, resolveWorkspace: (id: string) => { path: string } | null, configDir: () => string = getConfigDir): void {
  engine.onTerminal((rec: TransferRecord) => {
    // Only a transfer the handoff request path marked (kind is inside the digest the owner approved on this machine)
    // is imported; a folder that merely has the prefix is an ordinary file transfer and is left alone.
    const h = rec.selection.kind === TRANSFER_KIND_BRANCH_HANDOFF ? rec.selection.handoff : undefined;
    if (rec.role !== 'target' || rec.state !== 'completed' || !h || !rec.publishedName || !rec.publishedName.startsWith(HANDOFF_FOLDER_PREFIX)) return;
    const ws = resolveWorkspace(rec.selection.targetWorkspaceId);
    if (!ws) return;
    const folder = path.join(ws.path, rec.publishedName);
    void (async () => {
      const dir = configDir();
      const outcome = await importHandoffFolder(folder, ws.path, { fromNodeId: h.fromNodeId, branch: h.branch, ranges: h.ranges, handoffId: rec.id }).catch((e): { ok: false; code: string; error: string } => ({ ok: false, code: 'IMPORT_FAILED', error: String((e as Error)?.message ?? e).slice(0, 400) }));
      const stored: StoredResult = outcome.ok
        ? { transferId: rec.id, status: 'imported', at: Date.now(), refs: outcome.refs, skipped: outcome.skipped }
        : { transferId: rec.id, status: 'failed', at: Date.now(), code: outcome.code, error: outcome.error };
      try {
        fs.mkdirSync(handoffResultsDir(dir), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(handoffResultsDir(dir), `${rec.id}.json`), JSON.stringify(stored));
      } catch (e) { LOG.warn('Transfer', `handoff result not stored: ${(e as Error).message}`); }
      // Keep the folder on failure so the owner can look; remove it once the refs exist.
      if (outcome.ok) removeReceivedHandoffFolder(folder, ws.path);
      LOG.info('Transfer', `handoff ${rec.id.slice(0, 8)} ${outcome.ok ? `imported ${outcome.refs.length} repo(s)` : `failed ${outcome.code}`}`);
    })();
  });
}

/** Source side: free the staging folder once the transfer is over. */
export function installHandoffStageCleanup(engine: ProjectTransferEngine, configDir: () => string = getConfigDir): void {
  engine.onTerminal((rec) => {
    if (rec.role === 'source' && rec.selection.sourceWorkspaceId.startsWith(HANDOFF_STAGE_PREFIX)) removeHandoffStage(configDir(), rec.selection.sourceWorkspaceId);
  });
}

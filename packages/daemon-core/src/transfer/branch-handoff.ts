/**
 * Branch handoff: move the COMMITTED result of a node's workspace (root repo + submodule commits) to another
 * machine of the same project without GitHub, over the existing end-to-end encrypted project file transfer.
 *
 * Source side (`createHandoffBundles`): `git bundle` files for `base..tip` of the root repo and, for every
 * submodule whose gitlink moved, one bundle for the new submodule commits. They are staged in
 * `<configDir>/handoff-staging/<id>` (never inside the repo), which the transfer engine can read as a
 * synthetic source workspace `handoff-stage:<id>`.
 *
 * Target side (`importHandoffFolder`): the transfer publishes the staging files as a NEW folder in the target
 * node's workspace; the import verifies every bundle first and then only creates refs
 * `refs/handoff/<fromNodeId>/<branch>` (root and submodules). It never touches the checked-out branch, the
 * index or the working tree, and it removes the received folder afterwards.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execGitStdout } from '../git/git-executor.js';
import { TRANSFER_LIMITS } from './limits.js';
import type { WorkspaceMatch } from './workspace-lookup.js';

export const HANDOFF_STAGE_PREFIX = 'handoff-stage:';
export const HANDOFF_FOLDER_PREFIX = '.adhdev-handoff-';
export const HANDOFF_MANIFEST_FILE = 'handoff.json';
export const HANDOFF_STAGE_MAX_AGE_MS = 24 * 3_600_000;
const STAGE_ID = /^[0-9a-f]{32}$/;
const NODE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const BUNDLE_NAME = /^(root|sub-\d{1,3})\.bundle$/;
const ZERO_SHA = /^0+$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const TMP_REF = 'refs/adhdev-handoff/export';

export type HandoffFailure = { ok: false; code: string; error: string };
const fail = (code: string, error: string): HandoffFailure => ({ ok: false, code, error: error.slice(0, 400) });

export interface HandoffBundleEntry { file: string; path: string; tip: string; base: string | null; commits: number }
export interface HandoffManifest {
  v: 1;
  fromNodeId: string;
  branch: string;
  /** index 0 is the root repo (path "."), then one entry per submodule. */
  bundles: HandoffBundleEntry[];
  skipped: Array<{ path: string; reason: string }>;
}

export const handoffStagingRoot = (configDir: string): string => path.join(configDir, 'handoff-staging');
export const handoffResultsDir = (configDir: string): string => path.join(configDir, 'handoff-results');

/** `handoff-stage:<id>` -> the staging folder, only when it exists (so a stale id never resolves). */
export function resolveHandoffStageById(id: string, configDir: string): WorkspaceMatch | null {
  if (!id.startsWith(HANDOFF_STAGE_PREFIX)) return null;
  const hex = id.slice(HANDOFF_STAGE_PREFIX.length);
  if (!STAGE_ID.test(hex)) return null;
  const dir = path.join(handoffStagingRoot(configDir), hex);
  try { if (!fs.statSync(dir).isDirectory()) return null; } catch { return null; }
  return { id, path: dir, label: 'branch handoff' };
}

/** Remove staging folders nobody finished with (best effort). */
export function sweepHandoffStaging(configDir: string, now = Date.now()): void {
  const root = handoffStagingRoot(configDir);
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names) {
    if (!STAGE_ID.test(n)) continue;
    const p = path.join(root, n);
    try { if (now - fs.statSync(p).mtimeMs > HANDOFF_STAGE_MAX_AGE_MS) fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function removeHandoffStage(configDir: string, stageId: string): void {
  const m = resolveHandoffStageById(stageId, configDir);
  if (m) { try { fs.rmSync(m.path, { recursive: true, force: true }); } catch { /* ignore */ } }
}

async function git(cwd: string, argv: string[]): Promise<string> {
  return execGitStdout(cwd, argv, { timeoutMs: 120_000, maxBuffer: 32 * 1024 * 1024 });
}
async function gitOk(cwd: string, argv: string[]): Promise<string | null> {
  try { return (await git(cwd, argv)).trim(); } catch { return null; }
}
const errText = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return String(x?.stderr || x?.message || e).trim().split('\n').slice(0, 3).join(' | ');
};

/** A ref-name component is safe when git itself accepts it under refs/handoff/. */
async function validRefTail(cwd: string, tail: string): Promise<boolean> {
  if (!tail || tail.length > 200 || tail.startsWith('-') || /[\0\s]/.test(tail)) return false;
  return (await gitOk(cwd, ['check-ref-format', `refs/handoff/${tail}`])) !== null;
}

function safeRelPath(p: string): boolean {
  if (!p || p.includes('\0') || path.isAbsolute(p) || /^[A-Za-z]:/.test(p)) return false;
  return !p.split(/[\\/]/).some((s) => s === '..' || s === '' || s === '.git');
}

async function defaultBase(repo: string, branchRef: string | null): Promise<string | null> {
  const candidates: string[] = [];
  if (branchRef) candidates.push(`${branchRef}@{upstream}`);
  candidates.push('refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master');
  for (const c of candidates) {
    const sha = await gitOk(repo, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`]);
    if (sha && SHA.test(sha)) return sha;
  }
  return null;
}

export interface CreateHandoffInput { repoPath: string; stageDir: string; fromNodeId: string; branch?: string; base?: string }
export type CreateHandoffResult = { ok: true; manifest: HandoffManifest; files: string[]; totalBytes: number } | HandoffFailure;

export async function createHandoffBundles(input: CreateHandoffInput): Promise<CreateHandoffResult> {
  const { repoPath, stageDir } = input;
  const fromNodeId = input.fromNodeId.trim();
  if (!NODE_LABEL.test(fromNodeId)) return fail('INVALID_ARGS', 'from node id is not a plain label');
  if ((await gitOk(repoPath, ['rev-parse', '--show-toplevel'])) === null) return fail('NOT_A_GIT_REPO', 'the source workspace is not a git repository');
  const baseArg = (input.base ?? '').trim();
  const branchArg = (input.branch ?? '').trim();
  if (baseArg.startsWith('-') || branchArg.startsWith('-')) return fail('INVALID_ARGS', 'base/branch must not start with "-"');

  // Tip: the named local branch, or HEAD.
  let tipRef = 'HEAD';
  let branch = branchArg;
  if (branchArg) {
    if (!(await validRefTail(repoPath, branchArg))) return fail('INVALID_ARGS', 'branch is not a valid ref name');
    if ((await gitOk(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchArg}^{commit}`])) === null) return fail('BRANCH_NOT_FOUND', `no local branch ${branchArg} on the source node`);
    tipRef = `refs/heads/${branchArg}`;
  } else {
    branch = (await gitOk(repoPath, ['symbolic-ref', '--short', '-q', 'HEAD'])) ?? '';
    if (branch) tipRef = `refs/heads/${branch}`;
    else branch = `detached-${((await gitOk(repoPath, ['rev-parse', '--short=10', 'HEAD'])) ?? 'head')}`;
    if (!(await validRefTail(repoPath, branch))) return fail('INVALID_ARGS', 'the branch name cannot be used as a handoff ref');
  }
  const tip = await gitOk(repoPath, ['rev-parse', '--verify', '--quiet', `${tipRef}^{commit}`]);
  if (!tip) return fail('BRANCH_NOT_FOUND', 'the source node has no commit to hand off');

  let base: string | null;
  if (baseArg) {
    base = await gitOk(repoPath, ['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`]);
    if (!base) return fail('BASE_NOT_FOUND', `base ${baseArg} does not resolve on the source node`);
  } else {
    base = await defaultBase(repoPath, tipRef === 'HEAD' ? null : tipRef);
    if (!base) return fail('BASE_NOT_FOUND', 'no upstream/origin default branch found on the source node: pass base');
  }
  const rootCount = Number(await gitOk(repoPath, ['rev-list', '--count', `${base}..${tip}`]) ?? '0');
  if (!rootCount) return fail('NOTHING_TO_HANDOFF', 'the branch has no commits beyond base');

  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const bundles: HandoffBundleEntry[] = [];
  const skipped: HandoffManifest['skipped'] = [];
  try {
    try { await git(repoPath, ['bundle', 'create', path.join(stageDir, 'root.bundle'), `${base}..${tipRef}`]); }
    catch (e) { return fail('BUNDLE_FAILED', `git bundle failed: ${errText(e)}`); }
    bundles.push({ file: 'root.bundle', path: '.', tip, base, commits: rootCount });

    // Submodules whose gitlink moved between base and tip.
    const raw = await gitOk(repoPath, ['diff', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=none', base, tip]);
    const toks = (raw ?? '').split('\0');
    for (let i = 0; i + 1 < toks.length; i += 2) {
      const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(toks[i] ?? '');
      const rel = toks[i + 1] ?? '';
      if (!m || m[2] !== '160000' || m[5] === 'D') continue;
      const [, , , oldSha, newSha] = m;
      if (!safeRelPath(rel)) { skipped.push({ path: rel.slice(0, 120), reason: 'unsafe_path' }); continue; }
      if (bundles.length > 100) { skipped.push({ path: rel, reason: 'too_many_submodules' }); continue; }
      const subDir = path.join(repoPath, ...rel.split('/'));
      const top = await gitOk(subDir, ['rev-parse', '--show-toplevel']);
      if (!top || path.resolve(top) !== path.resolve(fs.existsSync(subDir) ? fs.realpathSync(subDir) : subDir)) { skipped.push({ path: rel, reason: 'submodule_not_checked_out' }); continue; }
      if ((await gitOk(subDir, ['cat-file', '-e', `${newSha}^{commit}`])) === null) { skipped.push({ path: rel, reason: 'commit_missing_in_source_submodule' }); continue; }
      const oldKnown = !ZERO_SHA.test(oldSha!) && (await gitOk(subDir, ['cat-file', '-e', `${oldSha}^{commit}`])) !== null;
      const count = Number(await gitOk(subDir, ['rev-list', '--count', oldKnown ? `${oldSha}..${newSha}` : newSha!]) ?? '0');
      if (!count) { skipped.push({ path: rel, reason: 'no_new_commits' }); continue; }
      const file = `sub-${bundles.length - 1}.bundle`;
      try {
        await git(subDir, ['update-ref', TMP_REF, newSha!]);
        await git(subDir, ['bundle', 'create', path.join(stageDir, file), ...(oldKnown ? [`${oldSha}..${TMP_REF}`] : [TMP_REF])]);
      } catch (e) { return fail('BUNDLE_FAILED', `git bundle failed in submodule ${rel}: ${errText(e)}`); }
      finally { await gitOk(subDir, ['update-ref', '-d', TMP_REF]); }
      bundles.push({ file, path: rel, tip: newSha!, base: oldKnown ? oldSha! : null, commits: count });
    }

    // Size limits of the transfer path, checked before anything is offered.
    let totalBytes = 0;
    for (const b of bundles) {
      const size = fs.statSync(path.join(stageDir, b.file)).size;
      if (size > TRANSFER_LIMITS.maxFileBytes) return fail('LIMIT_EXCEEDED', `${b.file} (${size} bytes) is over the per-file transfer limit of ${TRANSFER_LIMITS.maxFileBytes} bytes: pick a newer base`);
      totalBytes += size;
    }
    if (totalBytes > TRANSFER_LIMITS.maxTransferBytes) return fail('LIMIT_EXCEEDED', `the bundles total ${totalBytes} bytes, over the transfer limit of ${TRANSFER_LIMITS.maxTransferBytes} bytes: pick a newer base`);

    const manifest: HandoffManifest = { v: 1, fromNodeId, branch, bundles, skipped };
    fs.writeFileSync(path.join(stageDir, HANDOFF_MANIFEST_FILE), JSON.stringify(manifest));
    return { ok: true, manifest, files: [...bundles.map((b) => b.file), HANDOFF_MANIFEST_FILE], totalBytes };
  } catch (e) {
    return fail('HANDOFF_FAILED', errText(e));
  }
}

export interface ImportedRef { repo: string; ref: string; sha: string }
export type ImportHandoffResult = { ok: true; refs: ImportedRef[]; skipped: Array<{ path: string; reason: string }> } | HandoffFailure;

function validateManifest(raw: unknown): HandoffManifest | null {
  const m = raw as Partial<HandoffManifest> | null;
  if (!m || m.v !== 1 || typeof m.fromNodeId !== 'string' || !NODE_LABEL.test(m.fromNodeId) || typeof m.branch !== 'string' || !m.branch || m.branch.length > 200) return null;
  if (!Array.isArray(m.bundles) || m.bundles.length < 1 || m.bundles.length > 101) return null;
  const seen = new Set<string>();
  for (let i = 0; i < m.bundles.length; i++) {
    const b = m.bundles[i] as HandoffBundleEntry;
    if (!b || typeof b.file !== 'string' || !BUNDLE_NAME.test(b.file) || seen.has(b.file) || typeof b.path !== 'string' || typeof b.tip !== 'string' || !SHA.test(b.tip)) return null;
    if ((i === 0) !== (b.file === 'root.bundle') || (i === 0 && b.path !== '.') || (i > 0 && !safeRelPath(b.path))) return null;
    seen.add(b.file);
  }
  return { v: 1, fromNodeId: m.fromNodeId, branch: m.branch, bundles: m.bundles as HandoffBundleEntry[], skipped: Array.isArray(m.skipped) ? m.skipped.slice(0, 100).map((s) => ({ path: String(s?.path ?? '').slice(0, 120), reason: String(s?.reason ?? '').slice(0, 80) })) : [] };
}

/** Is `dir` a git checkout root of its own (the repo itself or an initialized submodule)? */
async function isCheckoutRoot(dir: string): Promise<boolean> {
  const top = await gitOk(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return false;
  try { return fs.realpathSync(top) === fs.realpathSync(dir); } catch { return false; }
}

/**
 * Import the received handoff folder into refs/handoff/<fromNodeId>/<branch>. Verifies ALL bundles before any
 * ref is written. Only refs are created: HEAD, the checked-out branch, the index and the working tree are untouched.
 */
export async function importHandoffFolder(folder: string, repoPath: string): Promise<ImportHandoffResult> {
  let manifest: HandoffManifest | null = null;
  try {
    const mp = path.join(folder, HANDOFF_MANIFEST_FILE);
    const st = fs.lstatSync(mp);
    if (!st.isFile() || st.size > 256 * 1024) return fail('HANDOFF_INVALID', 'handoff manifest is missing or too large');
    manifest = validateManifest(JSON.parse(fs.readFileSync(mp, 'utf8')));
  } catch { return fail('HANDOFF_INVALID', 'handoff manifest is missing or unreadable'); }
  if (!manifest) return fail('HANDOFF_INVALID', 'handoff manifest is malformed');
  if (!(await isCheckoutRoot(repoPath))) return fail('NOT_A_GIT_REPO', 'the target workspace is not a git repository');
  const refTail = `${manifest.fromNodeId}/${manifest.branch}`;
  if (!(await validRefTail(repoPath, refTail))) return fail('HANDOFF_INVALID', 'handoff branch name is not a valid ref name');
  const ref = `refs/handoff/${refTail}`;
  const skipped = [...manifest.skipped];

  // Resolve every repo and verify every bundle first.
  const plan: Array<{ entry: HandoffBundleEntry; cwd: string; file: string; head: string }> = [];
  for (const entry of manifest.bundles) {
    const file = path.join(folder, entry.file);
    try { const st = fs.lstatSync(file); if (!st.isFile()) throw new Error('not a file'); } catch { return fail('HANDOFF_INVALID', `${entry.file} is missing from the received folder`); }
    let cwd = repoPath;
    if (entry.path !== '.') {
      cwd = path.join(repoPath, ...entry.path.split('/'));
      let inside = false;
      try { inside = path.relative(fs.realpathSync(repoPath), fs.realpathSync(cwd)).startsWith('..') === false; } catch { inside = false; }
      if (!inside || !(await isCheckoutRoot(cwd))) { skipped.push({ path: entry.path, reason: 'submodule_not_initialized_on_target' }); continue; }
    }
    try { await git(cwd, ['bundle', 'verify', file]); }
    catch (e) { return fail('BUNDLE_VERIFY_FAILED', `${entry.file} (${entry.path}) does not verify on this machine (a prerequisite commit is probably missing: fetch the base first): ${errText(e)}`); }
    const heads = (await gitOk(cwd, ['bundle', 'list-heads', file])) ?? '';
    const lines = heads.split('\n').map((l) => l.trim()).filter(Boolean);
    const m = lines.length === 1 ? /^([0-9a-f]{40,64}) (\S+)$/.exec(lines[0]!) : null;
    if (!m || m[1] !== entry.tip) return fail('BUNDLE_VERIFY_FAILED', `${entry.file} does not carry exactly the announced tip`);
    plan.push({ entry, cwd, file, head: m[2]! });
  }

  const refs: ImportedRef[] = [];
  for (const p of plan) {
    try { await git(p.cwd, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', p.file, `+${p.head}:${ref}`]); }
    catch (e) { return fail('IMPORT_FAILED', `fetching ${p.entry.file} failed: ${errText(e)}`); }
    const sha = await gitOk(p.cwd, ['rev-parse', '--verify', '--quiet', ref]);
    if (sha !== p.entry.tip) return fail('IMPORT_FAILED', `${ref} does not point at the announced tip in ${p.entry.path}`);
    refs.push({ repo: p.entry.path, ref, sha });
  }
  return { ok: true, refs, skipped };
}

/** Delete the received folder after a final check that it is a direct child of the workspace and not a link. */
export function removeReceivedHandoffFolder(folder: string, repoPath: string): void {
  try {
    if (!path.basename(folder).startsWith(HANDOFF_FOLDER_PREFIX)) return;
    if (path.dirname(path.resolve(folder)) !== path.resolve(repoPath)) return;
    if (fs.lstatSync(folder).isSymbolicLink()) return;
    fs.rmSync(folder, { recursive: true, force: true });
  } catch { /* ignore */ }
}

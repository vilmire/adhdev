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
import { HANDOFF_FOLDER_PREFIX, HANDOFF_MAX_LISTED_PATHS, type HandoffSelectionInfo } from './manifest.js';
import { matchSecretPath, PRIVATE_KEY_PICKAXE } from './secret-exclusion.js';
import type { WorkspaceMatch } from './workspace-lookup.js';

export { HANDOFF_FOLDER_PREFIX };
export const HANDOFF_STAGE_PREFIX = 'handoff-stage:';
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

/**
 * Every git call of a handoff (creation and import) runs hardened: no hooks, no fsmonitor, no auto
 * maintenance/gc, no implicit bare repositories, no system config, no prompts, fsck on received objects. The
 * repository config of a repo we run in can therefore not turn a plain `git bundle verify`/`fetch` into code execution.
 */
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
export const HARDENED_GIT_CONFIG: readonly string[] = [
  '-c', `core.hooksPath=${NULL_DEVICE}`, '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
  '-c', 'safe.bareRepository=explicit', '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', '-c', 'core.quotepath=false',
];
export const HARDENED_GIT_ENV: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

async function git(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return execGitStdout(cwd, [...HARDENED_GIT_CONFIG, ...argv], { timeoutMs: 120_000, maxBuffer: 32 * 1024 * 1024, env: { ...HARDENED_GIT_ENV, ...env } });
}
async function gitOk(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string | null> {
  try { return (await git(cwd, argv, env)).trim(); } catch { return null; }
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
export type CreateHandoffResult = { ok: true; manifest: HandoffManifest; files: string[]; totalBytes: number; info: HandoffSelectionInfo } | HandoffFailure;

/** Paths touched by `range` (every commit of it, merge commits against each parent, renames as delete+add). */
async function changedPathsOf(cwd: string, range: string[]): Promise<string[] | null> {
  const out = await gitOk(cwd, ['log', '--name-only', '--format=', '-z', '-m', '--no-renames', ...range]);
  if (out === null) return null;
  return out.split('\0').map((p) => p.replace(/^\n+/, '')).filter(Boolean);
}

/** Refuse a range whose history touches a path (or adds key material) the transfer guard would never let through as a file. */
async function secretProblem(cwd: string, label: string, range: string[], paths: string[]): Promise<HandoffFailure | null> {
  const hits = [...new Set(paths.filter((p) => matchSecretPath(p) !== null))];
  if (hits.length) {
    const shown = hits.slice(0, 8).map((p) => `${label}${p}`.slice(0, 80)).join(', ');
    return fail('HANDOFF_SECRET_PATHS', `the commits touch ${hits.length} path(s) the transfer guard excludes (${shown}${hits.length > 8 ? ', ...' : ''}): rewrite the history without them or send other files`);
  }
  const key = await gitOk(cwd, ['log', '-m', '--format=%h', '-G', PRIVATE_KEY_PICKAXE, ...range]);
  if (key) return fail('HANDOFF_SECRET_CONTENT', `a commit in ${label || 'the root repo'} adds private key material (${key.split('\n')[0]}): rewrite the history without it`);
  return null;
}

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

  // History carries every file ever committed in the range, so the transfer guard's secret rules apply to the
  // paths the range touches before anything is bundled.
  const rootPaths = await changedPathsOf(repoPath, [`${base}..${tip}`]);
  if (rootPaths === null) return fail('HANDOFF_FAILED', 'could not list the paths changed by the branch');
  const rootSecret = await secretProblem(repoPath, '', [`${base}..${tip}`], rootPaths);
  if (rootSecret) return rootSecret;
  const allPaths = new Set<string>(rootPaths);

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
      const subRange = oldKnown ? [`${oldSha}..${newSha}`] : [newSha!];
      const subPaths = await changedPathsOf(subDir, subRange);
      if (subPaths === null) return fail('HANDOFF_FAILED', `could not list the paths changed in submodule ${rel}`);
      const subSecret = await secretProblem(subDir, `${rel}/`, subRange, subPaths);
      if (subSecret) return subSecret;
      for (const p of subPaths) allPaths.add(`${rel}/${p}`);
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
    const listed = [...allPaths].sort();
    const info: HandoffSelectionInfo = {
      fromNodeId, branch,
      ranges: bundles.map((b) => ({ path: b.path, base: b.base, tip: b.tip, commits: b.commits })),
      changedPaths: listed.slice(0, HANDOFF_MAX_LISTED_PATHS).map((p) => p.slice(0, 400)), changedPathsTotal: listed.length,
    };
    return { ok: true, manifest, files: [...bundles.map((b) => b.file), HANDOFF_MANIFEST_FILE], totalBytes, info };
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

/** Is `dir` a git checkout root of its own (the repo itself)? */
async function isCheckoutRoot(dir: string): Promise<boolean> {
  const top = await gitOk(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return false;
  try { return fs.realpathSync(top) === fs.realpathSync(dir); } catch { return false; }
}

const isInside = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * The submodules of the TARGET repo (gitlinks in its own index), never anything the received manifest names.
 * Each is returned with the git dir it must use: `.git` has to be a gitfile (not a directory with its own
 * config) pointing under this repo's own `modules` directory. The import then runs with that GIT_DIR, so
 * nothing planted in the working directory (or in the received folder) is ever discovered as a repository.
 */
async function targetSubmodules(repoPath: string, folder: string): Promise<Map<string, { cwd: string; gitDir: string }>> {
  const out = new Map<string, { cwd: string; gitDir: string }>();
  const rootGit = await gitOk(repoPath, ['rev-parse', '--absolute-git-dir']);
  const common = await gitOk(repoPath, ['rev-parse', '--git-common-dir']);
  if (!rootGit) return out;
  let moduleRoots: string[] = [];
  try {
    moduleRoots = [path.join(fs.realpathSync(rootGit), 'modules')];
    if (common) moduleRoots.push(path.join(fs.realpathSync(path.resolve(repoPath, common)), 'modules'));
  } catch { return out; }
  let realFolder = path.resolve(folder);
  try { realFolder = fs.realpathSync(folder); } catch { /* keep the resolved path */ }
  const staged = (await git(repoPath, ['ls-files', '--stage', '-z']).catch(() => '')).split('\0');
  for (const line of staged) {
    const m = /^160000 [0-9a-f]+ \d\t(.+)$/s.exec(line);
    if (!m || !safeRelPath(m[1]!)) continue;
    const rel = m[1]!;
    try {
      const cwd = fs.realpathSync(path.join(repoPath, ...rel.split('/')));
      if (!isInside(fs.realpathSync(repoPath), cwd) || isInside(realFolder, cwd)) continue;
      const dotGit = path.join(cwd, '.git');
      if (!fs.lstatSync(dotGit).isFile()) continue;
      const link = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!link) continue;
      const gitDir = fs.realpathSync(path.resolve(cwd, link[1]!));
      if (!moduleRoots.some((root) => isInside(root, gitDir) && gitDir !== root)) continue;
      out.set(rel, { cwd, gitDir });
    } catch { /* not initialized / not a plain gitfile: not importable */ }
  }
  return out;
}

export interface ExpectedHandoff {
  /** The approved selection's identity of the source node (digest-bound), never the received manifest's. */
  fromNodeId: string;
  branch: string;
  ranges: Array<{ path: string; tip: string }>;
  /** The transfer id: makes a ref name unique when the handoff cannot fast-forward an existing one. */
  handoffId: string;
}

/**
 * Import the received handoff folder into refs/handoff/<fromNodeId>/<branch>. Verifies ALL bundles before any
 * ref is written. Only refs are created: HEAD, the checked-out branch, the index and the working tree are
 * untouched. `expected` comes from the approved transfer selection; the received manifest must agree with it.
 * An existing ref is only moved forward (fast-forward); otherwise the new head lands in
 * `refs/handoff/<fromNodeId>/<branch>-<id>` and the existing ref stays.
 */
export async function importHandoffFolder(folder: string, repoPath: string, expected: ExpectedHandoff): Promise<ImportHandoffResult> {
  let manifest: HandoffManifest | null = null;
  try {
    const mp = path.join(folder, HANDOFF_MANIFEST_FILE);
    const st = fs.lstatSync(mp);
    if (!st.isFile() || st.size > 256 * 1024) return fail('HANDOFF_INVALID', 'handoff manifest is missing or too large');
    manifest = validateManifest(JSON.parse(fs.readFileSync(mp, 'utf8')));
  } catch { return fail('HANDOFF_INVALID', 'handoff manifest is missing or unreadable'); }
  if (!manifest) return fail('HANDOFF_INVALID', 'handoff manifest is malformed');
  if (!NODE_LABEL.test(expected.fromNodeId) || !/^[0-9a-f]{32}$/.test(expected.handoffId)) return fail('HANDOFF_INVALID', 'handoff identity is malformed');
  if (manifest.fromNodeId !== expected.fromNodeId || manifest.branch !== expected.branch) return fail('HANDOFF_INVALID', 'the received manifest does not match the approved transfer');
  const want = new Set(expected.ranges.map((r) => `${r.path}\0${r.tip}`));
  if (manifest.bundles.length !== want.size || manifest.bundles.some((b) => !want.has(`${b.path}\0${b.tip}`))) return fail('HANDOFF_INVALID', 'the received bundles do not match the approved commit ranges');
  if (!(await isCheckoutRoot(repoPath))) return fail('NOT_A_GIT_REPO', 'the target workspace is not a git repository');
  const refTail = `${expected.fromNodeId}/${expected.branch}`;
  if (!(await validRefTail(repoPath, refTail))) return fail('HANDOFF_INVALID', 'handoff branch name is not a valid ref name');
  if (!(await validRefTail(repoPath, `${refTail}-${expected.handoffId.slice(0, 12)}`))) return fail('HANDOFF_INVALID', 'handoff branch name is not a valid ref name');
  const primary = `refs/handoff/${refTail}`;
  const alt = `${primary}-${expected.handoffId.slice(0, 12)}`;
  const skipped = [...manifest.skipped];
  const subs = manifest.bundles.some((b) => b.path !== '.') ? await targetSubmodules(repoPath, folder) : new Map<string, { cwd: string; gitDir: string }>();

  // Resolve every repo and verify every bundle first.
  const plan: Array<{ entry: HandoffBundleEntry; cwd: string; env: NodeJS.ProcessEnv; file: string; head: string }> = [];
  for (const entry of manifest.bundles) {
    const file = path.join(folder, entry.file);
    try { const st = fs.lstatSync(file); if (!st.isFile()) throw new Error('not a file'); } catch { return fail('HANDOFF_INVALID', `${entry.file} is missing from the received folder`); }
    let cwd = repoPath;
    let env: NodeJS.ProcessEnv = {};
    if (entry.path !== '.') {
      const sub = subs.get(entry.path);
      if (!sub) { skipped.push({ path: entry.path, reason: 'submodule_not_initialized_on_target' }); continue; }
      cwd = sub.cwd;
      env = { GIT_DIR: sub.gitDir };
    }
    try { await git(cwd, ['bundle', 'verify', file], env); }
    catch (e) { return fail('BUNDLE_VERIFY_FAILED', `${entry.file} (${entry.path}) does not verify on this machine (a prerequisite commit is probably missing: fetch the base first): ${errText(e)}`); }
    const heads = (await gitOk(cwd, ['bundle', 'list-heads', file], env)) ?? '';
    const lines = heads.split('\n').map((l) => l.trim()).filter(Boolean);
    const m = lines.length === 1 ? /^([0-9a-f]{40,64}) (\S+)$/.exec(lines[0]!) : null;
    if (!m || m[1] !== entry.tip) return fail('BUNDLE_VERIFY_FAILED', `${entry.file} does not carry exactly the announced tip`);
    plan.push({ entry, cwd, env, file, head: m[2]! });
  }

  const refs: ImportedRef[] = [];
  for (const p of plan) {
    const existing = await gitOk(p.cwd, ['rev-parse', '--verify', '--quiet', `${primary}^{commit}`], p.env);
    // Never overwrite: fetch into the primary ref only when it is free, otherwise into the unique ref.
    const dest = existing ? alt : primary;
    try { await git(p.cwd, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', p.file, `${p.head}:${dest}`], p.env); }
    catch (e) { return fail('IMPORT_FAILED', `fetching ${p.entry.file} failed: ${errText(e)}`); }
    let ref = dest;
    let sha = await gitOk(p.cwd, ['rev-parse', '--verify', '--quiet', dest], p.env);
    if (sha !== p.entry.tip) return fail('IMPORT_FAILED', `${dest} does not point at the announced tip in ${p.entry.path}`);
    if (existing && sha === existing) { await gitOk(p.cwd, ['update-ref', '-d', alt], p.env); ref = primary; }
    else if (existing && (await gitOk(p.cwd, ['merge-base', '--is-ancestor', existing, sha], p.env)) !== null) {
      // The earlier handoff of this branch is an ancestor: a plain fast-forward of the primary ref, guarded by its old value.
      if ((await gitOk(p.cwd, ['update-ref', primary, sha, existing], p.env)) !== null) { await gitOk(p.cwd, ['update-ref', '-d', alt], p.env); ref = primary; }
    }
    refs.push({ repo: p.entry.path, ref, sha: sha! });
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

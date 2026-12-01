import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Mutable limits so the size-limit refusal can be exercised without 2 GiB of data.
const limitsHolder = vi.hoisted(() => ({ maxFileBytes: 2 * 1024 ** 3, maxTransferBytes: 5 * 1024 ** 3 }));
vi.mock('../../src/transfer/limits.js', async (orig) => {
  const actual = await orig<typeof import('../../src/transfer/limits.js')>();
  const live = { ...actual.TRANSFER_LIMITS } as Record<string, number>;
  Object.defineProperty(live, 'maxFileBytes', { get: () => limitsHolder.maxFileBytes, enumerable: true });
  Object.defineProperty(live, 'maxTransferBytes', { get: () => limitsHolder.maxTransferBytes, enumerable: true });
  return { ...actual, TRANSFER_LIMITS: live };
});

import {
  HANDOFF_FOLDER_PREFIX, HANDOFF_STAGE_PREFIX, createHandoffBundles, importHandoffFolder, resolveHandoffStageById, sweepHandoffStaging,
} from '../../src/transfer/branch-handoff.js';
import { handoffLocal, handoffResultLocal, installHandoffImporter } from '../../src/transfer/branch-handoff-agent.js';
import { findWorkspace } from '../../src/transfer/workspace-lookup.js';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const HID = 'a1'.repeat(16);
/** What the approved transfer selection would carry for a created handoff. */
const expectFor = (made: any, over: Record<string, unknown> = {}) => ({ fromNodeId: made.manifest.fromNodeId, branch: made.manifest.branch, ranges: made.info.ranges, handoffId: HID, ...over });
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

let tmp: string;
let src: string;     // source node workspace (branch feat: 2 root commits + 1 submodule commit)
let tgt: string;     // target node workspace (has the base)
let cfg: string;     // daemon config dir

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  const subOrigin = path.join(tmp, 'sub-origin');
  fs.mkdirSync(subOrigin); git(subOrigin, 'init', '-q'); write(path.join(subOrigin, 'lib.txt'), 'v1\n'); git(subOrigin, 'add', '.'); git(subOrigin, 'commit', '-qm', 'sub v1');
  src = path.join(tmp, 'src');
  fs.mkdirSync(src); git(src, 'init', '-q'); write(path.join(src, 'a.txt'), 'base\n'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'base');
  git(src, 'submodule', 'add', '-q', subOrigin, 'libs/sub'); git(src, 'commit', '-qm', 'add submodule');
  tgt = path.join(tmp, 'tgt');
  git(tmp, 'clone', '-q', '-b', 'main', '--recurse-submodules', src, tgt);
  git(src, 'switch', '-qc', 'feat');
  write(path.join(src, 'a.txt'), 'base\nfeat1\n'); git(src, 'commit', '-qam', 'feat 1');
  write(path.join(src, 'libs/sub/lib.txt'), 'v2\n'); git(path.join(src, 'libs/sub'), 'commit', '-qam', 'sub v2');
  git(src, 'add', 'libs/sub'); git(src, 'commit', '-qm', 'bump sub');
  cfg = path.join(tmp, 'cfg'); fs.mkdirSync(cfg);
});
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('createHandoffBundles', () => {
  it('bundles exactly base..tip for the root and the moved submodule, outside the repo', async () => {
    const stage = path.join(cfg, 'handoff-staging', 'a'.repeat(32));
    const base = git(src, 'rev-parse', 'main');
    const out = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.manifest.branch).toBe('feat');
    expect(out.manifest.bundles.map((b) => [b.file, b.path, b.commits])).toEqual([['root.bundle', '.', 2], ['sub-0.bundle', 'libs/sub', 1]]);
    expect(out.manifest.bundles[0]!.base).toBe(base);
    expect(out.manifest.bundles[0]!.tip).toBe(git(src, 'rev-parse', 'feat'));
    expect(out.manifest.bundles[1]!.tip).toBe(git(path.join(src, 'libs/sub'), 'rev-parse', 'HEAD'));
    expect(out.files).toEqual(['root.bundle', 'sub-0.bundle', 'handoff.json']);
    expect(stage.startsWith(src)).toBe(false);
    // the root bundle announces one head and needs the base as prerequisite
    expect(git(src, 'bundle', 'list-heads', path.join(stage, 'root.bundle'))).toMatch(/refs\/heads\/feat$/);
    // the temporary export ref in the submodule is gone and the source repo is untouched
    expect(execFileSync('git', ['for-each-ref', 'refs/adhdev-handoff'], { cwd: path.join(src, 'libs/sub'), encoding: 'utf8', env: ENV }).trim()).toBe('');
    expect(git(src, 'status', '--porcelain')).toBe('');
  });

  it('refuses when the branch has nothing beyond base, and on a bad base or branch', async () => {
    const mk = () => path.join(cfg, 'handoff-staging', Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32));
    expect(await createHandoffBundles({ repoPath: src, stageDir: mk(), fromNodeId: 'n', branch: 'main' })).toMatchObject({ ok: false, code: 'NOTHING_TO_HANDOFF' });
    expect(await createHandoffBundles({ repoPath: src, stageDir: mk(), fromNodeId: 'n', base: 'no-such-ref' })).toMatchObject({ ok: false, code: 'BASE_NOT_FOUND' });
    expect(await createHandoffBundles({ repoPath: src, stageDir: mk(), fromNodeId: 'n', branch: 'missing' })).toMatchObject({ ok: false, code: 'BRANCH_NOT_FOUND' });
    expect(await createHandoffBundles({ repoPath: src, stageDir: mk(), fromNodeId: 'n', base: '--output=x' })).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
    expect(await createHandoffBundles({ repoPath: src, stageDir: mk(), fromNodeId: '../x' })).toMatchObject({ ok: false, code: 'INVALID_ARGS' });
  });

  it('fails clearly when a bundle is over the transfer size limit', async () => {
    limitsHolder.maxFileBytes = 100;
    try {
      const out = await createHandoffBundles({ repoPath: src, stageDir: path.join(cfg, 'handoff-staging', 'b'.repeat(32)), fromNodeId: 'n' });
      expect(out).toMatchObject({ ok: false, code: 'LIMIT_EXCEEDED' });
      if (!out.ok) expect(out.error).toMatch(/per-file transfer limit/);
    } finally { limitsHolder.maxFileBytes = 2 * 1024 ** 3; }
    limitsHolder.maxTransferBytes = 100;
    try {
      const out = await createHandoffBundles({ repoPath: src, stageDir: path.join(cfg, 'handoff-staging', 'c'.repeat(32)), fromNodeId: 'n' });
      expect(out).toMatchObject({ ok: false, code: 'LIMIT_EXCEEDED' });
    } finally { limitsHolder.maxTransferBytes = 5 * 1024 ** 3; }
  });
});

describe('importHandoffFolder', () => {
  const received = (): string => {
    const stage = path.join(cfg, 'handoff-staging', 'd'.repeat(32));
    fs.rmSync(stage, { recursive: true, force: true });
    return stage;
  };

  it('creates refs/handoff/<node>/<branch> in root and submodule without touching checkout, index or tree', async () => {
    const stage = received();
    const made = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    expect(made.ok).toBe(true);
    // the transfer publishes the files as a new folder in the target workspace
    const folder = path.join(tgt, `${HANDOFF_FOLDER_PREFIX}abc`);
    fs.cpSync(stage, folder, { recursive: true });
    const headBefore = git(tgt, 'rev-parse', 'HEAD');
    const branchBefore = git(tgt, 'symbolic-ref', 'HEAD');
    const treeBefore = fs.readFileSync(path.join(tgt, 'a.txt'), 'utf8');
    const subHeadBefore = git(path.join(tgt, 'libs/sub'), 'rev-parse', 'HEAD');

    const res = await importHandoffFolder(folder, tgt, expectFor(made));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.refs.map((r) => [r.repo, r.ref])).toEqual([['.', 'refs/handoff/node-w/feat'], ['libs/sub', 'refs/handoff/node-w/feat']]);
    expect(git(tgt, 'rev-parse', 'refs/handoff/node-w/feat')).toBe(git(src, 'rev-parse', 'feat'));
    expect(git(path.join(tgt, 'libs/sub'), 'rev-parse', 'refs/handoff/node-w/feat')).toBe(git(path.join(src, 'libs/sub'), 'rev-parse', 'HEAD'));
    expect(res.refs[0]!.sha).toBe(git(src, 'rev-parse', 'feat'));
    // nothing else moved
    expect(git(tgt, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(git(tgt, 'symbolic-ref', 'HEAD')).toBe(branchBefore);
    expect(git(path.join(tgt, 'libs/sub'), 'rev-parse', 'HEAD')).toBe(subHeadBefore);
    expect(fs.readFileSync(path.join(tgt, 'a.txt'), 'utf8')).toBe(treeBefore);
    expect(git(tgt, 'status', '--porcelain', '--ignore-submodules=none').split('\n').filter((l) => l && !l.includes(HANDOFF_FOLDER_PREFIX))).toEqual([]);
    expect(git(tgt, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n')).toEqual(['refs/heads/main']);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('verifies every bundle first: a target without the prerequisite imports nothing', async () => {
    const stage = received();
    const made = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    expect(made.ok).toBe(true);
    const other = path.join(tmp, 'unrelated');
    fs.mkdirSync(other); git(other, 'init', '-q'); write(path.join(other, 'x'), '1'); git(other, 'add', '.'); git(other, 'commit', '-qm', 'x');
    const res = await importHandoffFolder(stage, other, expectFor(made));
    expect(res).toMatchObject({ ok: false, code: 'BUNDLE_VERIFY_FAILED' });
    if (!res.ok) expect(res.error).toMatch(/prerequisite/);
    expect(git(other, 'for-each-ref', 'refs/handoff')).toBe('');
  });

  it('rejects a corrupted bundle, a tampered manifest and a missing file without writing refs', async () => {
    const stage = received();
    const made = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const corrupt = path.join(tmp, 'corrupt'); fs.cpSync(stage, corrupt, { recursive: true });
    const bytes = fs.readFileSync(path.join(corrupt, 'root.bundle')); bytes[bytes.length - 20] ^= 0xff; fs.writeFileSync(path.join(corrupt, 'root.bundle'), bytes);
    const fresh = path.join(tmp, 'tgt-fresh'); git(tmp, 'clone', '-q', '--no-local', '--single-branch', '-b', 'main', '--recurse-submodules', src, fresh);
    // (a target that already has the objects would not even read the pack, so use a clone without them)
    expect(await importHandoffFolder(corrupt, fresh, expectFor(made))).toMatchObject({ ok: false });
    expect(git(fresh, 'for-each-ref', 'refs/handoff')).toBe('');

    const tampered = path.join(tmp, 'tampered'); fs.cpSync(stage, tampered, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(tampered, 'handoff.json'), 'utf8'));
    m.bundles[1].path = '../../etc'; fs.writeFileSync(path.join(tampered, 'handoff.json'), JSON.stringify(m));
    expect(await importHandoffFolder(tampered, fresh, expectFor(made))).toMatchObject({ ok: false, code: 'HANDOFF_INVALID' });
    m.bundles[1].path = 'libs/sub'; m.fromNodeId = 'a b'; fs.writeFileSync(path.join(tampered, 'handoff.json'), JSON.stringify(m));
    expect(await importHandoffFolder(tampered, fresh, expectFor(made))).toMatchObject({ ok: false, code: 'HANDOFF_INVALID' });

    const missing = path.join(tmp, 'missing'); fs.cpSync(stage, missing, { recursive: true }); fs.rmSync(path.join(missing, 'sub-0.bundle'));
    expect(await importHandoffFolder(missing, fresh, expectFor(made))).toMatchObject({ ok: false, code: 'HANDOFF_INVALID' });
    expect(git(fresh, 'for-each-ref', 'refs/handoff')).toBe('');
  });

  it('skips a submodule that is not initialized on the target and reports it', async () => {
    const stage = received();
    const made = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const bare = path.join(tmp, 'tgt-nosub');
    git(tmp, 'clone', '-q', '-b', 'main', src, bare);
    const res = await importHandoffFolder(stage, bare, expectFor(made));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.refs.map((r) => r.repo)).toEqual(['.']);
      expect(res.skipped).toContainEqual({ path: 'libs/sub', reason: 'submodule_not_initialized_on_target' });
    }
  });
});

describe('agent glue', () => {
  it('a staging id resolves as a transfer source workspace only while the folder exists', () => {
    const hex = 'e'.repeat(32);
    expect(resolveHandoffStageById(`${HANDOFF_STAGE_PREFIX}${hex}`, cfg)).toBeNull();
    fs.mkdirSync(path.join(cfg, 'handoff-staging', hex), { recursive: true });
    const prev = process.env.ADHDEV_CONFIG_DIR;
    process.env.ADHDEV_CONFIG_DIR = cfg;
    try { expect(findWorkspace(`${HANDOFF_STAGE_PREFIX}${hex}`)?.path).toBe(path.join(cfg, 'handoff-staging', hex)); }
    finally { if (prev === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prev; }
    expect(resolveHandoffStageById(`${HANDOFF_STAGE_PREFIX}../../x`, cfg)).toBeNull();
    sweepHandoffStaging(cfg, Date.now() + 48 * 3_600_000);
    expect(fs.existsSync(path.join(cfg, 'handoff-staging', hex))).toBe(false);
  });

  it('handoffLocal refuses a workspace outside the project scope before bundling anything', async () => {
    const engine = { selfId: () => 'daemon_mach_self' } as any;
    const out = await handoffLocal(engine, { role: 'coordinator', sessionId: 's', meshId: 'm' }, { fromWorkspace: src, toDaemonId: 'daemon_mach_t' }, new Set(['other']), cfg);
    expect(out).toMatchObject({ success: false, code: 'WORKSPACE_NOT_IN_SCOPE' });
  });

  it('the target importer runs on a completed handoff transfer, stores the result and removes the folder', async () => {
    const stage = path.join(cfg, 'handoff-staging', 'f'.repeat(32));
    const made: any = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const name = `${HANDOFF_FOLDER_PREFIX}f00dfeed0000`;
    fs.cpSync(stage, path.join(tgt, name), { recursive: true });
    let listener: ((r: any) => void) | undefined;
    installHandoffImporter({ onTerminal: (cb: any) => { listener = cb; } } as any, () => ({ path: tgt }), () => cfg);
    const id = '1'.repeat(32);
    // an ordinary transfer (not a handoff folder) is ignored
    listener!({ id: '2'.repeat(32), role: 'target', state: 'completed', publishedName: 'docs', selection: { targetWorkspaceId: 'w' } });
    const refsBefore = git(tgt, 'for-each-ref', 'refs/handoff');
    // a folder that merely carries the prefix, without the handoff mark in the approved selection, is NOT imported
    listener!({ id: '3'.repeat(32), role: 'target', state: 'completed', publishedName: name, selection: { targetWorkspaceId: 'w' } });
    await new Promise((r) => setTimeout(r, 300));
    expect(handoffResultLocal('3'.repeat(32), cfg)).toMatchObject({ status: 'pending' });
    expect(fs.existsSync(path.join(tgt, name))).toBe(true);
    expect(git(tgt, 'for-each-ref', 'refs/handoff')).toBe(refsBefore);
    listener!({ id, role: 'target', state: 'completed', publishedName: name, selection: { targetWorkspaceId: 'w', kind: 'branch_handoff', handoff: { fromNodeId: 'node-w', branch: made.manifest.branch, ranges: made.info.ranges } } });
    for (let i = 0; i < 100 && handoffResultLocal(id, cfg).status === 'pending'; i++) await new Promise((r) => setTimeout(r, 50));
    const res = handoffResultLocal(id, cfg) as any;
    expect(res.status).toBe('imported');
    expect(res.refs.map((r: any) => r.repo)).toEqual(['.', 'libs/sub']);
    expect(fs.existsSync(path.join(tgt, name))).toBe(false);
    expect(handoffResultLocal('2'.repeat(32), cfg)).toMatchObject({ status: 'pending' });
    expect(handoffResultLocal('not-an-id', cfg)).toMatchObject({ success: false, code: 'NOT_FOUND' });
  });
});

describe('hardening: untrusted manifest paths and repo config', () => {
  const MARK = () => path.join(tmp, 'pwned-marker');
  const evilRepo = (where: string) => {
    // a clone of the target (so the bundle verifies in it) whose own config/hooks would execute code
    git(tmp, 'clone', '-q', '--no-local', tgt, where);
    fs.mkdirSync(path.join(where, '.git', 'hooks'), { recursive: true });
    const hook = `#!/bin/sh\ntouch '${MARK()}'\n`;
    for (const h of ['reference-transaction', 'post-checkout', 'pre-auto-gc']) { fs.writeFileSync(path.join(where, '.git', 'hooks', h), hook, { mode: 0o755 }); }
    git(where, 'config', 'core.fsmonitor', `touch '${MARK()}'; echo`);
  };
  const craft = (stage: string, evilPath: string, made: any) => {
    const m = JSON.parse(fs.readFileSync(path.join(stage, 'handoff.json'), 'utf8'));
    fs.copyFileSync(path.join(stage, 'root.bundle'), path.join(stage, 'sub-0.bundle'));
    m.bundles = [m.bundles[0], { ...m.bundles[0], file: 'sub-0.bundle', path: evilPath }];
    fs.writeFileSync(path.join(stage, 'handoff.json'), JSON.stringify(m));
    return { ...expectFor(made), ranges: m.bundles.map((b: any) => ({ path: b.path, tip: b.tip })) };
  };

  it('never runs git inside a repo planted in the received folder, even if the manifest names it', async () => {
    fs.rmSync(MARK(), { force: true });
    const stage = path.join(cfg, 'handoff-staging', '1a'.repeat(16));
    fs.rmSync(stage, { recursive: true, force: true });
    const made: any = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const tgt2 = path.join(tmp, 'tgt-evil'); git(tmp, 'clone', '-q', '-b', 'main', '--recurse-submodules', src, tgt2);
    const folder = path.join(tgt2, `${HANDOFF_FOLDER_PREFIX}evil`);
    fs.cpSync(stage, folder, { recursive: true });
    evilRepo(path.join(folder, 'planted'));
    const expected = craft(folder, `${HANDOFF_FOLDER_PREFIX}evil/planted`, made);
    const res = await importHandoffFolder(folder, tgt2, expected);
    expect(fs.existsSync(MARK())).toBe(false);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.refs.map((r) => r.repo)).toEqual(['.']);
      expect(res.skipped.some((s) => s.path.endsWith('planted'))).toBe(true);
    }
    expect(git(path.join(folder, 'planted'), 'for-each-ref', 'refs/handoff')).toBe('');
  });

  it('ignores a manifest path naming a nested repo of the target that is not one of its submodules', async () => {
    fs.rmSync(MARK(), { force: true });
    const stage = path.join(cfg, 'handoff-staging', '2a'.repeat(16));
    fs.rmSync(stage, { recursive: true, force: true });
    const made: any = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const tgt3 = path.join(tmp, 'tgt-evil2'); git(tmp, 'clone', '-q', '-b', 'main', '--recurse-submodules', src, tgt3);
    evilRepo(path.join(tgt3, 'vendor-nested'));
    const folder = path.join(tgt3, `${HANDOFF_FOLDER_PREFIX}x`);
    fs.cpSync(stage, folder, { recursive: true });
    const expected = craft(folder, 'vendor-nested', made);
    const res = await importHandoffFolder(folder, tgt3, expected);
    expect(fs.existsSync(MARK())).toBe(false);
    expect(res.ok && res.skipped.some((s) => s.path === 'vendor-nested')).toBe(true);
    expect(git(path.join(tgt3, 'vendor-nested'), 'for-each-ref', 'refs/handoff')).toBe('');
  });

  it('a submodule path whose .git is a directory (own config) instead of a modules gitfile is not used', async () => {
    fs.rmSync(MARK(), { force: true });
    const stage = path.join(cfg, 'handoff-staging', '3a'.repeat(16));
    fs.rmSync(stage, { recursive: true, force: true });
    const made: any = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const tgt4 = path.join(tmp, 'tgt-evil3'); git(tmp, 'clone', '-q', '-b', 'main', '--recurse-submodules', src, tgt4);
    // replace the initialized submodule checkout by a self-contained repo with hostile config
    fs.rmSync(path.join(tgt4, 'libs/sub'), { recursive: true, force: true });
    evilRepo(path.join(tgt4, 'libs/sub'));
    const folder = path.join(tgt4, `${HANDOFF_FOLDER_PREFIX}y`);
    fs.cpSync(stage, folder, { recursive: true });
    const res = await importHandoffFolder(folder, tgt4, expectFor(made));
    expect(fs.existsSync(MARK())).toBe(false);
    expect(res.ok && res.skipped.some((s) => s.path === 'libs/sub' && s.reason === 'submodule_not_initialized_on_target')).toBe(true);
  });

  it('the root repo import also runs without hooks (a hostile hook in the target itself does not fire)', async () => {
    fs.rmSync(MARK(), { force: true });
    const stage = path.join(cfg, 'handoff-staging', '4a'.repeat(16));
    fs.rmSync(stage, { recursive: true, force: true });
    const made: any = await createHandoffBundles({ repoPath: src, stageDir: stage, fromNodeId: 'node-w' });
    const tgt5 = path.join(tmp, 'tgt-hook'); git(tmp, 'clone', '-q', '-b', 'main', '--recurse-submodules', src, tgt5);
    fs.writeFileSync(path.join(tgt5, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch '${MARK()}'\n`, { mode: 0o755 });
    const res = await importHandoffFolder(stage, tgt5, expectFor(made));
    expect(res.ok).toBe(true);
    expect(fs.existsSync(MARK())).toBe(false);
  });
});

describe('binding to the approved transfer and ref safety', () => {
  const mk = (name: string) => {
    const r = path.join(tmp, name); fs.mkdirSync(r); git(r, 'init', '-q'); write(path.join(r, 'a.txt'), 'base\n'); git(r, 'add', '.'); git(r, 'commit', '-qm', 'base');
    return r;
  };
  const bundle = async (repo: string, id: string, node = 'node-w') => {
    const stage = path.join(cfg, 'handoff-staging', id.repeat(32).slice(0, 32));
    fs.rmSync(stage, { recursive: true, force: true });
    const made: any = await createHandoffBundles({ repoPath: repo, stageDir: stage, fromNodeId: node, base: 'main' });
    expect(made.ok).toBe(true);
    return { stage, made };
  };

  it('the manifest must agree with the approved selection (node, branch, ranges)', async () => {
    const r = mk('bind-src'); git(r, 'switch', '-qc', 'feat'); write(path.join(r, 'a.txt'), 'f\n'); git(r, 'commit', '-qam', 'f');
    const t = path.join(tmp, 'bind-tgt'); git(tmp, 'clone', '-q', r, t);
    const { stage, made } = await bundle(r, 'b');
    expect(await importHandoffFolder(stage, t, expectFor(made, { fromNodeId: 'someone-else' }))).toMatchObject({ ok: false, code: 'HANDOFF_INVALID' });
    expect(await importHandoffFolder(stage, t, expectFor(made, { branch: 'other' }))).toMatchObject({ ok: false, code: 'HANDOFF_INVALID' });
    expect(await importHandoffFolder(stage, t, expectFor(made, { ranges: [{ path: '.', tip: 'c'.repeat(40) }] }))).toMatchObject({ ok: false, code: 'HANDOFF_INVALID' });
    expect(git(t, 'for-each-ref', 'refs/handoff')).toBe('');
    expect(await importHandoffFolder(stage, t, expectFor(made))).toMatchObject({ ok: true });
  });

  it('fast-forwards an existing handoff ref but never overwrites it with a diverging history', async () => {
    const r = mk('ff-src'); git(r, 'switch', '-qc', 'feat'); write(path.join(r, 'a.txt'), 'one\n'); git(r, 'commit', '-qam', 'one');
    const t = path.join(tmp, 'ff-tgt'); git(tmp, 'clone', '-q', r, t);
    const first = await bundle(r, 'c');
    const a = await importHandoffFolder(first.stage, t, expectFor(first.made, { handoffId: '1'.repeat(32) }));
    expect(a).toMatchObject({ ok: true });
    const one = git(r, 'rev-parse', 'feat');
    expect(git(t, 'rev-parse', 'refs/handoff/node-w/feat')).toBe(one);
    // a descendant: the primary ref moves forward
    write(path.join(r, 'a.txt'), 'two\n'); git(r, 'commit', '-qam', 'two');
    const second = await bundle(r, 'd');
    const b = await importHandoffFolder(second.stage, t, expectFor(second.made, { handoffId: '2'.repeat(32) }));
    expect(b.ok && b.refs[0]!.ref).toBe('refs/handoff/node-w/feat');
    const two = git(r, 'rev-parse', 'feat');
    expect(git(t, 'rev-parse', 'refs/handoff/node-w/feat')).toBe(two);
    // a diverging history under the same node/branch name: the existing ref stays, the new head gets its own ref
    const r3 = path.join(tmp, 'ff-src3');
    git(tmp, 'clone', '-q', '-b', 'main', r, r3);
    git(r3, 'switch', '-qc', 'feat2'); write(path.join(r3, 'a.txt'), 'diverged\n'); git(r3, 'commit', '-qam', 'div');
    const stage = path.join(cfg, 'handoff-staging', 'e'.repeat(32)); fs.rmSync(stage, { recursive: true, force: true });
    const made: any = await createHandoffBundles({ repoPath: r3, stageDir: stage, fromNodeId: 'node-w', branch: 'feat2', base: 'main' });
    expect(made.ok).toBe(true);
    // pose as the same node and branch name
    const m = JSON.parse(fs.readFileSync(path.join(stage, 'handoff.json'), 'utf8')); m.branch = 'feat'; fs.writeFileSync(path.join(stage, 'handoff.json'), JSON.stringify(m));
    const c = await importHandoffFolder(stage, t, { fromNodeId: 'node-w', branch: 'feat', ranges: made.info.ranges, handoffId: '3'.repeat(32) });
    expect(c.ok && c.refs[0]!.ref).toBe(`refs/handoff/node-w/feat-${'3'.repeat(12)}`);
    expect(git(t, 'rev-parse', 'refs/handoff/node-w/feat')).toBe(two);
    expect(git(t, 'rev-parse', `refs/handoff/node-w/feat-${'3'.repeat(12)}`)).toBe(git(r3, 'rev-parse', 'feat2'));
  });
});

describe('secret-exclusion on history', () => {
  const mk = (name: string) => {
    const r = path.join(tmp, name); fs.mkdirSync(r); git(r, 'init', '-q'); write(path.join(r, 'a.txt'), 'base\n'); git(r, 'add', '.'); git(r, 'commit', '-qm', 'base');
    git(r, 'switch', '-qc', 'feat');
    return r;
  };
  const run = (r: string, id: string) => createHandoffBundles({ repoPath: r, stageDir: path.join(cfg, 'handoff-staging', id.repeat(32).slice(0, 32)), fromNodeId: 'n', base: 'main' });

  it('refuses a range that ever touched an excluded path, even if a later commit deleted it, and names the path', async () => {
    const r = mk('sec-env');
    write(path.join(r, 'config/.env'), 'TOKEN=abc\n'); git(r, 'add', '-f', '.'); git(r, 'commit', '-qm', 'oops');
    git(r, 'rm', '-q', 'config/.env'); git(r, 'commit', '-qm', 'remove it again');
    const out = await run(r, '5');
    expect(out).toMatchObject({ ok: false, code: 'HANDOFF_SECRET_PATHS' });
    if (!out.ok) expect(out.error).toMatch(/config\/\.env/);
  });

  it('refuses private key material added under an innocent name', async () => {
    const r = mk('sec-key');
    write(path.join(r, 'notes.txt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n'); git(r, 'add', '.'); git(r, 'commit', '-qm', 'notes');
    expect(await run(r, '6')).toMatchObject({ ok: false, code: 'HANDOFF_SECRET_CONTENT' });
  });

  it('refuses a secret path inside a moved submodule range and reports submodule-prefixed paths', async () => {
    const r = path.join(tmp, 'sec-sub'); git(tmp, 'clone', '-q', '-b', 'main', '--recurse-submodules', src, r);
    git(r, 'switch', '-qc', 'feat');
    write(path.join(r, 'libs/sub/credentials.json'), '{}'); git(path.join(r, 'libs/sub'), 'add', '-f', '.'); git(path.join(r, 'libs/sub'), 'commit', '-qm', 'creds');
    git(r, 'add', 'libs/sub'); git(r, 'commit', '-qm', 'bump');
    const out = await createHandoffBundles({ repoPath: r, stageDir: path.join(cfg, 'handoff-staging', '7'.repeat(32)), fromNodeId: 'n', base: 'main' });
    expect(out).toMatchObject({ ok: false, code: 'HANDOFF_SECRET_PATHS' });
    if (!out.ok) expect(out.error).toMatch(/libs\/sub\/credentials\.json/);
  });

  it('a clean range lists its changed paths (root and submodule) for the owner', async () => {
    const out = await run(src, '8') as any;
    // src's feat branch is the shared fixture: base main
    expect(out.ok).toBe(true);
    expect(out.info.changedPaths).toEqual(['a.txt', 'libs/sub', 'libs/sub/lib.txt']);
    expect(out.info.changedPathsTotal).toBe(3);
    expect(out.info.fromNodeId).toBe('n');
  });
});

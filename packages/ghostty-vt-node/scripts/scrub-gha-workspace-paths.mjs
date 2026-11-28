#!/usr/bin/env node
// Check shipped native files for hosted CI workspace prefixes. Binary changes
// need format-specific tooling and signature verification before promotion.
//   node scripts/scrub-gha-workspace-paths.mjs --check [<file-or-dir>...]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PACKAGE_DIR } from './binding-digest.mjs';
import { PREBUILT_ROOT, RUNTIME_FILE_PATTERN, SHIPPED_TRIPLETS } from './prebuilt-manifest.mjs';

// Equal-length neutral stand-ins (Mach-O/PE string tables stay aligned).
// Must NOT match personal-paths `/(Users|home)/<name>` or `X:\Users\<name>\`.
function equalLengthNeutral(from, posixStem) {
  if (from.length < posixStem.length) {
    throw new Error(`scrub stem too long for ${JSON.stringify(from)}`);
  }
  const to = posixStem + 'x'.repeat(from.length - posixStem.length);
  if (to.length !== from.length) throw new Error('scrub pad failed');
  return to;
}

export const GHA_WORKSPACE_SCRUBS = Object.freeze(
  ['runner', 'runneradmin'].flatMap((account) =>
    ['/Users/', '/home/', 'C:/Users/', 'C:\\Users\\'].map((root) => {
      const separator = root.at(-1);
      const from = root + account + separator + 'work' + separator;
      const stem = separator === '\\' ? 'C:\\tmp\\gvn\\work\\'
        : root.startsWith('C:') ? 'C:/tmp/gvn/work/' : '/tmp/gvn/work/';
      return Object.freeze({ from, to: equalLengthNeutral(from, stem) });
    })),
);

function utf16lePattern(ascii) {
  const out = Buffer.alloc(ascii.length * 2);
  for (let i = 0; i < ascii.length; i++) out[i * 2] = ascii.charCodeAt(i);
  return out;
}

export function scrubGithubActionsWorkspacePaths(input) {
  let bytes = Buffer.from(input);
  let replacements = 0;
  for (const { from, to } of GHA_WORKSPACE_SCRUBS) {
    const needles = [Buffer.from(from, 'utf8'), utf16lePattern(from)];
    const reps = [Buffer.from(to, 'utf8'), utf16lePattern(to)];
    for (let n = 0; n < needles.length; n++) {
      const needle = needles[n];
      const rep = reps[n];
      let offset = 0;
      for (;;) {
        const at = bytes.indexOf(needle, offset);
        if (at < 0) break;
        rep.copy(bytes, at);
        replacements++;
        offset = at + rep.length;
      }
    }
  }
  return { bytes, replacements };
}

function runtimeFilesUnder(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (RUNTIME_FILE_PATTERN.test(name)) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

function defaultTargets() {
  return SHIPPED_TRIPLETS.flatMap((triplet) => {
    const dir = join(PREBUILT_ROOT, triplet);
    return existsSync(dir) ? runtimeFilesUnder(dir) : [];
  });
}

function checkFiles(paths) {
  const results = [];
  for (const path of paths) {
    const before = readFileSync(path);
    const { replacements } = scrubGithubActionsWorkspacePaths(before);
    results.push({
      path: relative(PACKAGE_DIR, path) || path,
      replacements,
      changed: replacements > 0,
    });
  }
  return results;
}

function main(argv) {
  if (!argv.includes('--check')) {
    throw new Error('Only --check is supported for native files');
  }
  const targets = argv.filter((a) => a !== '--check');
  const paths = targets.length
    ? targets.flatMap((t) => (statSync(t).isDirectory() ? runtimeFilesUnder(t) : [t]))
    : defaultTargets();
  const results = checkFiles(paths);
  const changed = results.filter((r) => r.changed);
  for (const r of results) {
    console.log(`${r.changed ? 'dirty' : 'clean'} ${r.replacements}  ${r.path}`);
  }
  if (changed.length) {
    console.error(`scrub-gha-workspace-paths: ${changed.length} file(s) still contain GHA /work/ prefixes`);
    process.exit(1);
  }
  console.log(`scrub-gha-workspace-paths: ${changed.length} file(s) dirty, ${paths.length} scanned`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}

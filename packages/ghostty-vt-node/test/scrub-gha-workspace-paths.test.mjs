import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { findLeaks } from '../../daemon-core/src/git/personal-paths.mjs';
import { PACKAGE_DIR } from '../scripts/binding-digest.mjs';
import { GHA_WORKSPACE_SCRUBS, scrubGithubActionsWorkspacePaths } from '../scripts/scrub-gha-workspace-paths.mjs';

const macRunnerHome = '/Users/' + 'runner';

test('GHA workspace scrub pairs are equal-length and non-home', () => {
  for (const { from, to } of GHA_WORKSPACE_SCRUBS) {
    assert.equal(from.length, to.length, `${from} -> ${to}`);
    assert.equal(scrubGithubActionsWorkspacePaths(Buffer.from(from)).replacements, 1);
    assert.deepEqual(findLeaks(to, new Set(['runner']), []), []);
  }
});

test('CI username=runner: dirty GHA /work/ is RED, scrubbed is GREEN; non-work runner stays RED', () => {
  const asCi = new Set(['runner']);
  const dirty = Buffer.from('x' + macRunnerHome + '/work/adhdev/adhdev/packages/ghostty-vt-node/build/y');
  assert.ok(findLeaks(dirty.toString('utf8'), asCi, []).some((h) => h.match === macRunnerHome));
  const { bytes, replacements } = scrubGithubActionsWorkspacePaths(dirty);
  assert.equal(replacements, 1);
  assert.equal(bytes.indexOf(Buffer.from(macRunnerHome + '/work/')), -1);
  assert.deepEqual(findLeaks(bytes.toString('utf8'), asCi, []), []);
  assert.ok(findLeaks(macRunnerHome + '/private', asCi, []).some((h) => h.match === macRunnerHome));
  assert.ok(findLeaks('/Users/' + 'realowner/repo', asCi, []).some((h) => h.match === '/Users/' + 'realowner'));
});

test('committed darwin libghostty dylib has no CI workspace prefix after path-scrub', () => {
  const dylib = join(PACKAGE_DIR, 'prebuilt/darwin-arm64-node137/libghostty-vt.0.1.0.dylib');
  const bytes = readFileSync(dylib);
  assert.equal(bytes.indexOf(Buffer.from(macRunnerHome + '/work/')), -1);
  assert.deepEqual(findLeaks(bytes.toString('utf8'), new Set(['runner']), []), []);
});

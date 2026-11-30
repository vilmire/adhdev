import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  computeApprovedCohortAttestation, selectOssPreviewPackages, signRootCohortGateStatement,
  verifyApprovedCohortDigests, verifyOssPreviewSourceAndManifests,
} from './publish-preview-npm.mjs';
import { EXPECTED_OWNER_ID, EXPECTED_OWNER_LOGIN, EXPECTED_REPO, verifyProtectedEnvironmentGate } from './publish-stable-npm.mjs';

const sha = 'a'.repeat(40);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const env = {
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_ACTOR: EXPECTED_OWNER_LOGIN,
  GITHUB_ACTOR_ID: String(EXPECTED_OWNER_ID),
  GITHUB_REPOSITORY_OWNER_ID: String(EXPECTED_OWNER_ID),
  GITHUB_TRIGGERING_ACTOR: EXPECTED_OWNER_LOGIN,
  GITHUB_WORKFLOW_REF: `${EXPECTED_REPO}/.github/workflows/publish-preview.yml@refs/heads/main`,
  GITHUB_WORKFLOW_SHA: sha,
};

function environmentApi({ settings = {}, name = 'npm-preview', branch = 'main' } = {}) {
  return (endpoint) => {
    if (endpoint === `repos/${EXPECTED_REPO}/environments/${name}/deployment-branch-policies`) {
      return { total_count: 1, branch_policies: [{ type: 'branch', name: branch }] };
    }
    assert.equal(endpoint, `repos/${EXPECTED_REPO}/environments/${name}`);
    return {
      name, can_admins_bypass: false, deployment_branch_policy: { custom_branch_policies: true },
      protection_rules: [{ type: 'branch_policy' }], ...settings,
    };
  };
}

const options = {
  repoRoot, githubRepository: EXPECTED_REPO, githubRef: 'refs/heads/main',
  githubSha: sha, headSha: sha, previewVersion: '1.2.3-rc.4',
  verifyEnvironment: true, ghApiJson: environmentApi(), env,
};

test('preview accepts owner dispatch with only the exact environment branch rule', () => {
  assert.equal(verifyOssPreviewSourceAndManifests(options).sourceSha, sha);
  assert.throws(() => verifyProtectedEnvironmentGate({
    repository: EXPECTED_REPO, environmentName: 'npm-preview', ghApiJson: environmentApi(),
  }), /environment_required_reviewers_missing/);
});

test('preview refuses altered dispatch identity and source', () => {
  for (const [key, value] of Object.entries({
    GITHUB_EVENT_NAME: 'push', GITHUB_ACTOR: 'other-user', GITHUB_ACTOR_ID: '0',
    GITHUB_REPOSITORY_OWNER_ID: '0', GITHUB_TRIGGERING_ACTOR: 'other-user',
    GITHUB_WORKFLOW_REF: 'example/project/.github/workflows/other.yml@refs/heads/main', GITHUB_WORKFLOW_SHA: 'b'.repeat(40),
  })) {
    assert.throws(() => verifyOssPreviewSourceAndManifests({
      ...options, env: { ...env, [key]: value },
    }), /unauthorized_preview_owner_dispatch/, key);
  }
  for (const [key, value, error] of [
    ['githubRepository', 'example/project', /unauthorized_repository/],
    ['githubRef', 'refs/heads/other', /unauthorized_ref/],
    ['headSha', 'b'.repeat(40), /source_sha_mismatch/],
    ['previewVersion', '1.2.3', /invalid_preview_version/],
  ]) {
    assert.throws(() => verifyOssPreviewSourceAndManifests({ ...options, [key]: value }), error);
  }
});

test('preview refuses broken branch or bypass policy and foreign reviewers', () => {
  for (const [api, error] of [
    [environmentApi({ branch: '*' }), /environment_branch_policy_mismatch/],
    [environmentApi({ settings: { can_admins_bypass: true } }), /environment_admin_bypass_enabled/],
    [environmentApi({ settings: { protection_rules: [{ type: 'required_reviewers', reviewers: [] }] } }), /environment_owner_reviewer_mismatch/],
  ]) {
    assert.throws(() => verifyOssPreviewSourceAndManifests({ ...options, ghApiJson: api }), error);
  }
});

test('signed preflight binds the release source, version, gate run and full cohort hashes', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const manifest = {
    version: options.previewVersion, rootSha: 'b'.repeat(40), ossSha: sha,
    npmPackage: 'all', channel: 'preview', distTag: 'next',
    artifacts: [...selectOssPreviewPackages().map(({ name }) => name), 'adhdev'].map((name) => ({
      name, sha256: 'c'.repeat(64), integrity: `sha512-${Buffer.alloc(64).toString('base64')}`, filesCount: 1,
    })),
  };
  const cohortAttestationSha256 = computeApprovedCohortAttestation(manifest);
  const gateRunId = '123456789';
  manifest.fullCohortGateEvidence = {
    schema: 'adhdev-preview-full-cohort-gate-v1', prescanPassed: true, previewStampVerified: true,
    consumerInstallVerified: true, nativeBindingLoaded: true, cloudBootSmokePassed: true,
    cohortAttestationSha256, gateRunId,
  };
  const preflight = {
    previewVersion: manifest.version, rootSha: manifest.rootSha, ossSha: sha,
    expectedGateRunId: gateRunId, verifyGateRun: true,
    gateVerifyPublicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    gateAttestationSignature: signRootCohortGateStatement({
      gateRunId, cohortAttestationSha256, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
  };
  verifyApprovedCohortDigests([], manifest, preflight);
  assert.throws(() => verifyApprovedCohortDigests([], manifest, { ...preflight, ossSha: 'd'.repeat(40) }), /oss_sha_mismatch/);
  assert.throws(() => verifyApprovedCohortDigests([], manifest, { ...preflight, rootSha: 'd'.repeat(40) }), /root_sha_mismatch/);
  assert.throws(() => verifyApprovedCohortDigests([], manifest, { ...preflight, previewVersion: '1.2.3-rc.5' }), /version_mismatch/);
  assert.throws(() => verifyApprovedCohortDigests([], manifest, { ...preflight, expectedGateRunId: '123456780' }), /gate_run_id_mismatch/);
  const changed = structuredClone(manifest);
  changed.artifacts[0].sha256 = 'd'.repeat(64);
  assert.throws(() => verifyApprovedCohortDigests([], changed, preflight), /attestation_mismatch/);
  changed.fullCohortGateEvidence.cohortAttestationSha256 = computeApprovedCohortAttestation(changed);
  assert.throws(() => verifyApprovedCohortDigests([], changed, preflight), /signature_mismatch/);
});

test('release gate CPU fixture rejects AVX-512 and missing flags', () => {
  const gate = readFileSync(new URL('../packages/ghostty-vt-node/scripts/check-release-prebuilts.sh', import.meta.url), 'utf8');
  const [, predicate] = gate.match(/awk '([\s\S]*?)' \/proc\/cpuinfo/);
  for (const [input, status] of [
    ['flags : avx avx2\nflags : avx avx2 avx512f\n', 1],
    ['', 1],
    ['flags : avx avx2\n', 0],
  ]) {
    assert.equal(spawnSync('awk', [predicate], { input }).status, status);
  }
});

test('publisher checks signed authorization and native release gate before npm lifecycle', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish-preview.yml', import.meta.url), 'utf8');
  // The full native release gate (check-release-prebuilts.sh) needs a Linux x64 host WITHOUT AVX-512, which
  // GitHub-hosted runners are not: every RC proves it in the hosted VM jobs (native-proof), and the
  // publisher depends on that proof and re-checks the static prebuilt invariants before any npm lifecycle.
  const publisher = workflow.split('  publish-preview:\n')[1];
  assert.match(publisher, /needs: native-proof[\s\S]*needs\.native-proof\.result == 'success'/);
  const preflight = publisher.indexOf('node scripts/publish-preview-npm.mjs --verify-only');
  const nativeGate = publisher.indexOf('node scripts/verify-preview-native.mjs static');
  const lifecycle = publisher.indexOf('npm ci --include=optional');
  assert.ok(preflight >= 0 && preflight < nativeGate && nativeGate < lifecycle);
  assert.doesNotMatch(publisher, /preview_version == '1\.0\.83-rc\.2'|preview_version != '1\.0\.83-rc\.2'/, 'no RC-pinned bypass of the native proof');
});

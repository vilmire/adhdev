import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeApprovedCohortAttestation, signRootCohortGateStatement } from './publish-preview-npm.mjs';
import { __testing, approvedBinding, assertArtifactDigest, assertRun, cpuEligibility, canaryElf, parseGuestResult, runners, verifyEmulated, verifyRows } from './verify-preview-native.mjs';

const repo = 'vilmire/adhdev';
const workflow = '.github/workflows/publish-preview.yml';
const ossSha = 'a'.repeat(40);
const rootSha = 'b'.repeat(40);
const runId = '1234';
const gateRunId = '2345';
const version = '1.0.83-rc.2';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ghosttyIntegrity = 'sha512-PPicoVwBLAgAwHp7zuSe8dBCU0VZ+oq+6PhKiVs66ua7HI2dNtXhTcPr0PHVTi1GDXaIxMquItiCKe8rkzUeRg==';

function signedEnvironment(changeManifest = () => {}) {
  const manifest = {
    rootSha, ossSha, version, channel: 'preview', distTag: 'next', npmPackage: 'all',
    artifacts: ['@adhdev/ghostty-vt-node', '@adhdev/mesh-shared', '@adhdev/session-host-core', '@adhdev/daemon-core', 'adhdev']
      .map(name => ({
        name, sha256: 'd'.repeat(64), integrity: `sha512-${Buffer.alloc(64).toString('base64')}`, filesCount: 35,
      })),
  };
  Object.assign(manifest.artifacts[0], {
    sha256: 'f745d85bfa7a29a9d51845d8f18786802b4819479598a21f4d9f1b2989361f9a',
    integrity: ghosttyIntegrity,
  });
  changeManifest(manifest);
  const cohortAttestationSha256 = computeApprovedCohortAttestation(manifest);
  manifest.fullCohortGateEvidence = {
    schema: 'adhdev-preview-full-cohort-gate-v1', prescanPassed: true, previewStampVerified: true,
    consumerInstallVerified: true, nativeBindingLoaded: true, cloudBootSmokePassed: true,
    gateRunId, cohortAttestationSha256,
  };
  return {
    GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: '1184511583', GITHUB_REPOSITORY_OWNER_ID: '5513793',
    GITHUB_ACTOR: 'vilmire', GITHUB_ACTOR_ID: '5513793', GITHUB_TRIGGERING_ACTOR: 'vilmire',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: `${repo}/${workflow}@refs/heads/main`, GITHUB_WORKFLOW_SHA: ossSha,
    GITHUB_SHA: ossSha, EXPECTED_OSS_SHA: ossSha, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: '1',
    EXPECTED_ROOT_SHA: rootSha, GATE_RUN_ID: gateRunId, PREVIEW_VERSION: version, NPM_PACKAGE: 'all',
    ADHDEV_PREVIEW_GATE_VERIFY_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
    APPROVED_COHORT_JSON: JSON.stringify(manifest),
    GATE_ATTESTATION_SIGNATURE: signRootCohortGateStatement({
      gateRunId, cohortAttestationSha256, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
  };
}

const env = signedEnvironment();
const binding = approvedBinding(env, ossSha);

function evidence(statuses = ['ineligible', 'pass']) {
  const jobs = runners.map((runner, index) => ({
    id: 20 + index, name: `RC2 native verification (${runner})`, status: 'completed', conclusion: 'success',
    head_sha: ossSha, run_id: Number(runId), run_attempt: 1, labels: [runner],
    runner_group_name: 'GitHub Actions', runner_name: `GitHub Actions ${index}`,
    steps: ['Execute RC2 native verification', 'Upload RC2 native verification receipt'].map(name => ({ name, conclusion: 'success' })),
  }));
  const artifacts = runners.map((runner, index) => ({
    id: index + 1, name: `rc2-native-${runner}-${runId}-1`, expired: false,
    workflow_run: { id: Number(runId), head_sha: ossSha }, digest: `sha256:${'c'.repeat(64)}`,
  }));
  const receipts = runners.map((runner, index) => ({
    schema: 'rc2-hosted-native-v1', ...structuredClone(binding), runner, runnerName: jobs[index].runner_name,
    system: 'Linux', arch: 'x86_64', node: 'v22.22.0', abi: '127',
    status: statuses[index], eligibility: statuses[index] === 'pass' ? 'eligible' : 'ineligible',
    fullGate: statuses[index] === 'pass', archiveConsumer: statuses[index] === 'pass',
    flagsLineCount: 2, avx512FlagCount: statuses[index] === 'pass' ? 0 : 1,
  }));
  return { binding, jobs, artifacts, receipts, readReceipt: artifact => receipts[artifact.id - 1] };
}

test('the probe evaluates every CPU flags row and distinguishes missing evidence', () => {
  for (const [system, arch, cpuinfo, result] of [
    ['Linux', 'x86_64', 'flags : avx avx2\nflags : avx avx2\n', 'eligible'],
    ['Linux', 'x86_64', 'flags : avx avx2\nflags : avx avx512bw\n', 'ineligible'],
    ['Linux', 'x86_64', 'model name : test\n', 'unavailable'],
    ['Linux', 'x86_64', 'flags :\n', 'unavailable'],
    ['Linux', 'aarch64', 'flags : avx2\n', 'ineligible'],
    ['Darwin', 'x86_64', 'flags : avx2\n', 'ineligible'],
  ]) assert.equal(cpuEligibility(system, arch, cpuinfo), result);
});

test('only exact, signed owner dispatch is valid for the RC2 matrix', () => {
  assert.equal(binding.gateRunId, gateRunId);
  for (const [key, value] of [
    ['GITHUB_TRIGGERING_ACTOR', 'intruder'], ['GITHUB_RUN_ATTEMPT', '2'], ['GITHUB_EVENT_NAME', 'push'],
    ['GITHUB_WORKFLOW_SHA', rootSha], ['PREVIEW_VERSION', '1.0.83-rc.3'], ['GATE_ATTESTATION_SIGNATURE', ''],
    ['EXPECTED_ROOT_SHA', ossSha], ['GATE_RUN_ID', runId],
  ]) assert.throws(() => approvedBinding({ ...env, [key]: value }, ossSha), undefined, key);
  assert.throws(() => approvedBinding(env, rootSha), /untrusted_workflow_context/);
  // Any RC: the ghostty bytes are whatever the gate signed, but the entry must be a real digest.
  assert.throws(() => approvedBinding(signedEnvironment(m => { m.artifacts[0].sha256 = 'not-a-digest'; }), ossSha), /cohort_entry_invalid/);
  assert.throws(() => approvedBinding({ ...env, PREVIEW_VERSION: 'latest' }, ossSha), /untrusted_workflow_context/);
  const tampered = JSON.parse(env.APPROVED_COHORT_JSON);
  tampered.artifacts[1].filesCount++;
  tampered.fullCohortGateEvidence.cohortAttestationSha256 = computeApprovedCohortAttestation(tampered);
  assert.throws(() => approvedBinding({ ...env, APPROVED_COHORT_JSON: JSON.stringify(tampered) }, ossSha), /signature_mismatch/);
});

test('run entry is independently matched to repo, workflow, owner, head and attempt', () => {
  const run = {
    id: Number(runId), run_attempt: 1, head_sha: ossSha, path: workflow, head_branch: 'main', event: 'workflow_dispatch',
    repository: { full_name: repo }, head_repository: { full_name: repo },
    actor: { id: 5513793 }, triggering_actor: { id: 5513793 },
  };
  assert.doesNotThrow(() => assertRun(run, binding));
  for (const bad of [{ run_attempt: 2 }, { id: 987 }, { path: 'other.yml' }, { head_sha: rootSha }, { triggering_actor: { id: 2 } }]) {
    assert.throws(() => assertRun({ ...run, ...bad }, binding), /run_mismatch/);
  }
});

test('requires a full pass with no failed, missing or conflicting row', () => {
  assert.doesNotThrow(() => verifyRows(evidence()));
  assert.throws(() => verifyRows(evidence(['ineligible', 'ineligible'])), /no_eligible_pass/);
  assert.throws(() => verifyRows(evidence(['unavailable', 'pass'])), /receipt_mismatch/);
  for (const change of [
    data => { data.jobs[0].conclusion = 'failure'; },
    data => { data.jobs[0].steps[0].conclusion = 'skipped'; },
    data => { data.jobs[1].run_attempt = 2; },
    data => { data.jobs[1].runner_group_name = 'Self-hosted'; },
    data => { data.artifacts.pop(); },
    data => { data.artifacts[0] = data.artifacts[1]; },
    data => { data.artifacts[1].workflow_run.id = 10; },
    data => { data.receipts[1].archiveConsumer = false; },
    data => { data.receipts[1].cohortSha256 = 'bad'; },
    data => { data.receipts[1].ossSha = rootSha; },
    data => { data.receipts[1].version = '1.0.83-rc.3'; },
    data => { data.receipts[1].artifacts[0].sha256 = 'bad'; },
    data => { data.receipts[1].artifacts[0].filesCount++; },
    data => { data.receipts[1].avx512FlagCount = 1; },
    data => { data.receipts[1].flagsLineCount = 0; },
  ]) {
    const data = evidence();
    change(data);
    assert.throws(() => verifyRows(data), /native_proof_/);
  }
});

test('checks compressed artifact bytes independently of receipt JSON', () => {
  const zip = Buffer.from('fixture');
  const digest = `sha256:${createHash('sha256').update(zip).digest('hex')}`;
  assert.doesNotThrow(() => assertArtifactDigest(zip, digest));
  assert.throws(() => assertArtifactDigest(Buffer.from('substituted'), digest), /artifact_digest_mismatch/);
});

test('the RC2 publisher directly depends on authenticated proof before receiving OIDC', () => {
  const yaml = readFileSync(new URL('../.github/workflows/publish-preview.yml', import.meta.url), 'utf8');
  const native = yaml.split('  native-verify:\n')[1].split('  native-proof:\n')[0];
  const proof = yaml.split('  native-proof:\n')[1].split('  publish-preview:\n')[0];
  const publisher = yaml.split('  publish-preview:\n')[1];
  assert.match(native, /runner: \[ubuntu-24\.04, ubuntu-26\.04\]/);
  assert.doesNotMatch(native + proof, /id-token|environment:|write/);
  assert.match(proof, /needs: \[native-physical-proof, native-emulated\]/);
  assert.match(publisher, /needs: native-proof[\s\S]*needs\.native-proof\.result == 'success'[\s\S]*id-token: write/);
  assert.match(publisher, /verify-preview-native\.mjs static[\s\S]*npm ci --include=optional/);
});

test('ineligible rows require the same Node, ABI and CPU flag evidence as passing rows', () => {
  for (const [key, value] of [
    ['node', 'v22.23.0'], ['abi', '137'], ['flagsLineCount', 0],
    ['flagsLineCount', '2'], ['flagsLineCount', undefined],
    ['cohortSha256', 'bad'], ['runId', '9999'], ['ossSha', rootSha],
  ]) {
    const data = evidence();
    data.receipts[0][key] = value;
    assert.throws(() => verifyRows(data), /native_proof_receipt_mismatch/, key);
  }
  assert.doesNotThrow(() => verifyRows(evidence()));
});

test('hosted job labels must be the exact singleton from GitHub job metadata', () => {
  for (const labels of [
    ['self-hosted', runners[0]], [runners[0], 'self-hosted'], [runners[0], 'x64'],
    [runners[0], runners[0]], [runners[1]], [], runners[0],
  ]) {
    const data = evidence();
    data.jobs[0].labels = labels;
    assert.throws(() => verifyRows(data), /native_proof_job_not_verified/, JSON.stringify(labels));
  }
  assert.doesNotThrow(() => verifyRows(evidence()));
});

test('gate key uses the shared override and fallback without accepting a foreign signature', () => {
  const keyName = 'ADHDEV_PREVIEW_GATE_VERIFY_PUBLIC_KEY';
  const previous = process.env[keyName];
  try {
    process.env[keyName] = env[keyName];
    assert.doesNotThrow(() => approvedBinding({ ...env, [keyName]: '' }, ossSha));
    assert.throws(() => approvedBinding({ ...env, [keyName]: 'invalid key' }, ossSha), /verify_key_invalid/);
    delete process.env[keyName];
    // The committed fallback is a valid RSA key; only the synthetic signer's
    // signature should fail when neither override is present.
    assert.throws(() => approvedBinding({ ...env, [keyName]: undefined }, ossSha), /signature_mismatch/);
    assert.throws(() => approvedBinding({ ...env, [keyName]: ' ', GATE_ATTESTATION_SIGNATURE: '' }, ossSha), /untrusted_workflow_context/);
    assert.doesNotThrow(() => approvedBinding(env, ossSha));
  } finally {
    if (previous === undefined) delete process.env[keyName];
    else process.env[keyName] = previous;
  }
});

test('TCG fallback requires real Linux x64 AVX-512 evidence in both physical rows', () => {
  const data = evidence(['ineligible', 'ineligible']);
  assert.equal(verifyRows({ ...data, allowAllIneligible: true }), 'all-ineligible');
  data.receipts[0].system = 'unknown';
  data.receipts[0].avx512FlagCount = 0;
  assert.throws(() => verifyRows({ ...data, allowAllIneligible: true }), /native_proof_receipt_mismatch/);
});

test('TCG serial protocol rejects fake exit status, missing flags and duplicate markers', () => {
  const row = 'RC2-TCG Linux x86_64 v22.22.0 127 1 0 SIGILL 0 0';
  assert.equal(parseGuestResult(row + '\r\n').canarySignal, 'SIGILL');
  for (const bad of [
    row.replace('1 0 SIGILL', '0 0 SIGILL'), row.replace('SIGILL', '132'),
    row.replace('SIGILL', 'SIGSEGV'), row.replace('0 0', '0 1'),
    row + '\n' + row, JSON.stringify({ status: 'pass' }), '',
  ]) assert.throws(() => parseGuestResult(bad), /native_proof_tcg_guest_result_invalid/);
});

test('emulated proof binds the specific hosted attempt and observed SIGILL', () => {
  function fixture() {
    const job = {
      id: 85, name: 'RC2 TCG native verification (ubuntu-24.04)',
      status: 'completed', conclusion: 'success', head_sha: ossSha, run_id: Number(runId), run_attempt: 1,
      labels: ['ubuntu-24.04'], runner_group_name: 'GitHub Actions', runner_name: 'GitHub Actions 14',
      steps: ['Execute RC2 TCG native verification', 'Upload RC2 native verification receipt']
        .map(name => ({ name, conclusion: 'success' })),
    };
    const artifact = {
      id: 86, name: `rc2-tcg-${runId}-1`, expired: false, workflow_run: { id: Number(runId), head_sha: ossSha },
      digest: `sha256:${'a'.repeat(64)}`,
    };
    const receipt = {
      schema: 'rc2-hosted-tcg-v1', ...binding, runner: 'ubuntu-24.04', runnerName: job.runner_name,
      mode: 'emulated', accelerator: 'tcg', cpu: 'Haswell-noTSX', system: 'Linux', arch: 'x86_64',
      node: 'v22.22.0', abi: '127', flagsLineCount: 1, avx512FlagCount: 0,
      canarySignal: 'SIGILL', fullGateExit: 0, archiveConsumerExit: 0,
      kernelPackage: 'linux-image-6.8.0-100-generic', qemuVersion: 'QEMU emulator version 8.2.2',
      kernelSha256: 'a'.repeat(64), initramfsSha256: 'b'.repeat(64), canarySha256: createHash('sha256').update(canaryElf(true)).digest('hex'),
    };
    return { binding, physical: 'all-ineligible', jobs: [job], artifacts: [artifact], receipt, readReceipt: () => receipt };
  }
  assert.doesNotThrow(() => verifyEmulated(fixture()));
  for (const mutate of [
    data => { data.physical = 'physical'; }, data => { data.jobs[0].run_attempt = 2; },
    data => { data.jobs[0].labels.push('self-hosted'); }, data => { data.artifacts = []; },
    data => { data.receipt.avx512FlagCount = 1; }, data => { data.receipt.canarySignal = '132'; },
    data => { data.receipt.fullGateExit = 1; }, data => { data.receipt.canarySha256 = 'c'.repeat(64); }, data => { data.receipt.artifacts = []; },
    data => { data.receipt.cohortSha256 = 'wrong'; }, data => { data.receipt.ossSha = rootSha; },
  ]) {
    const data = fixture();
    mutate(data);
    assert.throws(() => verifyEmulated(data), /native_proof_tcg_/);
  }
  const data = fixture();
  data.artifacts = [];
  data.jobs[0].conclusion = 'skipped';
  data.physical = 'physical';
  assert.doesNotThrow(() => verifyEmulated(data));
});

test('fixed canary is a static x86-64 executable with the EVEX instruction at entry', () => {
  const elf = canaryElf(true);
  const control = canaryElf(false);
  assert.equal(elf.subarray(0, 7).toString('hex'), '7f454c46020101');
  assert.equal(elf.readUInt16LE(16), 2);
  assert.equal(elf.readUInt16LE(18), 62);
  assert.equal(elf.readUInt16LE(56), 1);
  assert.equal(elf.readUInt32LE(64), 1);
  assert.equal(elf.readUInt32LE(68), 5);
  const offset = Number(elf.readBigUInt64LE(24) - elf.readBigUInt64LE(80) + elf.readBigUInt64LE(72));
  assert.equal(offset, 120);
  assert.equal(elf.subarray(offset).toString('hex'), '62f17d48efc0b83c00000031ff0f05');
  assert.deepEqual(elf.subarray(offset + 6), control.subarray(offset));
});

test('a fresh RC proves the archive packed from this checkout, and only if it is the signed cohort entry', async () => {
  const { mkdtempSync, rmSync, readFileSync: read } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const bytes = Buffer.from('packed ghostty tarball');
  const entry = {
    name: '@adhdev/ghostty-vt-node',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    filesCount: 35,
  };
  const fresh = { ...binding, version: '1.0.83-rc.3', artifacts: [entry] };
  const notPublished = async () => null;
  const dir = mkdtempSync(join(tmpdir(), 'native-proof-'));
  try {
    let packedVersion = '';
    const archive = await __testing.obtainArchive(fresh, dir, { fetchRecord: notPublished, packLocal: async (v) => { packedVersion = v; return bytes; } });
    assert.equal(packedVersion, '1.0.83-rc.3');
    assert.deepEqual(read(archive), bytes);
    await assert.rejects(
      __testing.obtainArchive(fresh, mkdtempSync(join(tmpdir(), 'native-proof-')), { fetchRecord: notPublished, packLocal: async () => Buffer.from('other bytes') }),
      /ghostty_local_pack_mismatch/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

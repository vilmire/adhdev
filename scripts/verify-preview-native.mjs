import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeCiFindings } from '../packages/ghostty-vt-node/scripts/check-prebuilts.mjs';
import { resolveRootPreviewGateVerifyPublicKeyPem, verifyApprovedCohortDigests, withPinnedOssPreviewManifests } from './publish-preview-npm.mjs';
import { fetchRegistryVersionRecord } from './publish-stable-npm.mjs';

export const runners = ['ubuntu-24.04', 'ubuntu-26.04'];
const repo = 'vilmire/adhdev';
const workflow = '.github/workflows/publish-preview.yml';
// Any preview RC. The version, and the ghostty tarball bytes the proof must see, come from the
// gate-signed approved cohort (verifyApprovedCohortDigests below), not from constants pinned to one RC.
export const PREVIEW_VERSION_RE = /^\d+\.\d+\.\d+-rc\.\d+$/;
const ghostty = '@adhdev/ghostty-vt-node';
const expectedFile = 'ghostty.expected.json';
const ghosttyDir = 'packages/ghostty-vt-node';
const receiptFile = 'native-receipt.json';
const probeStep = 'Execute RC2 native verification';
const vmJob = 'RC2 TCG native verification (ubuntu-24.04)';
const vmStep = 'Execute RC2 TCG native verification';
const vmRunner = 'ubuntu-24.04';
const vmArtifact = runId => `rc2-tcg-${runId}-1`;
const uploadStep = 'Upload RC2 native verification receipt';
const hash = (algorithm, bytes, format = 'hex') => createHash(algorithm).update(bytes).digest(format);
const artifactName = (runner, runId) => `rc2-native-${runner}-${runId}-1`;
const probeJobName = runner => `RC2 native verification (${runner})`;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const run = (file, args, options = {}) => execFileSync(file, args, { stdio: 'inherit', ...options });

function cpuFlagRows(procCpuinfo) {
  return procCpuinfo.split('\n')
    .filter(line => /^flags[\t ]*:/.test(line))
    .map(line => line.slice(line.indexOf(':') + 1).trim().split(/\s+/).filter(Boolean));
}

function isAvx512(flag) {
  return flag.startsWith('avx512');
}

export function cpuEligibility(system, arch, procCpuinfo) {
  if (system !== 'Linux' || arch !== 'x86_64') return 'ineligible';
  const rows = cpuFlagRows(procCpuinfo);
  if (!rows.length || rows.some(flags => !flags.length)) return 'unavailable';
  return rows.some(flags => flags.some(isAvx512)) ? 'ineligible' : 'eligible';
}

export function approvedBinding(env, checkoutSha) {
  const { GITHUB_SHA: source, GITHUB_RUN_ID: runId, GATE_RUN_ID: gateRunId } = env;
  if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REPOSITORY_ID !== '1184511583'
    || env.GITHUB_REPOSITORY_OWNER_ID !== '5513793' || env.GITHUB_ACTOR !== 'vilmire'
    || env.GITHUB_ACTOR_ID !== '5513793' || env.GITHUB_TRIGGERING_ACTOR !== 'vilmire'
    || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main'
    || env.GITHUB_WORKFLOW_REF !== `${repo}/${workflow}@refs/heads/main`
    || env.GITHUB_WORKFLOW_SHA !== source || checkoutSha !== source || env.EXPECTED_OSS_SHA !== source
    || env.GITHUB_RUN_ATTEMPT !== '1' || !/^[1-9]\d*$/.test(runId ?? '')
    || !/^[1-9]\d*$/.test(gateRunId ?? '') || !PREVIEW_VERSION_RE.test(env.PREVIEW_VERSION ?? '')
    || !['all', 'daemon-core', 'standalone'].includes(env.NPM_PACKAGE)
    || !env.GATE_ATTESTATION_SIGNATURE?.trim()) {
    throw new Error('native_proof_untrusted_workflow_context');
  }
  const version = env.PREVIEW_VERSION;
  const manifest = JSON.parse(env.APPROVED_COHORT_JSON);
  verifyApprovedCohortDigests([], manifest, {
    previewVersion: version,
    rootSha: env.EXPECTED_ROOT_SHA,
    ossSha: source,
    npmPackage: env.NPM_PACKAGE,
    expectedGateRunId: gateRunId,
    gateAttestationSignature: env.GATE_ATTESTATION_SIGNATURE,
    gateVerifyPublicKeyPem: resolveRootPreviewGateVerifyPublicKeyPem(env.ADHDEV_PREVIEW_GATE_VERIFY_PUBLIC_KEY),
    verifyGateRun: true,
  });
  const artifacts = manifest.artifacts;
  const requiredCount = env.NPM_PACKAGE === 'standalone' ? 6 : 5;
  if (String(manifest.fullCohortGateEvidence.gateRunId) !== gateRunId
    || manifest.npmPackage !== env.NPM_PACKAGE
    || artifacts.length !== requiredCount || new Set(artifacts.map(item => item.name)).size !== requiredCount
    || artifacts.some(item => !Number.isSafeInteger(item.filesCount))) {
    throw new Error('native_proof_invalid_cohort_inventory');
  }
  const archive = artifacts.find(item => item.name === ghostty);
  if (manifest.version !== version || !archive || !/^[0-9a-f]{64}$/.test(archive.sha256 ?? '')
    || !/^sha512-[A-Za-z0-9+/]+=*$/.test(archive.integrity ?? '')) {
    throw new Error('native_proof_ghostty_cohort_entry_invalid');
  }
  return {
    repository: repo, workflow, workflowSha: source, runId, attempt: 1, gateRunId,
    rootSha: manifest.rootSha, ossSha: manifest.ossSha, version, npmPackage: manifest.npmPackage,
    cohortSha256: manifest.fullCohortGateEvidence.cohortAttestationSha256,
    artifacts: artifacts.map(({ name, sha256, integrity, filesCount }) => ({ name, sha256, integrity, filesCount })),
  };
}

function checkStatic() {
  if (git('status', '--porcelain', '--untracked-files=all', '--ignored', '--', `${ghosttyDir}/prebuilt`)) {
    throw new Error('native_proof_checkout_prebuilts_dirty');
  }
  run(process.execPath, [`${ghosttyDir}/scripts/prebuilt-manifest.mjs`, 'check', '--all-present']);
  run(process.execPath, [`${ghosttyDir}/scripts/ensure-prebuilt-sonames.mjs`, '--check']);
  const findings = nativeCiFindings();
  for (const [name, ok, detail] of findings) console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}: ${detail}`);
  if (findings.some(([, ok]) => !ok)) throw new Error('native_proof_checkout_ci_contract_failed');
  run(process.execPath, [`${ghosttyDir}/scripts/host-path-scan.mjs`]);
  run(process.execPath, [`${ghosttyDir}/scripts/scrub-gha-workspace-paths.mjs`, '--check']);
}

/**
 * The ghostty tarball the proof runs: the published one when this RC's ghostty is already on npm
 * (resuming a partial release), else packed from this exact checkout the same way the publisher packs
 * it (manifests pinned to the RC, `npm pack --ignore-scripts`). Either way its bytes must equal the
 * gate-signed cohort entry, so the proof and the publish are about the same archive.
 */
async function obtainArchive(binding, directory, { fetchRecord = fetchRegistryVersionRecord, packLocal = packLocalArchive } = {}) {
  const expected = binding.artifacts.find(item => item.name === ghostty);
  const version = binding.version;
  const record = await fetchRecord(ghostty, version);
  if (!record) {
    const bytes = await packLocal(version);
    if (hash('sha256', bytes) !== expected.sha256 || `sha512-${hash('sha512', bytes, 'base64')}` !== expected.integrity) {
      throw new Error('native_proof_ghostty_local_pack_mismatch');
    }
    const archive = join(directory, 'ghostty.tgz');
    writeFileSync(archive, bytes, { mode: 0o400, flag: 'wx' });
    return archive;
  }
  return downloadArchive(binding, directory, record, fetchRecord);
}

async function packLocalArchive(version) {
  const root = git('rev-parse', '--show-toplevel');
  const destination = mkdtempSync(join(process.env.RUNNER_TEMP || '/tmp', 'ghostty-pack-'));
  try {
    const packed = await withPinnedOssPreviewManifests(root, version, () => JSON.parse(execFileSync('npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', destination],
      { cwd: join(root, ghosttyDir), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })));
    if (!Array.isArray(packed) || packed.length !== 1 || !packed[0]?.filename) throw new Error('native_proof_ghostty_local_pack_failed');
    return readFileSync(join(destination, packed[0].filename));
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
}

async function downloadArchive(binding, directory, record, fetchRecord = fetchRegistryVersionRecord) {
  const expected = binding.artifacts.find(item => item.name === ghostty);
  const version = binding.version;
  const next = await fetchRecord(ghostty, 'next');
  const url = `https://registry.npmjs.org/${ghostty}/-/ghostty-vt-node-${version}.tgz`;
  if (record?.name !== ghostty || record.version !== version || record.dist?.tarball !== url
    || next?.version !== version || next.dist?.integrity !== expected.integrity
    || record.dist?.integrity !== expected.integrity) {
    throw new Error('native_proof_ghostty_registry_conflict');
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`native_proof_tarball_http_${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash('sha256', bytes) !== expected.sha256 || `sha512-${hash('sha512', bytes, 'base64')}` !== expected.integrity) {
    throw new Error('native_proof_ghostty_tarball_conflict');
  }
  const archive = join(directory, 'ghostty.tgz');
  writeFileSync(archive, bytes, { mode: 0o400, flag: 'wx' });
  return archive;
}

function checkArchive(archive, expected, directory, version) {
  const bytes = readFileSync(archive);
  if (hash('sha256', bytes) !== expected.sha256 || `sha512-${hash('sha512', bytes, 'base64')}` !== expected.integrity) {
    throw new Error('native_proof_ghostty_tarball_conflict');
  }
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  if (members.length !== expected.filesCount || new Set(members).size !== members.length) {
    throw new Error('native_proof_ghostty_files_count_mismatch');
  }
  run('tar', ['-xzf', archive, '-C', directory]);
  const installed = join(directory, 'package');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  if (manifest.name !== ghostty || manifest.version !== version) throw new Error('native_proof_ghostty_identity_mismatch');
  const consumerOptions = {
    cwd: directory,
    env: { PATH: process.env.PATH, HOME: directory, ADHDEV_CONFIG_DIR: directory },
  };
  // Run the archive's own full published host/API checks, including a real
  // loader require from the extracted package. The checkout gate runs separately.
  run(process.execPath, [join(installed, 'scripts/ensure-prebuilt-sonames.mjs'), '--check', '--load'], consumerOptions);
  run(process.execPath, [join(installed, 'scripts/check-prebuilts.mjs'), '--all-present'], consumerOptions);
}

export function assertRun(runData, binding) {
  if (String(runData?.id) !== binding.runId || runData.run_attempt !== binding.attempt
    || runData.head_sha !== binding.ossSha || runData.path !== workflow || runData.head_branch !== 'main'
    || runData.event !== 'workflow_dispatch' || runData.repository?.full_name !== repo
    || runData.head_repository?.full_name !== repo || runData.actor?.id !== 5513793
    || runData.triggering_actor?.id !== 5513793) {
    throw new Error('native_proof_run_mismatch');
  }
}

function hostedJob(job, runner) {
  return Array.isArray(job.labels) && !job.labels.includes('self-hosted')
    && job.labels.length === 1 && job.labels[0] === runner
    && job.runner_group_name === 'GitHub Actions' && job.runner_name?.startsWith('GitHub Actions ');
}

// ELF64 ET_EXEC, one RX PT_LOAD, entry immediately following its headers.
export function canaryElf(avx512) {
  const exit = Buffer.from('b83c00000031ff0f05', 'hex');
  const code = avx512 ? Buffer.concat([Buffer.from('62f17d48efc0', 'hex'), exit]) : exit;
  const elf = Buffer.alloc(120 + code.length);
  Buffer.from('7f454c4602010100', 'hex').copy(elf);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(62, 18);
  elf.writeUInt32LE(1, 20);
  elf.writeBigUInt64LE(0x400078n, 24);
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(1, 64);
  elf.writeUInt32LE(5, 68);
  elf.writeBigUInt64LE(0x400000n, 80);
  elf.writeBigUInt64LE(0x400000n, 88);
  elf.writeBigUInt64LE(BigInt(elf.length), 96);
  elf.writeBigUInt64LE(BigInt(elf.length), 104);
  elf.writeBigUInt64LE(4096n, 112);
  code.copy(elf, 120);
  return elf;
}

export function parseGuestResult(output) {
  const rows = output.split('\n').filter(line => line.startsWith('RC2-TCG '));
  const fields = rows[0]?.trim().split(' ');
  if (rows.length !== 1 || fields.length !== 10
    || fields.slice(1, 5).join(' ') !== 'Linux x86_64 v22.22.0 127'
    || !/^1$/.test(fields[5]) || fields[6] !== '0' || fields[7] !== 'SIGILL'
    || fields[8] !== '0' || fields[9] !== '0') {
    throw new Error('native_proof_tcg_guest_result_invalid');
  }
  return { system: fields[1], arch: fields[2], node: fields[3], abi: fields[4], flagsLineCount: Number(fields[5]),
    avx512FlagCount: Number(fields[6]), canarySignal: fields[7], fullGateExit: Number(fields[8]), archiveConsumerExit: Number(fields[9]) };
}

export function verifyEmulated({ binding, jobs, artifacts, readReceipt, physical }) {
  const matches = artifacts.filter(a => a.name.startsWith('rc2-tcg-'));
  const matchingJobs = jobs.filter(j => j.name === vmJob);
  if (physical === 'physical' && !matches.length && matchingJobs.length === 1 && matchingJobs[0].conclusion === 'skipped') return;
  const [job] = matchingJobs;
  const [artifact] = matches;
  if (physical !== 'all-ineligible' || matchingJobs.length !== 1 || matches.length !== 1
    || !Number.isSafeInteger(job.id) || job.id <= 0 || !hostedJob(job, vmRunner)
    || job.status !== 'completed' || job.conclusion !== 'success'
    || job.head_sha !== binding.ossSha || String(job.run_id) !== binding.runId || job.run_attempt !== binding.attempt
    || ![vmStep, uploadStep].every(name => job.steps?.filter(s => s.name === name && s.conclusion === 'success').length === 1)
    || artifact.name !== vmArtifact(binding.runId) || artifact.expired !== false
    || String(artifact.workflow_run?.id) !== binding.runId || artifact.workflow_run?.head_sha !== binding.ossSha
    || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '') || !Number.isSafeInteger(artifact.id) || artifact.id <= 0) {
    throw new Error('native_proof_tcg_unverified');
  }
  const receipt = readReceipt(artifact);
  const expected = { schema: 'rc2-hosted-tcg-v1', ...binding, runner: vmRunner, runnerName: job.runner_name,
    mode: 'emulated', accelerator: 'tcg', cpu: 'Haswell-noTSX', system: 'Linux', arch: 'x86_64',
    node: 'v22.22.0', abi: '127', flagsLineCount: 1, avx512FlagCount: 0,
    canarySignal: 'SIGILL', fullGateExit: 0, archiveConsumerExit: 0 };
  if (!Object.keys(expected).every(key => JSON.stringify(receipt?.[key]) === JSON.stringify(expected[key]))
    || !/^linux-image-[0-9.]+-[0-9]+-generic$/.test(receipt?.kernelPackage ?? '')
    || !/^QEMU emulator version [0-9.]+/.test(receipt?.qemuVersion ?? '')
    || !/^[a-f0-9]{64}$/.test(receipt?.kernelSha256 ?? '') || !/^[a-f0-9]{64}$/.test(receipt?.initramfsSha256 ?? '')
    || receipt?.canarySha256 !== hash('sha256', canaryElf(true))) {
    throw new Error('native_proof_tcg_receipt_mismatch');
  }
}

export function verifyRows({ binding, jobs, artifacts, readReceipt, allowAllIneligible = false }) {
  let passed = 0;
  const jobIds = new Set();
  const expectedNames = runners.map(runner => artifactName(runner, binding.runId));
  const receiptArtifacts = artifacts.filter(artifact => artifact.name.startsWith('rc2-native-'));
  if (receiptArtifacts.length !== runners.length || new Set(receiptArtifacts.map(artifact => artifact.id)).size !== runners.length
    || receiptArtifacts.some(artifact => !expectedNames.includes(artifact.name))) {
    throw new Error('native_proof_artifact_inventory_mismatch');
  }
  for (const runner of runners) {
    const matchingJobs = jobs.filter(job => job.name === probeJobName(runner));
    const job = matchingJobs[0];
    if (matchingJobs.length !== 1 || !Number.isSafeInteger(job.id) || job.id <= 0 || jobIds.has(job.id)
      || job.status !== 'completed' || job.conclusion !== 'success'
      || job.head_sha !== binding.ossSha || String(job.run_id) !== binding.runId || job.run_attempt !== binding.attempt
      || !hostedJob(job, runner)
      || ![probeStep, uploadStep].every(name => job.steps?.filter(step => step.name === name && step.conclusion === 'success').length === 1)) {
      throw new Error(`native_proof_job_not_verified: ${runner}`);
    }
    jobIds.add(job.id);
    const matching = receiptArtifacts.filter(artifact => artifact.name === artifactName(runner, binding.runId));
    const artifact = matching[0];
    if (matching.length !== 1 || artifact.expired !== false
      || String(artifact.workflow_run?.id) !== binding.runId
      || artifact.workflow_run?.head_sha !== binding.ossSha
      || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '')
      || !Number.isSafeInteger(artifact.id) || artifact.id <= 0) {
      throw new Error(`native_proof_artifact_not_verified: ${runner}`);
    }
    const receipt = readReceipt(artifact);
    const expected = { schema: 'rc2-hosted-native-v1', ...binding, runner, runnerName: job.runner_name };
    if (!Object.keys(expected).every(key => JSON.stringify(receipt?.[key]) === JSON.stringify(expected[key]))
      || receipt.node !== 'v22.22.0' || receipt.abi !== '127'
      || !Number.isSafeInteger(receipt.flagsLineCount) || receipt.flagsLineCount <= 0
      || !['pass', 'ineligible'].includes(receipt.status)
      || (receipt.status === 'pass' && (receipt.eligibility !== 'eligible'
        || receipt.fullGate !== true || receipt.archiveConsumer !== true
        || receipt.system !== 'Linux' || receipt.arch !== 'x86_64' || receipt.avx512FlagCount !== 0))
      || (receipt.status === 'ineligible' && (receipt.eligibility !== 'ineligible'
        || receipt.fullGate !== false || receipt.archiveConsumer !== false
        || receipt.system !== 'Linux' || receipt.arch !== 'x86_64'
        || !Number.isSafeInteger(receipt.avx512FlagCount) || receipt.avx512FlagCount <= 0))) {
      throw new Error(`native_proof_receipt_mismatch: ${runner}`);
    }
    if (receipt.status === 'pass') passed++;
  }
  if (!passed && !allowAllIneligible) throw new Error('native_proof_no_eligible_pass');
  return passed ? 'physical' : 'all-ineligible';
}

export function assertArtifactDigest(zip, digest) {
  if (`sha256:${hash('sha256', zip)}` !== digest) throw new Error('native_proof_artifact_digest_mismatch');
}

function githubApi(endpoint, options = {}) {
  return execFileSync('gh', ['api', endpoint], { maxBuffer: 2 * 1024 * 1024, ...options });
}

function verifyRunEvidence(binding, directory, mode) {
  const endpoint = `repos/${repo}/actions/runs/${binding.runId}`;
  const json = path => JSON.parse(githubApi(path));
  assertRun(json(endpoint), binding);
  const jobs = json(`${endpoint}/attempts/1/jobs?per_page=100`);
  const artifacts = json(`${endpoint}/artifacts?per_page=100`);
  if (jobs.total_count !== jobs.jobs.length || artifacts.total_count !== artifacts.artifacts.length) {
    throw new Error('native_proof_incomplete_listing');
  }
  const readReceipt = artifact => {
      const zip = githubApi(`repos/${repo}/actions/artifacts/${artifact.id}/zip`);
      assertArtifactDigest(zip, artifact.digest);
      const archive = join(directory, `${artifact.id}.zip`);
      writeFileSync(archive, zip, { mode: 0o400, flag: 'wx' });
      const members = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim();
      if (members !== receiptFile) throw new Error('native_proof_artifact_members_mismatch');
      return JSON.parse(execFileSync('unzip', ['-p', archive, receiptFile], { maxBuffer: 64 * 1024 }));
  };
  const evidence = { binding, jobs: jobs.jobs, artifacts: artifacts.artifacts, readReceipt };
  const physical = verifyRows({ ...evidence, allowAllIneligible: true });
  if (mode === 'classify') {
    if (artifacts.artifacts.some(a => a.name.startsWith('rc2-tcg-'))) throw new Error('native_proof_unexpected_tcg_artifact');
    writeFileSync(process.env.GITHUB_OUTPUT, `physical=${physical}\n`, { flag: 'a' });
  } else {
    verifyEmulated({ ...evidence, physical });
  }
}

async function main(mode) {
  if (mode === 'static') {
    checkStatic();
    return;
  }
  if (mode === 'guest-archive') {
    // The host wrote the cohort's expectation next to the archive (emulate mode below).
    const expected = JSON.parse(readFileSync(`/${expectedFile}`, 'utf8'));
    if (!PREVIEW_VERSION_RE.test(expected?.version ?? '')) throw new Error('native_proof_guest_expectation_invalid');
    checkArchive('/ghostty.tgz', expected, '/tmp/consumer', expected.version);
    return;
  }
  const binding = approvedBinding(process.env, git('rev-parse', 'HEAD'));
  const directory = mkdtempSync(join(process.env.RUNNER_TEMP, 'rc2-native-'));
  try {
    if (mode === 'verify' || mode === 'classify') {
      verifyRunEvidence(binding, directory, mode);
      return;
    }
    const runner = process.env.NATIVE_RUNNER_LABEL;
    if (mode === 'emulate') {
      if (runner !== vmRunner || process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
        || process.version !== 'v22.22.0' || !process.env.RUNNER_NAME) throw new Error('native_proof_invalid_tcg_context');
      const expected = binding.artifacts.find(item => item.name === ghostty);
      await obtainArchive(binding, directory);
      writeFileSync(join(directory, expectedFile), JSON.stringify({
        version: binding.version, sha256: expected.sha256, integrity: expected.integrity, filesCount: expected.filesCount,
      }), { mode: 0o444, flag: 'wx' });
      writeFileSync(join(directory, 'avx512'), canaryElf(true), { mode: 0o500, flag: 'wx' });
      writeFileSync(join(directory, 'control'), canaryElf(false), { mode: 0o500, flag: 'wx' });
      const output = execFileSync('bash', ['scripts/verify-preview-native-tcg.sh', directory, binding.ossSha], {
        encoding: 'utf8', timeout: 9 * 60_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
        env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: directory, LANG: 'C', LC_ALL: 'C' },
      });
      const guest = parseGuestResult(output);
      const receipts = {
        schema: 'rc2-hosted-tcg-v1', ...binding, runner, runnerName: process.env.RUNNER_NAME,
        mode: 'emulated', accelerator: 'tcg', cpu: 'Haswell-noTSX', ...guest,
        kernelPackage: readFileSync(join(directory, 'kernel-package'), 'utf8').trim(),
        qemuVersion: readFileSync(join(directory, 'qemu-version'), 'utf8').split('\n')[0],
        kernelSha256: hash('sha256', readFileSync(join(directory, 'vmlinuz'))),
        initramfsSha256: hash('sha256', readFileSync(join(directory, 'guest.cpio.gz'))),
        canarySha256: hash('sha256', readFileSync(join(directory, 'guest', 'avx512'))),
      };
      console.log('RC2 emulated TCG full gate and archive consumer passed after a real SIGILL canary');
      writeFileSync(join(process.env.RUNNER_TEMP, receiptFile), JSON.stringify(receipts), { mode: 0o400, flag: 'wx' });
      return;
    }
    if (mode !== 'probe' || !runners.includes(runner) || process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
      || process.version !== 'v22.22.0' || !process.env.RUNNER_NAME) {
      throw new Error('native_proof_invalid_probe_context');
    }
    const system = execFileSync('uname', ['-s'], { encoding: 'utf8' }).trim();
    const arch = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
    const cpuinfo = readFileSync('/proc/cpuinfo', 'utf8');
    const eligibility = cpuEligibility(system, arch, cpuinfo);
    const flagRows = cpuFlagRows(cpuinfo);
    const flagsLineCount = flagRows.length;
    const avx512FlagCount = flagRows.flat().filter(isAvx512).length;
    console.log(`${runner}: ${system}/${arch}, ${eligibility}`);
    if (eligibility === 'unavailable') throw new Error('native_proof_cpu_flags_unavailable');
    const eligible = eligibility === 'eligible';
    if (eligible) {
      run('bash', [`${ghosttyDir}/scripts/check-release-prebuilts.sh`]);
      const archive = await obtainArchive(binding, directory);
      checkArchive(archive, binding.artifacts.find(item => item.name === ghostty), directory, binding.version);
    }
    const receipt = {
      schema: 'rc2-hosted-native-v1', ...binding, runner, runnerName: process.env.RUNNER_NAME,
      system, arch, eligibility, flagsLineCount, avx512FlagCount, node: process.version, abi: process.versions.modules,
      status: eligible ? 'pass' : 'ineligible', fullGate: eligible, archiveConsumer: eligible,
    };
    writeFileSync(join(process.env.RUNNER_TEMP, receiptFile), JSON.stringify(receipt), { mode: 0o400, flag: 'wx' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export const __testing = { obtainArchive };

#!/usr/bin/env node
/**
 * Guarded OIDC Trusted Publishing helper for OSS preview RC releases (`oss/.github/workflows/publish-preview.yml`).
 *
 * Addresses R1, R3, R4, R5, R7:
 *   - Runs inside `vilmire/adhdev` (`oss`), where every OSS package's `repository.url`
 *     (`https://github.com/vilmire/adhdev.git`) matches the GitHub Actions OIDC publisher repository.
 *   - Requires an owner dispatch on main and verifies the npm-preview
 *     environment's exact main branch policy and disabled admin bypass.
 *   - Temporarily pins the selected OSS preview packages (`@adhdev/ghostty-vt-node`, `@adhdev/mesh-shared`,
 *     `@adhdev/session-host-core`, `@adhdev/daemon-core`, plus `@adhdev/daemon-standalone` when selected)
 *     to `--preview-version X.Y.Z-rc.N` and pins their sibling `@adhdev/*` dependencies to `X.Y.Z-rc.N`.
 *   - Builds all OSS workspace dependencies with `ADHDEV_BUILD_CHANNEL=preview`, packs immutable `.tgz` archives
 *     with `--ignore-scripts` (`chmod 0o400`), and runs full frozen-tarball gates BEFORE the first upload (`R5`):
 *       1. Archive structure & member inventory validation (`npmArchiveFiles` USTAR/gzip parser, bin presence,
 *          no `file:`/`link:`/`workspace:` dependencies, exact sibling RC pin)
 *       2. Full archive member prescan (every filename, UTF-8/NUL-stripped/UTF-16LE/BE content, and decoded `.map`
 *          `sources`/`sourceRoot`/`sourcesContent` scanned for personal paths, hostnames, and secret patterns;
 *          plus exact SHA-256 verification against `--approved-cohort-json` when handed off from Root)
 *       3. Frozen tarball preview channel stamp verification (`assertFrozenOssPreviewStamps` inspects the packed `.tgz`
 *          members directly rather than mutable build folders)
 *       4. Isolated consumer install, bin probe, native addon load (`better-sqlite3`, `node-pty`, `@adhdev/ghostty-vt-node`),
 *          and standalone daemon boot smoke outside the workspace (`checkFrozenOssPreviewCohort`)
 *   - Verifies reviewed-byte idempotency (`dist.integrity` match on HTTP 200 vs 404), waits for registry availability
 *     WITH exact `dist.integrity` verification in dependency order, publishes/tags `next` via OIDC (`npm@11.21.0+`),
 *     and polls post-write registry readback (`verifyRegistryPublicationReadback`) to confirm both `dist.integrity`
 *     and `dist-tags.next === previewVersion` after every CLI exit (`R7`).
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPublicKey, createSign, createVerify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { findLeaks } from '../packages/daemon-core/src/git/personal-paths.mjs';
import {
  EXPECTED_REPO,
  EXPECTED_REPO_URL,
  EXPECTED_OWNER_LOGIN,
  EXPECTED_OWNER_ID,
  REGISTRY,
  computeHashes,
  sanitizeOidcPublishEnv,
  assertOidcAmbientCredentials,
  fetchRegistryVersionRecord,
  verifyProtectedEnvironmentGate,
  verifyRegistryPublicationReadback,
  defaultGhApiJson,
} from './publish-stable-npm.mjs';

export const PREVIEW_VERSION_RE = /^\d+\.\d+\.\d+-rc\.\d+$/;
export const EXPECTED_PREVIEW_ENVIRONMENT = 'npm-preview';
const EXPECTED_PREVIEW_WORKFLOW_REF = `${EXPECTED_REPO}/.github/workflows/publish-preview.yml@refs/heads/main`;
export const OSS_PREVIEW_COHORT = Object.freeze([
  { slug: 'ghostty-vt-node', name: '@adhdev/ghostty-vt-node', dir: 'packages/ghostty-vt-node', prerequisites: [] },
  { slug: 'mesh-shared', name: '@adhdev/mesh-shared', dir: 'packages/mesh-shared', prerequisites: [] },
  { slug: 'session-host-core', name: '@adhdev/session-host-core', dir: 'packages/session-host-core', prerequisites: [] },
  { slug: 'daemon-core', name: '@adhdev/daemon-core', dir: 'packages/daemon-core', prerequisites: ['@adhdev/ghostty-vt-node', '@adhdev/mesh-shared', '@adhdev/session-host-core'] },
  { slug: 'daemon-standalone', name: '@adhdev/daemon-standalone', dir: 'packages/daemon-standalone', prerequisites: ['@adhdev/ghostty-vt-node', '@adhdev/session-host-core', '@adhdev/daemon-core'] },
].map(Object.freeze));

const PREVIEW_PACKAGE_NAMES = new Set(OSS_PREVIEW_COHORT.map((p) => p.name));
const EMPTY_BUILD_CHANNEL_STAMP = 'true ? "" : void 0';
const PREVIEW_BUILD_CHANNEL_STAMP = 'true ? "preview" : void 0';

const SECRET_PATTERNS = [
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
  /\b(?:npm_[A-Za-z0-9]{36,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/,
  /\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{24,}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[A-Za-z0-9-]{24,})\b/,
  /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/,
  /(?:["']?[A-Za-z0-9_]*(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)[A-Za-z0-9_]*["']?\s*[:=]\s*["'])[A-Za-z0-9_+/=-]{24,}["']/i,
  /(?:^|[\s"'/:])(?:_authToken|_auth|aws_secret_access_key)\s*[:=]\s*["']?[A-Za-z0-9_+./=-]{24,}/im,
  /\bBearer\s+[A-Za-z0-9_.+/=-]{24,}/i,
];

const FATAL_BOOT_PATTERNS = [
  /\[DAEMON-CRASH\]/,
  /\b(?:uncaughtException|unhandledRejection)\b/,
  /Cannot assign to read only property|object is not extensible|Cannot redefine property/,
  /Cannot find module|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED/,
  /^Fatal error:/m,
];

const safeArchivePath = (name) => /^package\//.test(name)
  && !/[\\\x00-\x1f\x7f]/.test(name)
  && name.split('/').every((part) => part && part !== '.' && part !== '..');
const headerString = (header, start, end) => header.subarray(start, end).toString('utf8').split('\0')[0];

export function parseNpmArchiveFiles(bytes, { onMetadata = () => {} } = {}) {
  const fail = () => { throw new Error('release_archive_invalid'); };
  const archive = gunzipSync(bytes, { maxOutputLength: 512 * 1024 * 1024 });
  const files = new Map();
  let extended = {};
  let ended = false;
  for (let offset = 0; offset < archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.length !== 512) fail();
    offset += 512;
    if (header.every((byte) => byte === 0)) {
      if (offset + 512 > archive.length || !archive.subarray(offset).every((byte) => byte === 0) || Object.keys(extended).length) fail();
      ended = true;
      break;
    }
    onMetadata(header);
    const octal = (start, end) => {
      const value = headerString(header, start, end).trim();
      if (!/^[0-7]+$/.test(value)) fail();
      const number = Number.parseInt(value, 8);
      if (!Number.isSafeInteger(number)) fail();
      return number;
    };
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (checksum !== octal(148, 156) || headerString(header, 257, 263) !== 'ustar') fail();
    const size = octal(124, 136);
    const type = String.fromCharCode(header[156]);
    if (offset + Math.ceil(size / 512) * 512 > archive.length) fail();
    const content = archive.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === 'x') {
      onMetadata(content);
      if (Object.keys(extended).length) fail();
      for (let cursor = 0; cursor < content.length;) {
        const space = content.indexOf(32, cursor);
        const lengthText = content.subarray(cursor, space).toString();
        if (space < cursor || !/^[1-9][0-9]*$/.test(lengthText)) fail();
        const length = Number(lengthText);
        const end = cursor + length;
        if (!Number.isSafeInteger(end) || end > content.length || end <= space + 1 || content[end - 1] !== 10) fail();
        const record = content.subarray(space + 1, end - 1).toString();
        const equals = record.indexOf('=');
        if (equals < 1) fail();
        const key = record.slice(0, equals);
        if (!['path', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(key) || key in extended) fail();
        extended[key] = record.slice(equals + 1);
        cursor = end;
      }
      continue;
    }
    const prefix = headerString(header, 345, 500);
    const name = extended.path ?? `${prefix ? `${prefix}/` : ''}${headerString(header, 0, 100)}`;
    extended = {};
    if (!safeArchivePath(name) || files.has(name) || !['0', '\0'].includes(type) || headerString(header, 157, 257)) fail();
    files.set(name, content);
  }
  if (!ended || files.size === 0 || !files.has('package/package.json')) fail();
  return files;
}

export function scanOssPreviewArchiveText(text) {
  const input = text.replaceAll('personal-paths-allow: generic-word', '');
  if (findLeaks(input).length > 0 || SECRET_PATTERNS.some((pattern) => pattern.test(input))) {
    throw new Error('release_prescan_finding');
  }
}

export function prescanFrozenOssTarball(bytes, { customScanner = null } = {}) {
  const scanMember = (name, buf) => {
    if (customScanner) {
      customScanner.scan(name, buf);
      return;
    }
    scanOssPreviewArchiveText(name);
    scanOssPreviewArchiveText(buf.toString('utf8'));
    scanOssPreviewArchiveText(buf.toString('utf8').replaceAll('\0', ''));
    scanOssPreviewArchiveText(buf.toString('utf16le'));
    const swapped = Buffer.from(buf.subarray(0, buf.length - (buf.length % 2)));
    scanOssPreviewArchiveText(swapped.swap16().toString('utf16le'));
    if (name.endsWith('.map')) {
      let map;
      try { map = JSON.parse(buf.toString('utf8')); } catch { throw new Error('release_prescan_map_invalid'); }
      const visit = (value) => {
        if (typeof value === 'string') scanOssPreviewArchiveText(value);
        else if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') {
          Object.entries(value).forEach(([k, v]) => {
            scanOssPreviewArchiveText(k);
            visit(v);
          });
        }
      };
      visit(map);
      if (map.version !== 3 || (!Array.isArray(map.sources) && !Array.isArray(map.sections))) {
        throw new Error('release_prescan_map_invalid');
      }
    }
  };

  const members = parseNpmArchiveFiles(bytes, {
    onMetadata: (metaBytes) => scanMember('package/archive-metadata', metaBytes),
  });
  let files = 0;
  let maps = 0;
  for (const [name, content] of members) {
    scanMember(name, content);
    files += 1;
    if (name.endsWith('.map')) maps += 1;
  }
  return { members, files, maps };
}

export function assertFrozenOssPreviewStamps(packedRecords) {
  for (const record of packedRecords) {
    const members = parseNpmArchiveFiles(readFileSync(record.archivePath));
    if (record.slug === 'daemon-core' || record.slug === 'daemon-standalone') {
      const distBytes = members.get('package/dist/index.js');
      if (!distBytes) throw new Error(`release_frozen_dist_missing: ${record.name}`);
      const distText = distBytes.toString('utf8');
      if (distText.includes(EMPTY_BUILD_CHANNEL_STAMP) || !distText.includes(PREVIEW_BUILD_CHANNEL_STAMP)) {
        throw new Error(`release_frozen_preview_stamp_missing: ${record.name}`);
      }
    }
    if (record.slug === 'daemon-standalone') {
      const vendorBytes = members.get('package/vendor/mcp-server/index.js');
      if (!vendorBytes || vendorBytes.toString('utf8').includes(EMPTY_BUILD_CHANNEL_STAMP) || !vendorBytes.toString('utf8').includes(PREVIEW_BUILD_CHANNEL_STAMP)) {
        throw new Error(`release_frozen_vendor_preview_stamp_missing: ${record.name}`);
      }
    }
  }
}

const FULL_PREVIEW_COHORT_NAMES = [
  '@adhdev/ghostty-vt-node',
  '@adhdev/mesh-shared',
  '@adhdev/session-host-core',
  '@adhdev/daemon-core',
  'adhdev',
];

export function computeApprovedCohortAttestation({
  version,
  channel = 'preview',
  distTag = 'next',
  rootSha,
  ossSha,
  npmPackage = 'all',
  artifacts,
}) {
  const ordered = [...(Array.isArray(artifacts) ? artifacts : [])]
    .map((a) => ({
      name: String(a?.name ?? ''),
      sha256: String(a?.sha256 ?? ''),
      integrity: String(a?.integrity ?? ''),
      filesCount: Number(a?.filesCount ?? 0),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const canonicalPayload = JSON.stringify({
    schema: 'adhdev-preview-full-cohort-gate-v1',
    version: String(version ?? ''),
    channel: String(channel ?? ''),
    distTag: String(distTag ?? ''),
    rootSha: String(rootSha ?? ''),
    ossSha: String(ossSha ?? ''),
    npmPackage: String(npmPackage ?? 'all'),
    artifacts: ordered,
  });
  return createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

export const EXPECTED_ROOT_REPO = 'vilmire/adhdev-cloud';
export const EXPECTED_ROOT_PREVIEW_WORKFLOW = '.github/workflows/deploy-preview.yml';
export const EXPECTED_ROOT_GATE_JOB_NAME = 'preflight-preview';
export const EXPECTED_ROOT_GATE_STEP_NAME = 'Freeze and gate full 5-package preview cohort BEFORE any npm publish';
export const EXPECTED_ROOT_GATE_ARTIFACT_NAME = 'approved-preview-cohort-gate';

// Official ADHDev Root preview cohort gate verification public key (RSA-2048 SPKI PEM).
// Verifies detached signatures (`gate_attestation_signature`) emitted by the
// designated Root `preflight-preview` full-cohort gate or owner handoff without
// requiring OSS `github.token` to read private `vilmire/adhdev-cloud` Actions endpoints (R5, R10, R11).
// May also be overridden at runtime via vars.ADHDEV_PREVIEW_GATE_VERIFY_PUBLIC_KEY.
export const ROOT_PREVIEW_GATE_VERIFY_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvFW+opwsoDaMx6/HKdY1',
  '39pkG7D4HFuOheCCTXe+rYE2lX+xVAK8ctSaxdcwp0YhNIkvFGfYcVgPiADDxKqz',
  'MIBUEQ1nlNhUJcp7V+GBvbRjjz/tTho4tQrbtp/X1pO5OmaeTlJCO/inMKiTLXlF',
  'yGrpNIJiEt+YA6iO6c6qchyI1Y0sWkvJJVLxZFe3jKMKp9zyaWSTsqpy7eDT+3TM',
  'i3aKzLlb/EPFjzl0by91/Y9E41MUHXI+89CsKB6enE5gPou81t7JsNX1EXlU4LXP',
  '6k2sB10uChpz2iF7yFPM/HwHYN00NNlQOgtDUgCsoU4v88AJBH3iRhdSRJsSgSZv',
  'DwIDAQAB',
  '-----END PUBLIC KEY-----',
].join('\n');

export function resolveRootPreviewGateVerifyPublicKeyPem(overridePublicKeyPem = '') {
  const candidate = String(overridePublicKeyPem || process.env.ADHDEV_PREVIEW_GATE_VERIFY_PUBLIC_KEY || '').trim();
  return candidate || ROOT_PREVIEW_GATE_VERIFY_PUBLIC_KEY_PEM;
}

export function assertValidRootCohortGateVerifyPublicKey(
  publicKeyPem = resolveRootPreviewGateVerifyPublicKeyPem(),
) {
  let keyObj;
  try {
    keyObj = createPublicKey(publicKeyPem);
  } catch (err) {
    throw new Error(
      `approved_cohort_gate_verify_key_invalid: failed to parse RSA SPKI verification public key (${err?.message || err})`,
    );
  }
  const modulusLength = Number(keyObj?.asymmetricKeyDetails?.modulusLength ?? 0);
  if (keyObj?.type !== 'public' || keyObj?.asymmetricKeyType !== 'rsa' || modulusLength < 2048) {
    throw new Error(
      `approved_cohort_gate_verify_key_invalid: expected RSA >=2048-bit public key (got type=${keyObj?.asymmetricKeyType || '<unknown>'}, modulusLength=${modulusLength})`,
    );
  }
  return keyObj;
}

export function buildCanonicalRootCohortGateStatement({
  gateRunId,
  cohortAttestationSha256,
}) {
  if (!gateRunId || !/^[1-9][0-9]{0,19}$/.test(String(gateRunId))) {
    throw new Error(
      `approved_cohort_gate_run_id_required: OSS preview OIDC publish requires a numeric designated full-cohort gate run ID (got ${gateRunId || '<unset>'})`,
    );
  }
  if (!cohortAttestationSha256 || !/^[0-9a-f]{64}$/.test(String(cohortAttestationSha256))) {
    throw new Error(
      `approved_cohort_attestation_invalid: cohortAttestationSha256 must be a 64-char lowercase hex SHA-256 digest (got ${cohortAttestationSha256 || '<unset>'})`,
    );
  }
  return JSON.stringify({
    schema: 'adhdev-preview-full-cohort-gate-statement-v1',
    repository: EXPECTED_ROOT_REPO,
    workflow: EXPECTED_ROOT_PREVIEW_WORKFLOW,
    job: EXPECTED_ROOT_GATE_JOB_NAME,
    step: EXPECTED_ROOT_GATE_STEP_NAME,
    gateRunId: String(gateRunId),
    cohortAttestationSha256: String(cohortAttestationSha256),
  });
}

export function signRootCohortGateStatement({
  gateRunId,
  cohortAttestationSha256,
  privateKeyPem,
}) {
  if (!privateKeyPem || typeof privateKeyPem !== 'string' || !privateKeyPem.includes('PRIVATE KEY')) {
    throw new Error('approved_cohort_gate_signing_key_required: privateKeyPem is required to sign the canonical Root cohort gate statement');
  }
  const statement = buildCanonicalRootCohortGateStatement({ gateRunId, cohortAttestationSha256 });
  const signer = createSign('RSA-SHA256');
  signer.update(statement, 'utf8');
  signer.end();
  return signer.sign(privateKeyPem, 'base64');
}

export function verifyRootCohortGateSignature({
  gateRunId,
  cohortAttestationSha256,
  signatureBase64,
  publicKeyPem = resolveRootPreviewGateVerifyPublicKeyPem(),
}) {
  const statement = buildCanonicalRootCohortGateStatement({ gateRunId, cohortAttestationSha256 });
  if (!signatureBase64 || typeof signatureBase64 !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(signatureBase64.trim())) {
    throw new Error(
      'approved_cohort_gate_signature_required: OSS preview OIDC publish requires a valid base64 detached RSA-SHA256 gate_attestation_signature binding gate_run_id to the full cohort manifest',
    );
  }
  const resolvedKeyPem = resolveRootPreviewGateVerifyPublicKeyPem(publicKeyPem);
  let valid = false;
  try {
    const keyObj = assertValidRootCohortGateVerifyPublicKey(resolvedKeyPem);
    const verifier = createVerify('RSA-SHA256');
    verifier.update(statement, 'utf8');
    verifier.end();
    valid = verifier.verify(keyObj, Buffer.from(signatureBase64.trim(), 'base64'));
  } catch (err) {
    throw new Error(`approved_cohort_gate_signature_invalid: cryptographic signature verification failed (${err?.message || err})`);
  }
  if (!valid) {
    throw new Error(
      `approved_cohort_gate_signature_mismatch: gate_attestation_signature does not match gateRunId=${gateRunId} and cohortAttestationSha256=${cohortAttestationSha256}`,
    );
  }
  return { gateRunId: String(gateRunId), cohortAttestationSha256: String(cohortAttestationSha256) };
}

export function assertPreviewCohortManifestMatchesExpected(actualCohort, expectedCohort) {
  if (!actualCohort || typeof actualCohort !== 'object' || !expectedCohort || typeof expectedCohort !== 'object') {
    throw new Error('approved_cohort_manifest_required: both actual and expected cohort manifests are required for exact binding verification');
  }
  if (String(actualCohort.version ?? '') !== String(expectedCohort.version ?? '')) {
    throw new Error(`approved_cohort_gate_manifest_mismatch: gate manifest version (${actualCohort.version}) != requested version (${expectedCohort.version})`);
  }
  if (String(actualCohort.channel ?? '') !== String(expectedCohort.channel ?? '') || String(actualCohort.distTag ?? '') !== String(expectedCohort.distTag ?? '')) {
    throw new Error(`approved_cohort_gate_manifest_mismatch: gate manifest channel/distTag (${actualCohort.channel}/${actualCohort.distTag}) != requested (${expectedCohort.channel}/${expectedCohort.distTag})`);
  }
  if (String(actualCohort.rootSha ?? '') !== String(expectedCohort.rootSha ?? '')) {
    throw new Error(`approved_cohort_gate_manifest_mismatch: gate manifest rootSha (${actualCohort.rootSha}) != requested rootSha (${expectedCohort.rootSha})`);
  }
  if (String(actualCohort.ossSha ?? '') !== String(expectedCohort.ossSha ?? '')) {
    throw new Error(`approved_cohort_gate_manifest_mismatch: gate manifest ossSha (${actualCohort.ossSha}) != requested ossSha (${expectedCohort.ossSha})`);
  }
  if (
    actualCohort.npmPackage
    && expectedCohort.npmPackage
    && actualCohort.npmPackage !== expectedCohort.npmPackage
    && !(actualCohort.npmPackage === 'all' && expectedCohort.npmPackage === 'daemon-cloud')
  ) {
    throw new Error(`approved_cohort_gate_manifest_mismatch: gate manifest npmPackage (${actualCohort.npmPackage}) != requested npmPackage (${expectedCohort.npmPackage})`);
  }
  const actualList = Array.isArray(actualCohort.artifacts) ? actualCohort.artifacts : [];
  const expectedList = Array.isArray(expectedCohort.artifacts) ? expectedCohort.artifacts : [];
  const actualAttestation = computeApprovedCohortAttestation({
    version: actualCohort.version,
    channel: actualCohort.channel,
    distTag: actualCohort.distTag,
    rootSha: actualCohort.rootSha,
    ossSha: actualCohort.ossSha,
    npmPackage: actualCohort.npmPackage || expectedCohort.npmPackage || 'all',
    artifacts: actualList,
  });
  const expectedAttestation = computeApprovedCohortAttestation({
    version: expectedCohort.version,
    channel: expectedCohort.channel,
    distTag: expectedCohort.distTag,
    rootSha: expectedCohort.rootSha,
    ossSha: expectedCohort.ossSha,
    npmPackage: expectedCohort.npmPackage || actualCohort.npmPackage || 'all',
    artifacts: expectedList,
  });
  if (
    actualAttestation !== expectedAttestation
    || actualCohort?.fullCohortGateEvidence?.cohortAttestationSha256 !== expectedAttestation
    || expectedCohort?.fullCohortGateEvidence?.cohortAttestationSha256 !== expectedAttestation
  ) {
    throw new Error(
      `approved_cohort_gate_manifest_mismatch: gate manifest attestation (${actualAttestation}) does not match requested cohort manifest attestation (${expectedAttestation})`,
    );
  }
  return true;
}

export function verifyRootCohortGateWorkflowRun({
  gateRunId,
  expectedRootSha,
  expectedCohort = null,
  expectedAttestationSha256 = '',
  ghApiJson = defaultGhApiJson,
}) {
  if (!gateRunId || !/^[1-9][0-9]{0,19}$/.test(String(gateRunId))) {
    throw new Error(
      `approved_cohort_gate_run_id_required: OSS preview OIDC publish requires a numeric designated full-cohort gate run ID (got ${gateRunId || '<unset>'})`,
    );
  }
  const runData = ghApiJson(`repos/${EXPECTED_ROOT_REPO}/actions/runs/${gateRunId}`);
  if (
    !runData
    || String(runData.id) !== String(gateRunId)
    || runData.path !== EXPECTED_ROOT_PREVIEW_WORKFLOW
    || runData.head_sha !== expectedRootSha
    || runData.event !== 'workflow_dispatch'
    || runData.head_branch !== 'main'
    || runData?.repository?.full_name !== EXPECTED_ROOT_REPO
    || runData?.head_repository?.full_name !== EXPECTED_ROOT_REPO
    || (String(runData?.triggering_actor?.id ?? '') !== String(EXPECTED_OWNER_ID)
      && runData?.triggering_actor?.login !== EXPECTED_OWNER_LOGIN
      && String(runData?.actor?.id ?? '') !== String(EXPECTED_OWNER_ID)
      && runData?.actor?.login !== EXPECTED_OWNER_LOGIN)
  ) {
    throw new Error(
      `approved_cohort_gate_run_provenance_mismatch: gate run ${gateRunId} does not match ${EXPECTED_ROOT_REPO} ${EXPECTED_ROOT_PREVIEW_WORKFLOW} on main at ${expectedRootSha}`,
    );
  }
  const jobsData = ghApiJson(`repos/${EXPECTED_ROOT_REPO}/actions/runs/${gateRunId}/jobs?per_page=100`);
  const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : [];
  const gateJob = jobs.find((j) => j?.name === EXPECTED_ROOT_GATE_JOB_NAME);
  if (
    !gateJob
    || gateJob.head_sha !== expectedRootSha
    || gateJob.status !== 'completed'
    || gateJob.conclusion !== 'success'
  ) {
    throw new Error(
      `approved_cohort_gate_job_unverified: gate run ${gateRunId} job "${EXPECTED_ROOT_GATE_JOB_NAME}" did not complete with conclusion=success at ${expectedRootSha}`,
    );
  }
  const steps = Array.isArray(gateJob.steps) ? gateJob.steps : [];
  const gateStep = steps.find((s) => s?.name === EXPECTED_ROOT_GATE_STEP_NAME);
  if (!gateStep || gateStep.conclusion !== 'success') {
    throw new Error(
      `approved_cohort_gate_step_unverified: gate run ${gateRunId} job "${EXPECTED_ROOT_GATE_JOB_NAME}" step "${EXPECTED_ROOT_GATE_STEP_NAME}" did not succeed`,
    );
  }
  if (expectedCohort || expectedAttestationSha256) {
    const gatedManifest = ghApiJson(`repos/${EXPECTED_ROOT_REPO}/actions/runs/${gateRunId}/approved-preview-cohort-gate`);
    if (!gatedManifest || typeof gatedManifest !== 'object') {
      throw new Error(
        `approved_cohort_gate_manifest_unverified: gate run ${gateRunId} did not produce authenticated ${EXPECTED_ROOT_GATE_ARTIFACT_NAME} manifest evidence`,
      );
    }
    if (
      gatedManifest?.fullCohortGateEvidence?.gateRunId
      && String(gatedManifest.fullCohortGateEvidence.gateRunId) !== String(gateRunId)
    ) {
      throw new Error(
        `approved_cohort_gate_manifest_run_mismatch: gate run ${gateRunId} manifest recorded gateRunId=${gatedManifest.fullCohortGateEvidence.gateRunId}`,
      );
    }
    if (expectedCohort) {
      assertPreviewCohortManifestMatchesExpected(gatedManifest, expectedCohort);
    }
    if (
      expectedAttestationSha256
      && gatedManifest?.fullCohortGateEvidence?.cohortAttestationSha256 !== expectedAttestationSha256
    ) {
      throw new Error(
        `approved_cohort_gate_manifest_mismatch: gate run ${gateRunId} cohortAttestationSha256 (${gatedManifest?.fullCohortGateEvidence?.cohortAttestationSha256 || '<unset>'}) != expected (${expectedAttestationSha256})`,
      );
    }
  }
  return { gateRunId: String(gateRunId), headSha: expectedRootSha };
}

export function verifyApprovedCohortDigests(packedRecords, approvedCohort, {
  previewVersion = '',
  ossSha = '',
  rootSha = '',
  npmPackage = 'all',
  expectedGateRunId = '',
  gateAttestationSignature = '',
  gateVerifyPublicKeyPem = resolveRootPreviewGateVerifyPublicKeyPem(),
  ghApiJson = null,
  verifyGateRun = false,
} = {}) {
  if (!approvedCohort || typeof approvedCohort !== 'object') {
    throw new Error('approved_cohort_manifest_required: OSS preview OIDC publish requires a pre-validated approved_cohort_json manifest from the full frozen cohort gate');
  }
  if (!approvedCohort.version || !/^\d+\.\d+\.\d+-rc\.\d+$/.test(String(approvedCohort.version))) {
    throw new Error(`approved_cohort_version_missing: approved cohort manifest must declare an exact X.Y.Z-rc.N version (got ${approvedCohort.version || '<unset>'})`);
  }
  if (previewVersion && approvedCohort.version !== previewVersion) {
    throw new Error(`approved_cohort_version_mismatch: approved cohort version (${approvedCohort.version}) != previewVersion (${previewVersion})`);
  }
  if (approvedCohort.channel !== 'preview' || approvedCohort.distTag !== 'next') {
    throw new Error(`approved_cohort_channel_mismatch: approved cohort manifest must declare channel="preview" and distTag="next" (got channel=${approvedCohort.channel || '<unset>'}, distTag=${approvedCohort.distTag || '<unset>'})`);
  }
  if (!approvedCohort.rootSha || !/^[0-9a-f]{40}$/.test(String(approvedCohort.rootSha))) {
    throw new Error(`approved_cohort_root_sha_missing: approved cohort manifest must declare 40-hex rootSha (got ${approvedCohort.rootSha || '<unset>'})`);
  }
  if (!rootSha || !/^[0-9a-f]{40}$/.test(String(rootSha))) {
    throw new Error(`approved_cohort_expected_root_sha_required: OSS preview OIDC publish requires an explicit 40-hex expected rootSha input to bind the approved cohort manifest (got ${rootSha || '<unset>'})`);
  }
  if (approvedCohort.rootSha !== rootSha) {
    throw new Error(`approved_cohort_root_sha_mismatch: approved cohort rootSha (${approvedCohort.rootSha}) != expected rootSha (${rootSha})`);
  }
  if (!approvedCohort.ossSha || !/^[0-9a-f]{40}$/.test(String(approvedCohort.ossSha))) {
    throw new Error(`approved_cohort_oss_sha_missing: approved cohort manifest must declare 40-hex ossSha (got ${approvedCohort.ossSha || '<unset>'})`);
  }
  if (ossSha && approvedCohort.ossSha !== ossSha) {
    throw new Error(`approved_cohort_oss_sha_mismatch: approved cohort ossSha (${approvedCohort.ossSha}) != headSha (${ossSha})`);
  }
  if (approvedCohort.npmPackage && npmPackage && approvedCohort.npmPackage !== npmPackage && !(approvedCohort.npmPackage === 'all' && npmPackage === 'all')) {
    throw new Error(`approved_cohort_package_selection_mismatch: approved cohort npmPackage (${approvedCohort.npmPackage}) != requested npmPackage (${npmPackage})`);
  }
  const approvedMap = new Map();
  const list = Array.isArray(approvedCohort.artifacts) ? approvedCohort.artifacts
    : Array.isArray(approvedCohort.packages) ? approvedCohort.packages : [];
  for (const item of list) {
    if (
      !item?.name
      || !/^[0-9a-f]{64}$/.test(String(item?.sha256 ?? ''))
      || !/^sha512-[A-Za-z0-9+/=]+$/.test(String(item?.integrity ?? ''))
      || typeof item?.filesCount !== 'number'
      || item.filesCount <= 0
    ) {
      throw new Error(`approved_cohort_entry_invalid: every package in approved_cohort_json must declare name, 64-hex sha256, sha512- integrity, and positive filesCount (got ${JSON.stringify(item)})`);
    }
    const expectedSha512FromIntegrity = item.integrity.slice('sha512-'.length);
    const decodedIntegrityBytes = Buffer.from(expectedSha512FromIntegrity, 'base64');
    if (decodedIntegrityBytes.length !== 64 || decodedIntegrityBytes.toString('base64') !== expectedSha512FromIntegrity) {
      throw new Error(`approved_cohort_entry_integrity_malformed: ${item.name} sha512 integrity is not a valid 64-byte SHA-512 base64 digest (${item.integrity})`);
    }
    approvedMap.set(item.name, item);
  }
  if (approvedMap.size === 0) {
    throw new Error('approved_cohort_manifest_empty: approved_cohort_json contains no package digests');
  }
  const includeStandalone = npmPackage === 'standalone';
  const requiredCohortNames = [...FULL_PREVIEW_COHORT_NAMES, ...(includeStandalone ? ['@adhdev/daemon-standalone'] : [])];
  for (const requiredPkg of requiredCohortNames) {
    if (!approvedMap.has(requiredPkg)) {
      throw new Error(`approved_cohort_incomplete: approved cohort manifest must bind the complete preview cohort including ${requiredPkg}`);
    }
  }
  // Verify full-cohort gate evidence & cryptographic attestation digest over all 5+ packages (including Root adhdev)
  const gateEvidence = approvedCohort.fullCohortGateEvidence;
  if (
    !gateEvidence
    || typeof gateEvidence !== 'object'
    || gateEvidence.schema !== 'adhdev-preview-full-cohort-gate-v1'
    || gateEvidence.prescanPassed !== true
    || gateEvidence.previewStampVerified !== true
    || gateEvidence.consumerInstallVerified !== true
    || gateEvidence.nativeBindingLoaded !== true
    || gateEvidence.cloudBootSmokePassed !== true
    || (includeStandalone && gateEvidence.standaloneBootSmokePassed !== true)
  ) {
    throw new Error('approved_cohort_gate_evidence_missing: approved_cohort_json lacks verified fullCohortGateEvidence proving Root adhdev and all OSS tarballs passed prescan, preview stamp, consumer install, native load, and daemon boot smoke gates');
  }
  const expectedAttestation = computeApprovedCohortAttestation({
    version: approvedCohort.version,
    channel: approvedCohort.channel,
    distTag: approvedCohort.distTag,
    rootSha: approvedCohort.rootSha,
    ossSha: approvedCohort.ossSha,
    npmPackage: approvedCohort.npmPackage || npmPackage,
    artifacts: list,
  });
  if (!gateEvidence.cohortAttestationSha256 || gateEvidence.cohortAttestationSha256 !== expectedAttestation) {
    throw new Error(
      `approved_cohort_attestation_mismatch: fullCohortGateEvidence.cohortAttestationSha256 (${gateEvidence.cohortAttestationSha256 || '<unset>'}) does not match computed cohort attestation (${expectedAttestation})`,
    );
  }
  const effectiveGateRunId = String(expectedGateRunId || gateEvidence.gateRunId || '').trim();
  const effectiveGateSignature = String(gateAttestationSignature || gateEvidence.gateAttestationSignature || '').trim();
  if (
    expectedGateRunId
    && gateEvidence.gateRunId
    && String(expectedGateRunId).trim() !== String(gateEvidence.gateRunId).trim()
  ) {
    throw new Error(
      `approved_cohort_gate_run_id_mismatch: input gate_run_id (${expectedGateRunId}) != manifest fullCohortGateEvidence.gateRunId (${gateEvidence.gateRunId})`,
    );
  }
  if (verifyGateRun || effectiveGateRunId || effectiveGateSignature) {
    if (!effectiveGateRunId || !/^[1-9][0-9]{0,19}$/.test(effectiveGateRunId)) {
      throw new Error(
        `approved_cohort_gate_run_id_required: OSS preview OIDC publish requires a numeric designated full-cohort gate run ID (got ${effectiveGateRunId || '<unset>'})`,
      );
    }
    if (effectiveGateSignature) {
      verifyRootCohortGateSignature({
        gateRunId: effectiveGateRunId,
        cohortAttestationSha256: expectedAttestation,
        signatureBase64: effectiveGateSignature,
        publicKeyPem: gateVerifyPublicKeyPem,
      });
    } else if (ghApiJson) {
      verifyRootCohortGateWorkflowRun({
        gateRunId: effectiveGateRunId,
        expectedRootSha: approvedCohort.rootSha,
        expectedCohort: approvedCohort,
        expectedAttestationSha256: expectedAttestation,
        ghApiJson,
      });
    } else {
      throw new Error(
        'approved_cohort_gate_signature_required: OSS preview OIDC publish requires a verified gate_attestation_signature (or private Root Actions API verifier) binding gate_run_id to the full cohort manifest',
      );
    }
  }
  for (const record of packedRecords) {
    const expected = approvedMap.get(record.name);
    if (!expected) {
      throw new Error(`approved_cohort_missing_package: ${record.name} is missing from approved cohort manifest`);
    }
    if (expected.sha256 !== record.sha256) {
      throw new Error(
        `approved_cohort_sha256_mismatch: ${record.name} packed sha256 (${record.sha256}) does not match approved cohort sha256 (${expected.sha256})`,
      );
    }
    if (expected.integrity !== record.integrity) {
      throw new Error(
        `approved_cohort_integrity_mismatch: ${record.name} packed integrity (${record.integrity}) does not match approved cohort integrity (${expected.integrity})`,
      );
    }
  }
}

async function allocateEphemeralPort() {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function bootSmokeStandaloneCli(standaloneCli, childEnv, { readyTimeoutMs = 45_000, holdMs = 3_000 } = {}) {
  const port = await allocateEphemeralPort();
  const proc = spawn(process.execPath, [standaloneCli, '--port', String(port), '--host', '127.0.0.1', '--no-open'], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
  proc.stderr.on('data', (chunk) => { output += chunk.toString('utf8'); });

  const checkFatal = () => {
    for (const re of FATAL_BOOT_PATTERNS) {
      if (re.test(output)) {
        throw new Error(`standalone_boot_smoke_fatal: matched ${re} in output:\n${output.slice(-1200)}`);
      }
    }
  };

  try {
    const deadline = Date.now() + readyTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      checkFatal();
      if (proc.exitCode !== null) {
        throw new Error(`standalone_boot_smoke_early_exit: exited with ${proc.exitCode}\n${output.slice(-1200)}`);
      }
      if (/ADHDev Standalone Server/.test(output)) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`);
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait for HTTP listener
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) {
      throw new Error(`standalone_boot_smoke_timeout: standalone daemon did not become ready within ${readyTimeoutMs}ms\n${output.slice(-1200)}`);
    }
    const { probeDriverList } = await import('./driver-list-probe.mjs');
    await probeDriverList({
      baseUrl: `http://127.0.0.1:${port}`,
      label: 'standalone-preview-consumer',
    });
    await new Promise((r) => setTimeout(r, holdMs));
    checkFatal();
    if (proc.exitCode !== null) {
      throw new Error(`standalone_boot_smoke_died_during_hold: exited with ${proc.exitCode}`);
    }
  } finally {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((r) => {
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          r();
        }, 10_000);
        proc.once('exit', () => {
          clearTimeout(timer);
          r();
        });
      });
    }
  }
}

export async function checkFrozenOssPreviewCohort({
  repoRoot,
  packedRecords,
  previewVersion,
  execNpm = (args, opts) => execFileSync('npm', args, opts),
  bootSmokeFn = bootSmokeStandaloneCli,
}) {
  // Verify frozen hashes have not mutated
  for (const record of packedRecords) {
    const current = computeHashes(readFileSync(record.archivePath));
    if (current.sha256 !== record.sha256 || current.integrity !== record.integrity) {
      throw new Error('release_frozen_hash_changed');
    }
  }

  const prefix = mkdtempSync(join(tmpdir(), 'adhdev-oss-frozen-consumer-'));
  const location = relative(realpathSync(repoRoot), realpathSync(prefix));
  if (!isAbsolute(location) && location !== '..' && !location.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    rmSync(prefix, { recursive: true, force: true });
    throw new Error('release_consumer_workspace_escape');
  }

  try {
    const dependencies = Object.fromEntries(packedRecords.map((r) => [r.name, `file:${r.archivePath}`]));
    const overrides = Object.fromEntries(packedRecords.map((r) => [r.name, `$${r.name}`]));
    writeFileSync(
      join(prefix, 'package.json'),
      JSON.stringify({ name: 'oss-preview-consumer-check', private: true, dependencies, overrides }, null, 2),
      'utf8',
    );
    execNpm(['install', '--omit=dev', '--no-audit', '--no-fund', '--workspaces=false'], {
      cwd: prefix,
      env: { ...process.env, npm_config_workspaces: 'false' },
    });

    const childEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('ADHDEV_')
        && !/^(?:NODE_OPTIONS|NODE_PATH|HOME|USERPROFILE|XDG_.*|CODEX_HOME|CLAUDE_CONFIG_DIR)$/.test(key)),
    );
    const home = join(prefix, 'probe-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    Object.assign(childEnv, {
      HOME: home,
      USERPROFILE: home,
      ADHDEV_CONFIG_DIR: join(home, 'config'),
      ADHDEV_SKIP_UPDATE_CHECK: '1',
    });

    const runNode = (args, options = {}) => execFileSync(process.execPath, args, {
      cwd: prefix,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      encoding: 'utf8',
      ...options,
    });

    let standaloneCli = null;
    for (const record of packedRecords) {
      const installed = join(prefix, 'node_modules', ...record.name.split('/'));
      if (!realpathSync(installed).startsWith(`${realpathSync(prefix)}/`)) {
        throw new Error('release_consumer_workspace_escape');
      }
      const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
      if (manifest.name !== record.name || manifest.version !== previewVersion) {
        throw new Error('release_consumer_cohort_changed');
      }
      if (record.slug === 'daemon-core') {
        // Verify native dependencies & ghostty-vt-node load from the isolated daemon-core install
        runNode([
          '-e',
          `const r=require('node:module').createRequire(process.argv[1]);const D=r('better-sqlite3');new D(':memory:').close();r('node-pty');r('@adhdev/ghostty-vt-node');r('@adhdev/mesh-shared');r('@adhdev/session-host-core');`,
          join(installed, 'package.json'),
        ]);
      }
      if (manifest.bin) {
        const bins = typeof manifest.bin === 'string' ? [manifest.bin] : [...new Set(Object.values(manifest.bin))];
        for (const binRel of bins) {
          const entry = join(installed, binRel);
          runNode(['-e', 'process.exit(0)', '--require', entry]);
        }
        if (record.slug === 'daemon-standalone') {
          const firstBin = typeof manifest.bin === 'string' ? manifest.bin : Object.values(manifest.bin)[0];
          standaloneCli = join(installed, firstBin);
        }
      }
    }

    if (standaloneCli && bootSmokeFn) {
      await bootSmokeFn(standaloneCli, childEnv);
    }

    for (const record of packedRecords) {
      const current = computeHashes(readFileSync(record.archivePath));
      if (current.sha256 !== record.sha256 || current.integrity !== record.integrity) {
        throw new Error('release_frozen_hash_changed');
      }
    }
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
}

export function selectOssPreviewPackages(npmPackage = 'all') {
  if (npmPackage === 'all' || npmPackage === 'daemon-core') {
    return OSS_PREVIEW_COHORT.filter((p) => p.slug !== 'daemon-standalone');
  }
  if (npmPackage === 'standalone') {
    return [...OSS_PREVIEW_COHORT];
  }
  throw new Error(`invalid_oss_npm_package: expected all|daemon-core|standalone, got ${npmPackage}`);
}

export function verifyOssPreviewSourceAndManifests({
  repoRoot,
  githubRepository,
  githubRef,
  githubSha,
  headSha,
  previewVersion,
  ghApiJson = null,
  verifyEnvironment = false,
  env = process.env,
}) {
  if (githubRepository !== EXPECTED_REPO) {
    throw new Error(`unauthorized_repository: expected ${EXPECTED_REPO}, got ${githubRepository || '<unset>'}`);
  }
  if (githubRef !== 'refs/heads/main') {
    throw new Error(`unauthorized_ref: preview publish requires refs/heads/main, got ${githubRef || '<unset>'}`);
  }
  if (!githubSha || !/^[0-9a-f]{40}$/.test(githubSha) || headSha !== githubSha) {
    throw new Error(`source_sha_mismatch: checkout HEAD (${headSha}) does not match GITHUB_SHA (${githubSha})`);
  }
  if (!PREVIEW_VERSION_RE.test(String(previewVersion ?? ''))) {
    throw new Error(`invalid_preview_version: expected X.Y.Z-rc.N, got ${previewVersion || '<unset>'}`);
  }
  if (verifyEnvironment) {
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
      || env.GITHUB_ACTOR !== EXPECTED_OWNER_LOGIN
      || env.GITHUB_ACTOR_ID !== String(EXPECTED_OWNER_ID)
      || env.GITHUB_REPOSITORY_OWNER_ID !== String(EXPECTED_OWNER_ID)
      || env.GITHUB_TRIGGERING_ACTOR !== EXPECTED_OWNER_LOGIN
      || env.GITHUB_WORKFLOW_REF !== EXPECTED_PREVIEW_WORKFLOW_REF
      || env.GITHUB_WORKFLOW_SHA !== githubSha) {
      throw new Error('unauthorized_preview_owner_dispatch: preview requires the repository owner to dispatch the exact publisher workflow on main');
    }
    if (!ghApiJson) throw new Error('preview_environment_verifier_required');
    verifyProtectedEnvironmentGate({
      repository: EXPECTED_REPO,
      environmentName: EXPECTED_PREVIEW_ENVIRONMENT,
      expectedBranchPolicyType: 'branch',
      expectedBranchPolicyName: 'main',
      allowMissingReviewers: true,
      ghApiJson,
    });
  }
  for (const entry of OSS_PREVIEW_COHORT) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, entry.dir, 'package.json'), 'utf8'));
    if (pkg.name !== entry.name || pkg.private === true) {
      throw new Error(`manifest_identity_invalid: ${entry.dir}`);
    }
    const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    if (repoUrl !== EXPECTED_REPO_URL) {
      throw new Error(`repository_url_mismatch: ${entry.name} repository.url is "${repoUrl}", expected "${EXPECTED_REPO_URL}"`);
    }
  }
  return { previewVersion, sourceSha: headSha };
}

export async function withPinnedOssPreviewManifests(repoRoot, previewVersion, callback) {
  const backups = new Map();
  try {
    for (const entry of OSS_PREVIEW_COHORT) {
      const path = join(repoRoot, entry.dir, 'package.json');
      const raw = readFileSync(path, 'utf8');
      const { atime, mtime } = statSync(path);
      backups.set(path, { raw, atime, mtime });
      const pkg = JSON.parse(raw);
      pkg.version = previewVersion;
      for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        const deps = pkg[field];
        if (!deps) continue;
        for (const depName of Object.keys(deps)) {
          if (PREVIEW_PACKAGE_NAMES.has(depName)) {
            deps[depName] = previewVersion;
          }
        }
      }
      writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    }
    return await callback();
  } finally {
    // Byte- AND time-identical restore: a pinned-and-restored manifest must not look like a fresh build input
    // to an mtime-based freshness check running in a parallel gate lane (2026-11-30).
    for (const [path, { raw, atime, mtime }] of backups.entries()) {
      writeFileSync(path, raw, 'utf8');
      try { utimesSync(path, atime, mtime); } catch { /* best effort */ }
    }
  }
}

export function verifyOssPreviewStamps(repoRoot, includeStandalone) {
  const coreDist = readFileSync(join(repoRoot, 'packages/daemon-core/dist/index.js'), 'utf8');
  if (coreDist.includes(EMPTY_BUILD_CHANNEL_STAMP) || !coreDist.includes(PREVIEW_BUILD_CHANNEL_STAMP)) {
    throw new Error('preview_stamp_missing: packages/daemon-core/dist/index.js');
  }
  if (includeStandalone) {
    const standaloneDist = readFileSync(join(repoRoot, 'packages/daemon-standalone/dist/index.js'), 'utf8');
    const standaloneVendor = readFileSync(join(repoRoot, 'packages/daemon-standalone/vendor/mcp-server/index.js'), 'utf8');
    if (standaloneDist.includes(EMPTY_BUILD_CHANNEL_STAMP) || !standaloneDist.includes(PREVIEW_BUILD_CHANNEL_STAMP)) {
      throw new Error('preview_stamp_missing: packages/daemon-standalone/dist/index.js');
    }
    if (standaloneVendor.includes(EMPTY_BUILD_CHANNEL_STAMP) || !standaloneVendor.includes(PREVIEW_BUILD_CHANNEL_STAMP)) {
      throw new Error('preview_vendor_stamp_missing: packages/daemon-standalone/vendor/mcp-server/index.js');
    }
  }
}

export async function evaluatePreviewIdempotency(record, { fetchRecord = fetchRegistryVersionRecord } = {}) {
  const { name, version, integrity } = record;
  const existing = await fetchRecord(name, version);
  const nextTag = await fetchRecord(name, 'next');
  if (nextTag?.version === version) {
    const nextIntegrity = nextTag.dist?.integrity;
    if (nextIntegrity !== integrity) {
      throw new Error(`registry_bytes_differ: ${name}@next points to ${version} with integrity ${nextIntegrity || '<none>'}, expected ${integrity}`);
    }
  }
  if (existing !== null) {
    const remoteIntegrity = existing?.dist?.integrity;
    if (remoteIntegrity !== integrity) {
      throw new Error(`registry_bytes_differ: ${name}@${version} already exists on npm with integrity ${remoteIntegrity || '<none>'}, which differs from reviewed local tarball integrity ${integrity}`);
    }
  }
  // These endpoints can replicate independently. Either can prove the version
  // is present, and readback still requires both to agree before continuing.
  if (nextTag?.version === version) return { action: 'skip' };
  return { action: existing === null ? 'publish' : 'dist-tag' };
}

export async function publishOssPreviewRelease({
  repoRoot,
  bundleDir,
  previewVersion,
  npmPackage = 'all',
  expectedRootSha = process.env.EXPECTED_ROOT_SHA || '',
  expectedGateRunId = process.env.GATE_RUN_ID || '',
  gateAttestationSignature = process.env.GATE_ATTESTATION_SIGNATURE || '',
  gateVerifyPublicKeyPem = resolveRootPreviewGateVerifyPublicKeyPem(),
  approvedCohort = null,
  githubRepository = process.env.GITHUB_REPOSITORY,
  githubRef = process.env.GITHUB_REF,
  githubSha = process.env.GITHUB_SHA,
  env = process.env,
  fetchRecord = fetchRegistryVersionRecord,
  execNpm,
  stageBuild,
  customScanner = null,
  consumerGateFn = checkFrozenOssPreviewCohort,
  ghApiJson = defaultGhApiJson,
  verifyEnvironment = process.env.GITHUB_ACTIONS === 'true' || Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
  verifyGateRun = Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GATE_RUN_ID || process.env.GATE_ATTESTATION_SIGNATURE),
  // 77 waits with 1/2/4/8s backoff and a 10s cap allow ~745s (~12.4m) for large packument replication.
  pollAttempts = 78,
  pollDelayMs = 10_000,
}) {
  assertOidcAmbientCredentials(env);
  const cleanEnv = sanitizeOidcPublishEnv(env);
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  verifyOssPreviewSourceAndManifests({
    repoRoot,
    githubRepository,
    githubRef,
    githubSha,
    headSha,
    previewVersion,
    ghApiJson,
    verifyEnvironment,
    env,
  });
  const selected = selectOssPreviewPackages(npmPackage);
  const includeStandalone = selected.some((p) => p.slug === 'daemon-standalone');
  const runNpm = execNpm ?? ((args, opts = {}) => execFileSync('npm', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
    env: { ...cleanEnv, ADHDEV_BUILD_CHANNEL: 'preview' },
  }));

  return await withPinnedOssPreviewManifests(repoRoot, previewVersion, async () => {
    if (stageBuild) {
      await stageBuild();
    } else {
      runNpm(['install'], { cwd: join(repoRoot, 'vendor/seqscribe') });
      runNpm(['run', 'build'], { cwd: join(repoRoot, 'vendor/seqscribe') });
      for (const ws of [
        'packages/session-host-core',
        'packages/session-host-daemon',
        'packages/terminal-mux-core',
        'packages/terminal-mux-control',
        'packages/terminal-render-web',
        'packages/terminal-mux-cli',
        'packages/mesh-shared',
        'packages/daemon-core',
        'packages/mcp-server',
      ]) {
        runNpm(['run', 'build', '-w', ws], { cwd: repoRoot });
      }
      // Vendor session-host-core into daemon-core (same contract as stable oss/ci.yml)
      const vendorTarget = join(repoRoot, 'packages/daemon-core/node_modules/@adhdev/session-host-core');
      execFileSync('rm', ['-rf', vendorTarget]);
      mkdirSync(vendorTarget, { recursive: true });
      execFileSync('cp', [join(repoRoot, 'packages/session-host-core/package.json'), join(vendorTarget, 'package.json')]);
      execFileSync('cp', ['-R', join(repoRoot, 'packages/session-host-core/dist'), join(vendorTarget, 'dist')]);

      if (includeStandalone) {
        runNpm(['run', 'build', '-w', 'packages/web-core'], { cwd: repoRoot });
        runNpm(['run', 'build', '-w', 'packages/web-standalone'], { cwd: repoRoot });
        runNpm(['run', 'bundle:web', '-w', 'packages/daemon-standalone'], { cwd: repoRoot });
        runNpm(['run', 'bundle:vendor', '-w', 'packages/daemon-standalone'], { cwd: repoRoot });
        runNpm(['run', 'build', '-w', 'packages/daemon-standalone'], { cwd: repoRoot });
      }
      verifyOssPreviewStamps(repoRoot, includeStandalone);
    }

    mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
    const packedRecords = [];
    for (const pkg of selected) {
      const out = runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', bundleDir], {
        cwd: join(repoRoot, pkg.dir),
      });
      let packed;
      try { [packed] = JSON.parse(out); } catch { throw new Error(`pack_json_invalid: ${pkg.name}`); }
      if (!packed?.filename || basename(packed.filename) !== packed.filename || !packed.filename.endsWith('.tgz')) {
        throw new Error(`pack_filename_invalid: ${pkg.name}`);
      }
      const archivePath = join(bundleDir, packed.filename);
      const bytes = readFileSync(archivePath);
      const { members } = prescanFrozenOssTarball(bytes, { customScanner });
      const manifest = JSON.parse(members.get('package/package.json').toString('utf8'));
      if (manifest.name !== pkg.name || manifest.version !== previewVersion || manifest.private === true) {
        throw new Error(`release_cohort_identity_invalid: ${pkg.name}`);
      }
      if (Array.isArray(packed.files)) {
        if (packed.files.length !== members.size
          || packed.files.some((f) => !members.has(`package/${f.path}`) || members.get(`package/${f.path}`).length !== f.size)) {
          throw new Error(`release_file_inventory_invalid: ${pkg.name}`);
        }
      }
      for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const [depName, spec] of Object.entries(manifest[field] ?? {})) {
          if (/^(?:file|link|workspace):/.test(spec) || (PREVIEW_PACKAGE_NAMES.has(depName) && spec !== previewVersion)) {
            throw new Error(`release_cohort_dependency_invalid: ${pkg.name} -> ${depName}@${spec}`);
          }
        }
      }
      const bins = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {});
      if (bins.some((b) => !members.has(`package/${b.replace(/^\.\//, '')}`))) {
        throw new Error(`release_cohort_bin_missing: ${pkg.name}`);
      }
      chmodSync(archivePath, 0o400);
      const hashes = computeHashes(bytes);
      packedRecords.push({
        ...pkg,
        version: previewVersion,
        filename: packed.filename,
        archivePath,
        ...hashes,
      });
    }

    // Gate 1: Verify frozen tarball preview stamps directly inside the packed archives (R5)
    assertFrozenOssPreviewStamps(packedRecords);

    // Gate 2: Verify exact SHA-256 / integrity / rootSha / full-cohort gate attestation & authenticated gate signature/run match against approved cohort handoff (R5, R10 — mandatory)
    verifyApprovedCohortDigests(packedRecords, approvedCohort, {
      previewVersion,
      ossSha: headSha,
      rootSha: expectedRootSha,
      npmPackage,
      expectedGateRunId,
      gateAttestationSignature,
      gateVerifyPublicKeyPem,
      ghApiJson: verifyGateRun && !gateAttestationSignature && !approvedCohort?.fullCohortGateEvidence?.gateAttestationSignature ? ghApiJson : null,
      verifyGateRun,
    });

    // Gate 3: Run isolated consumer install, native load, bin probes, and standalone boot smoke BEFORE any upload (R5)
    if (consumerGateFn) {
      await consumerGateFn({
        repoRoot,
        packedRecords,
        previewVersion,
        execNpm: runNpm,
      });
    }

    // Preflight all selected packages for byte-integrity collisions before the first upload.
    const plans = [];
    const byName = new Map(packedRecords.map((r) => [r.name, r]));
    for (const record of packedRecords) {
      const decision = await evaluatePreviewIdempotency(record, { fetchRecord });
      plans.push({ record, decision });
    }

    for (const { record, decision } of plans) {
      for (const prereq of record.prerequisites) {
        const expectedPrereqIntegrity = byName.get(prereq)?.integrity;
        await verifyRegistryPublicationReadback({
          packageName: prereq,
          version: previewVersion,
          expectedIntegrity: expectedPrereqIntegrity,
          expectedDistTag: 'next',
          fetchRecord,
          pollAttempts,
          pollDelayMs,
          pollBackoff: true,
        });
      }

      const currentHashes = computeHashes(readFileSync(record.archivePath));
      if (currentHashes.sha256 !== record.sha256 || currentHashes.integrity !== record.integrity) {
        throw new Error(`packed_tarball_mutated: ${record.name} changed before upload`);
      }

      if (decision.action === 'skip') {
        console.log(`⏭ ${record.name}@${record.version} already on npm next with matching integrity (${record.integrity}); skipping`);
      } else if (decision.action === 'dist-tag') {
        console.log(`🏷 ${record.name}@${record.version} bytes verified on npm; pointing dist-tag next via OIDC...`);
        runNpm(['dist-tag', 'add', `${record.name}@${record.version}`, 'next', `--registry=${REGISTRY}`], { cwd: bundleDir });
      } else {
        console.log(`📦 Publishing ${record.name}@${record.version} (${record.filename}, sha256=${record.sha256}) to next via OIDC...`);
        runNpm([
          'publish',
          record.archivePath,
          '--access=public',
          '--ignore-scripts',
          '--tag=next',
          `--registry=${REGISTRY}`,
        ], { cwd: bundleDir });
      }

      // Post-write readback gate (R7): CLI exit 0 is not proof; verify exact integrity AND dist-tag next on the registry
      await verifyRegistryPublicationReadback({
        packageName: record.name,
        version: record.version,
        expectedIntegrity: record.integrity,
        expectedDistTag: 'next',
        fetchRecord,
        pollAttempts,
        pollDelayMs,
        pollBackoff: true,
      });
    }

    const manifest = {
      previewVersion,
      sourceSha: headSha,
      repository: EXPECTED_REPO,
      registry: REGISTRY,
      distTag: 'next',
      packages: packedRecords.map(({ slug, name, version, filename, sha256, integrity, size }) => ({
        slug, name, version, filename, sha256, integrity, size,
      })),
    };
    writeFileSync(join(bundleDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return manifest;
  });
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  const argv = process.argv.slice(2);
  let previewVersion = '';
  let npmPackage = 'all';
  let expectedRootSha = process.env.EXPECTED_ROOT_SHA || '';
  let expectedGateRunId = process.env.GATE_RUN_ID || '';
  let gateAttestationSignature = process.env.GATE_ATTESTATION_SIGNATURE || '';
  let bundleDir = resolve(process.env.RUNNER_TEMP || '/tmp', 'oss-npm-preview-release');
  let approvedCohortJson = process.env.APPROVED_COHORT_JSON || '';
  let verifyOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--preview-version') previewVersion = argv[++i] ?? '';
    else if (argv[i] === '--npm-package') npmPackage = argv[++i] ?? 'all';
    else if (argv[i] === '--root-sha') expectedRootSha = argv[++i] ?? '';
    else if (argv[i] === '--gate-run-id') expectedGateRunId = argv[++i] ?? '';
    else if (argv[i] === '--gate-attestation-signature') gateAttestationSignature = argv[++i] ?? '';
    else if (argv[i] === '--bundle-dir') bundleDir = resolve(argv[++i] ?? '');
    else if (argv[i] === '--approved-cohort-json') approvedCohortJson = argv[++i] ?? '';
    else if (argv[i] === '--verify-only') verifyOnly = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const approvedCohort = approvedCohortJson ? JSON.parse(approvedCohortJson) : null;
  if (verifyOnly) {
    const ossSha = process.env.GITHUB_SHA;
    verifyOssPreviewSourceAndManifests({
      repoRoot,
      githubRepository: process.env.GITHUB_REPOSITORY,
      githubRef: process.env.GITHUB_REF,
      githubSha: ossSha,
      headSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
      previewVersion,
      ghApiJson: defaultGhApiJson,
      verifyEnvironment: true,
    });
    selectOssPreviewPackages(npmPackage);
    if (!gateAttestationSignature.trim()) throw new Error('approved_cohort_gate_signature_required');
    // Validate the signed manifest now and compare actual packed bytes again
    // in the publishing path after the build.
    verifyApprovedCohortDigests([], approvedCohort, {
      previewVersion, ossSha, rootSha: expectedRootSha, npmPackage,
      expectedGateRunId, gateAttestationSignature, verifyGateRun: true,
    });
    process.exit(0);
  }
  if (existsSync(bundleDir)) {
    throw new Error(`Bundle directory already exists: ${bundleDir}`);
  }
  publishOssPreviewRelease({
    repoRoot,
    bundleDir,
    previewVersion,
    npmPackage,
    expectedRootSha,
    expectedGateRunId,
    gateAttestationSignature,
    approvedCohort,
  }).catch((err) => {
    console.error(`❌ OSS preview OIDC publish failed: ${err?.message || err}`);
    process.exit(1);
  });
}

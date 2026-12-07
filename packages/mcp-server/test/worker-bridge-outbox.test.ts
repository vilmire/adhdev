import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
function assertMatch(actual: any, expected: any): void {
  for (const [key, value] of Object.entries(expected)) {
    if (value && typeof value === 'object') assertMatch(actual[key], value);
    else assert.equal(actual[key], value);
  }
}
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalTransport } from '../src/transports/local.js';
import { WorkerReportDelivery } from '../src/tools/worker-report-outbox.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function directory() { const dir = mkdtempSync(join(tmpdir(), 'strict-worker-outbox-')); dirs.push(dir); return dir; }
function entry(dir: string) { return JSON.parse(readFileSync(join(dir, readdirSync(dir).find((name) => name.endsWith('.json'))!), 'utf8')); }
const credentials = { bind: 'synthetic-bind-no-live-credential' };

describe('strict worker outbox provenance and quarantine', () => {
  for (const kind of ['report','progress'] as const) it(`${kind} restores only its stored prepared claim after a lost preparation ACK and client restart`, async () => {
    const dir = directory(), calls: any[] = [];
    let prepared: any, lost = true, generation = 0;
    const transport: any = { command: async (command: string, args: any) => {
      calls.push({ command, args });
      if (command === 'worker_bridge_prepare') {
        if (args.resume) return prepared ? { success: true, protocol: 1, prepared } : { success: false };
        prepared = { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs };
        if (lost) { lost = false; throw new Error('lost preparation ACK'); }
        return { success: true, protocol: 1, prepared };
      }
      return { success: true, taskId: 'task' };
    } };
    const options = { dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 1, log: () => {} };
    const first = new WorkerReportDelivery(options);
    const payload = kind === 'report' ? { report: { outcome: 'completed', summary: 'Synthetic retained report.' } } : { note: 'Synthetic retained progress.' };
    assertMatch(await first.submit(kind, payload), { status: 'answered', result: { success: false, error: 'worker_delivery_quarantined' } });
    const original = entry(dir);
    assert.equal(original.preparationIntent, true);
    assert.equal(original.quarantined, 'provenance_unavailable_at_creation');
    first.dispose(); generation = 1;
    const restarted = new WorkerReportDelivery(options);
    await restarted.flush();
    const restored = calls.find((call) => call.command === 'worker_bridge_prepare' && call.args.resume);
    assertMatch(restored.args, { deliveryId: original.id, reportedAtMs: original.createdAtMs });
    const sent = calls.find((call) => call.command !== 'worker_bridge_prepare');
    assert.equal(sent.args.prepared.generation, 0);
    assert.equal(sent.args.deliveryId, original.id);
    assert.equal(sent.args.reportedAtMs, original.createdAtMs);
    assert.equal(restarted.pendingCount(), 0);
    restarted.dispose();
  });

  it('never creates provenance later for an unacknowledged preparation that was never stored', async () => {
    const dir = directory(), calls: any[] = [];
    const transport: any = { command: async (command: string, args: any) => { calls.push({ command, args }); throw new Error('unsupported peer'); } };
    const options = { dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 1, log: () => {} };
    const first = new WorkerReportDelivery(options);
    await first.submit('report', { report: { summary: 'Retain me locally.' } }); first.dispose();
    const second = new WorkerReportDelivery(options); await second.flush();
    assert.equal((calls).length, 2);
    assert.equal(calls.every((call) => call.command === 'worker_bridge_prepare'), true);
    assert.equal(calls[1].args.resume, true);
    assert.equal(second.pendingCount(), 1);
    second.dispose();
  });

  it('retains expired unsupported envelopes across restart and reports quarantine once', async () => {
    const dir = directory(); let now = 1000;
    const transport: any = { command: async () => ({ success: false, error: 'worker_protocol_unsupported' }) };
    const options = { dir, credentials, transport, now: () => now, maxAgeMs: 100, autoSchedule: false, inlineAttempts: 1, log: () => {} };
    const first = new WorkerReportDelivery(options);
    await first.submit('report', { report: { summary: 'Expired body stays local.' } });
    const original = entry(dir); now = 1101; await first.flush();
    assert.equal(first.pendingCount(), 1);
    assert.match(first.takeNotices().join(), /not dropped/);
    const quarantined = entry(dir);
    assert.equal(quarantined.id, original.id);
    assert.equal(quarantined.createdAtMs, original.createdAtMs);
    assert.deepEqual(quarantined.payload, original.payload);
    assert.equal(quarantined.quarantined, 'expired_undelivered');
    first.dispose();
    const second = new WorkerReportDelivery(options); await second.flush();
    assert.equal(second.pendingCount(), 1); assert.deepEqual(second.takeNotices(), []); second.dispose();
  });

  it('strict delivery refuses to send without durable local storage', async () => {
    const root = directory(), file = join(root, 'not-a-directory'); writeFileSync(file, 'synthetic');
    let called = false;
    const delivery = new WorkerReportDelivery({ dir: file, credentials, strictProtocol: true, autoSchedule: false,
      transport: { command: async () => { called = true; return { success: true }; } } as any, log: () => {} });
    assertMatch(await delivery.submit('report', { report: { summary: 'Unsent.' } }), { status: 'answered', result: { success: false, error: 'outbox_storage_failed' } });
    assert.equal(called, false);
    assert.equal(delivery.pendingCount(), 0);
    await delivery.flush();
    assert.equal(called, false);
    delivery.dispose();
  });

  it('strict delivery never retains a memory-only entry when pre-prepare persistence fails after startup', async () => {
    const dir = directory(), calls: any[] = [];
    const delivery = new WorkerReportDelivery({
      dir, credentials, strictProtocol: true, autoSchedule: false, inlineAttempts: 2, sleep: async () => {},
      transport: { command: async (command: string, args: any) => { calls.push({ command, args }); return { success: true }; } } as any,
      log: () => {},
    });
    // Replace the previously valid directory with a regular file so pre-prepare put() fails.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'storage-unavailable');
    const outcome = await delivery.submit('report', { report: { outcome: 'completed', summary: 'Pre-prepare disk failure.' } });
    assertMatch(outcome, { status: 'answered', result: { success: false, error: 'outbox_storage_failed' } });
    assert.equal(calls.length, 0);
    assert.equal(delivery.pendingCount(), 0);
    assert.equal(delivery.maintenanceInventory().entries.length, 0);
    assert.equal(delivery.maintenanceInventory().durable, false);
    await delivery.flush();
    assert.equal(calls.length, 0);
    delivery.dispose();
  });

  for (const kind of ['report', 'progress'] as const) it(`${kind} forbids inline send and flush memory-only send when post-prepare durable save fails`, async () => {
    const dir = directory(), calls: any[] = [];
    const delivery = new WorkerReportDelivery({
      dir, credentials, strictProtocol: true, autoSchedule: false, inlineAttempts: 2, sleep: async () => {},
      transport: {
        command: async (command: string, args: any) => {
          calls.push({ command, args });
          if (command === 'worker_bridge_prepare') {
            // Break durable storage AFTER pre-prepare persisted and prepare succeeded.
            rmSync(dir, { recursive: true, force: true });
            writeFileSync(dir, 'post-prepare-storage-failed');
            return {
              success: true, protocol: 1,
              prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs },
            };
          }
          return { success: true, taskId: 'task' };
        },
      } as any,
      log: () => {},
    });
    const payload = kind === 'report' ? { report: { outcome: 'completed', summary: 'Post-prepare disk failure.' } } : { note: 'Post-prepare disk failure.' };
    const outcome = await delivery.submit(kind, payload);
    assertMatch(outcome, { status: 'answered', result: { success: false, error: 'outbox_storage_failed' } });
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare']);
    assert.equal(delivery.maintenanceInventory().durable, false);
    // Subsequent flush() must never send the unpersisted memory-only entry.
    await delivery.flush();
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare']);
    delivery.dispose();
  });

  it('flush forbids sending when persisting a resumed preparation fails in strict mode', async () => {
    const dir = directory(), calls: any[] = [];
    let failPrepare = true;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          if (failPrepare) { failPrepare = false; throw new Error('unsupported peer'); }
          rmSync(dir, { recursive: true, force: true });
          writeFileSync(dir, 'resume-storage-failed');
          return {
            success: true, protocol: 1,
            prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs },
          };
        }
        return { success: true, taskId: 'task' };
      },
    };
    const options = { dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 1, log: () => {} };
    const first = new WorkerReportDelivery(options);
    await first.submit('report', { report: { outcome: 'completed', summary: 'Quarantined first.' } });
    first.dispose();
    const restarted = new WorkerReportDelivery(options);
    await restarted.flush();
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare', 'worker_bridge_prepare']);
    assert.equal(calls[1].args.resume, true);
    await restarted.flush();
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare', 'worker_bridge_prepare']);
    restarted.dispose();
  });

  it('restarted flush resumes an unprepared preparationIntent file only via resume=true and delivers once stored', async () => {
    const dir = directory(), calls: any[] = [];
    const createdAtMs = 10_000;
    const savedId = 'wr_0123456789abcdef_aabbccddeeff';
    writeFileSync(join(dir, `${savedId}.json`), JSON.stringify({
      v: 1, id: savedId, kind: 'report', payloadHash: '0'.repeat(64), createdAtMs, attempts: 0,
      preparationIntent: true, payload: { report: { outcome: 'completed', summary: 'Crash before post-prepare put.' } },
    }), { mode: 0o600 });
    let hasStoredProof = false;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          if (!args.resume) throw new Error('must never call resume=false on persisted intent');
          return hasStoredProof
            ? { success: true, protocol: 1, prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs } }
            : { success: false, error: 'worker_protocol_provenance_unconfirmed' };
        }
        return { success: true, taskId: 'task', outcome: 'completed' };
      },
    };
    const delivery = new WorkerReportDelivery({ dir, credentials, transport, strictProtocol: true, autoSchedule: false, now: () => createdAtMs + 5_000, log: () => {} });
    await delivery.flush();
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare']);
    assert.equal(calls[0].args.resume, true);
    assert.equal(delivery.pendingCount(), 1);
    assert.equal(entry(dir).quarantined, 'provenance_unavailable_at_creation');

    hasStoredProof = true;
    await delivery.flush();
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare', 'worker_bridge_prepare', 'worker_report_completion']);
    assert.equal(calls[1].args.resume, true);
    assert.equal(calls[2].args.prepared.deliveryId, savedId);
    assert.equal(delivery.pendingCount(), 0);
    delivery.dispose();
  });

  it('retries a pre-daemon not-sent first prepare failure inline ONLY while fresh provenance is certain', async () => {
    const dir = directory(), calls: any[] = [];
    let now = 50_000;
    let attempt = 0;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          attempt += 1;
          if (attempt === 1) {
            const err: any = new Error('Cannot connect to daemon IPC at ws://127.0.0.1:19223/ipc');
            err.ipcNotSent = true;
            throw err;
          }
          return {
            success: true, protocol: 1,
            prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs },
          };
        }
        return { success: true, taskId: 'task', outcome: 'completed' };
      },
    };
    const delivery = new WorkerReportDelivery({
      dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      now: () => now, sleep: async () => { now += 1_500; }, log: () => {},
    });
    const outcome = await delivery.submit('report', { report: { outcome: 'completed', summary: 'Recovered fresh prepare.' } });
    assertMatch(outcome, { status: 'answered', result: { success: true, taskId: 'task' } });
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare', 'worker_bridge_prepare', 'worker_report_completion']);
    assert.equal(calls[0].args.resume, false);
    assert.equal(calls[1].args.resume, false);
    assert.equal(calls[0].args.deliveryId, calls[1].args.deliveryId);
    assert.equal(calls[0].args.reportedAtMs, calls[1].args.reportedAtMs);
    assert.equal(delivery.pendingCount(), 0);
    delivery.dispose();
  });

  it('never retries first prepare with resume=false once outside the fresh window or after daemon refusal', async () => {
    const dir1 = directory(), staleCalls: any[] = [];
    let now = 100_000;
    const staleDelivery = new WorkerReportDelivery({
      dir: dir1, credentials, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      now: () => now, sleep: async () => { now += 61_000; },
      transport: {
        command: async (command: string, args: any) => {
          staleCalls.push({ command, args });
          const err: any = new Error('connect ECONNREFUSED 127.0.0.1:19223');
          err.code = 'ECONNREFUSED';
          throw err;
        },
      } as any,
      log: () => {},
    });
    assertMatch(await staleDelivery.submit('report', { report: { outcome: 'completed', summary: 'Too stale to retry prepare.' } }),
      { status: 'answered', result: { success: false, error: 'worker_delivery_quarantined', detail: 'provenance_unavailable_at_creation' } });
    assert.equal(staleCalls.length, 1);
    staleDelivery.dispose();

    const dir2 = directory(), refusedCalls: any[] = [];
    const refusedDelivery = new WorkerReportDelivery({
      dir: dir2, credentials, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      sleep: async () => {},
      transport: {
        command: async (command: string, args: any) => {
          refusedCalls.push({ command, args });
          return { success: false, error: 'worker_protocol_provenance_required' };
        },
      } as any,
      log: () => {},
    });
    assertMatch(await refusedDelivery.submit('report', { report: { outcome: 'completed', summary: 'Daemon refused provenance.' } }),
      { status: 'answered', result: { success: false, error: 'worker_delivery_quarantined', detail: 'provenance_unavailable_at_creation' } });
    assert.equal(refusedCalls.length, 1);
    refusedDelivery.dispose();
  });

  it('ambiguous first prepare timeout retries inline only with resume=true and never invents new provenance', async () => {
    const dir = directory(), calls: any[] = [];
    let stored: any = null, generation = 0;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          if (args.resume) {
            return stored ? { success: true, protocol: 1, prepared: stored } : { success: false, error: 'worker_protocol_provenance_unconfirmed' };
          }
          // Simulate lost ACK on attempt 1 where daemon stored gen 0, then gen moved to 1.
          stored = { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs };
          generation = 1;
          const err: any = new Error("Daemon IPC command='worker_bridge_prepare' timed out after 15s");
          err.ipcTimeout = true;
          throw err;
        }
        return { success: true, taskId: 'task', outcome: 'completed' };
      },
    };
    const delivery = new WorkerReportDelivery({
      dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      sleep: async () => {}, log: () => {},
    });
    const outcome = await delivery.submit('report', { report: { outcome: 'completed', summary: 'Timeout recovery via resume.' } });
    assertMatch(outcome, { status: 'answered', result: { success: true, taskId: 'task' } });
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare', 'worker_bridge_prepare', 'worker_report_completion']);
    assert.equal(calls[0].args.resume, false);
    assert.equal(calls[1].args.resume, true);
    assert.equal(calls[2].args.prepared.generation, 0);
    delivery.dispose();

    // Negative control: when the timed-out first call never stored provenance on the daemon, resume=true refuses and quarantines without inventing gen 1.
    const dir2 = directory(), calls2: any[] = [];
    const delivery2 = new WorkerReportDelivery({
      dir: dir2, credentials, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      sleep: async () => {},
      transport: {
        command: async (command: string, args: any) => {
          calls2.push({ command, args });
          if (args.resume) return { success: false, error: 'worker_protocol_provenance_unconfirmed' };
          const err: any = new Error("Daemon IPC command='worker_bridge_prepare' timed out after 15s");
          err.ipcTimeout = true;
          throw err;
        },
      } as any,
      log: () => {},
    });
    assertMatch(await delivery2.submit('report', { report: { outcome: 'completed', summary: 'Timeout never stored.' } }),
      { status: 'answered', result: { success: false, error: 'worker_delivery_quarantined' } });
    assert.equal(calls2.length, 2);
    assert.equal(calls2[0].args.resume, false);
    assert.equal(calls2[1].args.resume, true);
    delivery2.dispose();
  });

  it('normal strict durable delivery preserves inline and background retry after transient send failures', async () => {
    const dir = directory(), calls: any[] = [];
    let sends = 0;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          return {
            success: true, protocol: 1,
            prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs },
          };
        }
        sends += 1;
        if (sends < 3) return { success: false, error: 'forward_failed', detail: 'owner offline' };
        return { success: true, taskId: 'task', outcome: 'completed' };
      },
    };
    const delivery = new WorkerReportDelivery({
      dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      sleep: async () => {}, log: () => {},
    });
    const queued = await delivery.submit('report', { report: { outcome: 'completed', summary: 'Transient send failures.' } });
    assertMatch(queued, { status: 'queued', attempts: 2 });
    assert.equal(delivery.pendingCount(), 1);
    await delivery.flush();
    assert.equal(delivery.pendingCount(), 0);
    assert.deepEqual(calls.map((c) => c.command), ['worker_bridge_prepare', 'worker_report_completion', 'worker_report_completion', 'worker_report_completion']);
    assert.equal(new Set(calls.slice(1).map((c) => c.args.deliveryId)).size, 1);
    delivery.dispose();
  });

  it('all-active flush clears in-flight state so a subsequent queued retry runs normally', async () => {
    const dir = directory(), calls: any[] = [];
    let releasePrepare!: () => void;
    let prepareEntered!: () => void;
    const prepareStarted = new Promise<void>((r) => { prepareEntered = r; });
    const prepareGate = new Promise<void>((r) => { releasePrepare = r; });
    let completionCalls = 0;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          prepareEntered();
          await prepareGate;
          return {
            success: true, protocol: 1,
            prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs },
          };
        }
        completionCalls += 1;
        if (completionCalls === 1) return { success: false, error: 'forward_failed', detail: 'owner offline' };
        return { success: true, taskId: 'task', outcome: 'completed' };
      },
    };
    const delivery = new WorkerReportDelivery({
      dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 1, log: () => {},
    });
    const pendingSubmit = delivery.submit('report', { report: { outcome: 'completed', summary: 'Active during flush.' } });
    await prepareStarted;
    // Flush while the sole entry is active: skips all entries without sticking this.flushing.
    await delivery.flush();
    assert.equal(delivery.maintenanceInventory().flushing, false);
    releasePrepare();
    const submitted = await pendingSubmit;
    assertMatch(submitted, { status: 'queued', attempts: 1 });
    assert.equal(delivery.pendingCount(), 1);
    // Subsequent flush must actually run and deliver the queued report.
    await delivery.flush();
    assert.equal(delivery.pendingCount(), 0);
    assert.equal(delivery.maintenanceInventory().flushing, false);
    assert.equal(completionCalls, 2);
    delivery.dispose();
  });

  it('inline retry rechecks strict durability after backoff when another submit breaks outbox storage', async () => {
    const dir = directory(), calls: any[] = [];
    let releaseBackoff!: () => void;
    let backoffEntered!: () => void;
    const backoffStarted = new Promise<void>((r) => { backoffEntered = r; });
    const backoffGate = new Promise<void>((r) => { releaseBackoff = r; });
    let completionCalls = 0;
    const transport: any = {
      command: async (command: string, args: any) => {
        calls.push({ command, args });
        if (command === 'worker_bridge_prepare') {
          return {
            success: true, protocol: 1,
            prepared: { meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0, sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs },
          };
        }
        completionCalls += 1;
        return { success: false, error: 'forward_failed', detail: 'owner temporarily unreachable' };
      },
    };
    const delivery = new WorkerReportDelivery({
      dir, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
      sleep: async () => { backoffEntered(); await backoffGate; },
      log: () => {},
    });
    const submitA = delivery.submit('report', { report: { outcome: 'completed', summary: 'Report A in backoff.' } });
    await backoffStarted;
    assert.equal(completionCalls, 1);
    // Break durable storage while A is sleeping, then trigger submit B to flip store.durable to false.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'storage-broken-during-backoff');
    const submitB = await delivery.submit('progress', { note: 'Progress B observes broken storage.' });
    assertMatch(submitB, { status: 'answered', result: { success: false, error: 'outbox_storage_failed' } });
    assert.equal(delivery.maintenanceInventory().durable, false);
    // Resume A: must refuse the second inline send instead of sending without durable storage.
    releaseBackoff();
    const outcomeA = await submitA;
    assertMatch(outcomeA, { status: 'answered', result: { success: false, error: 'outbox_storage_failed' } });
    assert.equal(completionCalls, 1);
    await delivery.flush();
    assert.equal(completionCalls, 1);
    delivery.dispose();
  });

  it('HTTP socket close after request consumption is treated as ambiguous and only retries with resume=true', async () => {
    const requests: Array<{ type: string; payload: any }> = [];
    let storedClaim: any = null;
    let storeOnFirst = false;
    let firstDropped = false;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        requests.push(body);
        if (body.type === 'worker_bridge_prepare' && !firstDropped) {
          firstDropped = true;
          if (storeOnFirst) {
            storedClaim = {
              meshId: 'mesh', taskId: 'task', attemptId: 'attempt', generation: 0,
              sessionId: 'session', nodeId: 'node', ownerDaemonId: 'owner',
              deliveryId: body.payload.deliveryId, reportedAtMs: body.payload.reportedAtMs,
            };
          }
          // Request fully consumed; destroy socket with no HTTP response (Node fetch throws UND_ERR_SOCKET).
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (body.type === 'worker_bridge_prepare') {
          if (body.payload.resume) {
            res.end(JSON.stringify(storedClaim
              ? { success: true, protocol: 1, prepared: storedClaim }
              : { success: false, error: 'worker_protocol_provenance_unconfirmed' }));
            return;
          }
          res.end(JSON.stringify({ success: false, error: 'must_not_reprepare_with_resume_false' }));
          return;
        }
        res.end(JSON.stringify({ success: true, taskId: 'task', outcome: 'completed' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    try {
      const transport = new LocalTransport({ port, workerCredential: credentials.bind });

      // (a) First POST consumed & dropped without storing claim -> retry MUST use resume=true and quarantine.
      const dir1 = directory();
      const d1 = new WorkerReportDelivery({
        dir: dir1, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
        sleep: async () => {}, log: () => {},
      });
      const out1 = await d1.submit('report', { report: { outcome: 'completed', summary: 'Dropped HTTP response, unstored.' } });
      assertMatch(out1, { status: 'answered', result: { success: false, error: 'worker_delivery_quarantined', detail: 'provenance_unavailable_at_creation' } });
      assert.equal(requests.length, 2);
      assert.equal(requests[0].type, 'worker_bridge_prepare');
      assert.equal(requests[0].payload.resume, false);
      assert.equal(requests[1].type, 'worker_bridge_prepare');
      assert.equal(requests[1].payload.resume, true);
      d1.dispose();

      // (b) First POST consumed, stored claim, then socket dropped -> retry uses resume=true, restores claim, and delivers.
      requests.length = 0;
      storedClaim = null;
      storeOnFirst = true;
      firstDropped = false;
      const dir2 = directory();
      const d2 = new WorkerReportDelivery({
        dir: dir2, credentials, transport, strictProtocol: true, autoSchedule: false, inlineAttempts: 2,
        sleep: async () => {}, log: () => {},
      });
      const out2 = await d2.submit('report', { report: { outcome: 'completed', summary: 'Dropped HTTP response, stored.' } });
      assertMatch(out2, { status: 'answered', result: { success: true, taskId: 'task' } });
      assert.deepEqual(requests.map((r) => r.type), ['worker_bridge_prepare', 'worker_bridge_prepare', 'worker_report_completion']);
      assert.equal(requests[0].payload.resume, false);
      assert.equal(requests[1].payload.resume, true);
      assert.equal(requests[2].payload.prepared.generation, 0);
      d2.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

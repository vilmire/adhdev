import assert from 'node:assert/strict';
import test from 'node:test';

import { DaemonSkewTracker, SKEW_NOTICE_EVERY_N_CALLS, withDaemonSkewNotice } from '../src/daemon-skew.js';
import { unknownToolArgsError } from '../src/tools/validate-tool-args.js';

const ok = () => ({ content: [{ type: 'text', text: 'done' }] });
const texts = (r: { content?: Array<{ text?: string }> }) => (r.content ?? []).map(c => c.text ?? '');

test('no observation or equal versions: result untouched', () => {
  const t = new DaemonSkewTracker();
  assert.deepEqual(t.annotate(ok()), ok());
  t.observeDaemonVersion('1.0.83-rc.6');
  t.observeDaemonVersion('1.0.83-rc.6'); // reconnect, same daemon
  assert.deepEqual(t.annotate(ok()), ok());
  assert.equal(t.state().outdated, false);
});

test('daemon moved on: structured flag every call, visible notice first then every Nth', () => {
  const t = new DaemonSkewTracker();
  t.observeDaemonVersion('1.0.83-rc.6');
  t.observeDaemonVersion('v1.0.83-rc.7');
  assert.deepEqual(t.state(), { outdated: true, mcpBuild: '1.0.83-rc.6', daemonBuild: '1.0.83-rc.7' });
  const first = t.annotate(ok()) as any;
  assert.equal(first.content.length, 2);
  assert.match(first.content[1].text, /tools are from 1\.0\.83-rc\.6, the daemon is 1\.0\.83-rc\.7/);
  assert.match(first.content[1].text, /session_control restart/);
  assert.deepEqual(first._meta.adhdev.mcpOutdated, { mcpBuild: '1.0.83-rc.6', daemonBuild: '1.0.83-rc.7' });
  let noticed = 1;
  for (let i = 1; i < SKEW_NOTICE_EVERY_N_CALLS * 2; i++) {
    const r = t.annotate(ok()) as any;
    assert.ok(r._meta.adhdev.mcpOutdated);
    if (r.content.length === 2) noticed++;
  }
  assert.equal(noticed, 2); // calls 1 and N+1
});

test('unknown-parameter rejection under skew names the skew as likely cause, every time', () => {
  const t = new DaemonSkewTracker();
  t.observeDaemonVersion('1.0.83-rc.6');
  t.observeDaemonVersion('1.0.83-rc.7');
  t.annotate(ok()); // burn the first notice slot
  const message = unknownToolArgsError('mesh_cleanup_worktree_nodes', { node_id: {} }, { discard_stale: true })!;
  const r = t.annotate({ content: [{ type: 'text', text: message }], isError: true }) as any;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /^Unknown parameter\(s\) for mesh_cleanup_worktree_nodes/);
  assert.match(r.content[1].text, /version skew, not a typo/);
  assert.match(r.content[1].text, /1\.0\.83-rc\.6/);
});

test('unknown-parameter rejection without skew is unchanged', () => {
  const t = new DaemonSkewTracker();
  t.observeDaemonVersion('1.0.83-rc.7');
  const input = { content: [{ type: 'text', text: 'Unknown parameter(s) for x: "a".' }], isError: true };
  assert.deepEqual(t.annotate(input), input);
});

test('startedUnder is the first observed version; junk versions are ignored', () => {
  const t = new DaemonSkewTracker();
  assert.equal(t.startedUnder(), null);
  t.observeDaemonVersion(undefined);
  t.observeDaemonVersion('not a version!');
  assert.equal(t.startedUnder(), null);
  t.observeDaemonVersion('1.0.0');
  t.observeDaemonVersion('1.0.1');
  assert.equal(t.startedUnder(), '1.0.0');
});

test('withDaemonSkewNotice wraps a handler and preserves its result', async () => {
  const t = new DaemonSkewTracker();
  t.observeDaemonVersion('1');
  const wrapped = withDaemonSkewNotice(async (_req: unknown) => ok(), t);
  assert.deepEqual(texts(await wrapped({})), ['done']);
  t.observeDaemonVersion('2');
  assert.equal(texts(await wrapped({})).length, 2);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { ALL_MESH_TOOLS } from '../src/tools/mesh-tools.js';
import { meshPolicy } from '../src/tools/mesh-tools-policy.js';
import { resolveMeshToolHandler } from '../src/tools/mesh-tool-dispatch.js';
import { TOOL_ANNOTATIONS } from '../src/tools/tool-annotations.js';

function ctxWith(reply: any) {
  const commands: Array<{ cmd: string; args: any }> = [];
  const transport = { command: async (cmd: string, args: any) => { commands.push({ cmd, args }); return reply; } };
  return { commands, ctx: { mesh: { id: 'mesh_p', name: 'p', nodes: [] }, transport } as any };
}

test('mesh_policy is published with an action enum, no meshId argument, and is annotated and dispatchable', () => {
  const tool = ALL_MESH_TOOLS.find(t => t.name === 'mesh_policy')!;
  assert.ok(tool);
  const props = (tool.inputSchema as any).properties;
  assert.deepEqual(props.action.enum, ['get', 'set']);
  assert.deepEqual(Object.keys(props.policy.properties).sort(), ['maxNodes', 'maxParallelTasks']);
  assert.equal('meshId' in props, false);
  assert.ok(TOOL_ANNOTATIONS.mesh_policy);
  assert.equal(typeof resolveMeshToolHandler('mesh_policy'), 'function');
});

test('set forwards to the daemon command for THIS mesh with dry_run defaulting to true', async () => {
  const { commands, ctx } = ctxWith({ success: true, result: 'proposed' });
  const out = JSON.parse(await meshPolicy(ctx, { action: 'set', policy: { maxNodes: 40 } }));
  assert.equal(out.result, 'proposed');
  assert.deepEqual(commands, [{ cmd: 'mesh_policy', args: { meshId: 'mesh_p', action: 'set', policy: { maxNodes: 40 }, dry_run: true } }]);
});

test('only an explicit dry_run:false is forwarded as apply, with the owner decision id', async () => {
  const { commands, ctx } = ctxWith({ success: false, code: 'mesh_policy_owner_authorization_required' });
  const out = JSON.parse(await meshPolicy(ctx, { action: 'set', policy: { maxNodes: 40 }, dry_run: false, owner_decision_id: 'item1' }));
  assert.equal(out.code, 'mesh_policy_owner_authorization_required');
  assert.equal(commands[0].args.dry_run, false);
  assert.equal(commands[0].args.owner_decision_id, 'item1');
});

test('get sends no policy; bad action / missing policy never reach the daemon', async () => {
  const { commands, ctx } = ctxWith({ success: true });
  await meshPolicy(ctx, { action: 'get' });
  assert.deepEqual(commands[0].args, { meshId: 'mesh_p', action: 'get' });
  assert.equal(JSON.parse(await meshPolicy(ctx, { action: 'update_mesh' } as any)).code, 'invalid_action');
  assert.equal(JSON.parse(await meshPolicy(ctx, { action: 'set' })).code, 'policy_required');
  assert.equal(commands.length, 1);
});

test('a transport failure is reported, not thrown', async () => {
  const ctx = { mesh: { id: 'm' }, transport: { command: async () => { throw new Error('daemon offline'); } } } as any;
  const out = JSON.parse(await meshPolicy(ctx, { action: 'get' }));
  assert.equal(out.success, false);
  assert.match(out.error, /daemon offline/);
});

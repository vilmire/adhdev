/**
 * Remote-facing definitions (@adhdev/mesh-shared `assistant-tool-schemas.ts`, design 2026-11-29 §5.3):
 * the schemas `adhdev mcp --assistant` publishes ARE the shared definitions, and the remote annotations never
 * claim `readOnlyHint` for a tool the local server marks as a writer (nor weaken a destructive local hint).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ASSISTANT_REMOTE_ANNOTATIONS,
  ASSISTANT_TOOLS,
  ASSISTANT_TOOL_DEFINITIONS,
  remoteTierOf,
} from '@adhdev/mesh-shared';

import { ALL_ASSISTANT_TOOLS, resolveAssistantModeTools } from '../src/tools/assistant-tools.js';

test('--assistant publishes exactly the shared definitions (name, description, inputSchema)', () => {
  const published = resolveAssistantModeTools();
  assert.deepEqual(published.map(t => t.name), [...ASSISTANT_TOOLS]);
  for (const tool of published) {
    const shared = ASSISTANT_TOOL_DEFINITIONS.find(d => d.name === tool.name)!;
    assert.ok(shared, tool.name);
    assert.equal(tool.description, shared.description, tool.name);
    assert.deepEqual(tool.inputSchema, shared.inputSchema, tool.name);
  }
  assert.equal(ALL_ASSISTANT_TOOLS.length, ASSISTANT_TOOL_DEFINITIONS.length);
});

test('remote readOnlyHint matches the local one, and remote destructiveHint is never weaker than local', () => {
  for (const tool of resolveAssistantModeTools()) {
    const remote = ASSISTANT_REMOTE_ANNOTATIONS[tool.name as keyof typeof ASSISTANT_REMOTE_ANNOTATIONS];
    assert.ok(remote, tool.name);
    assert.equal(remote.readOnlyHint, tool.annotations.readOnlyHint, `${tool.name} readOnlyHint`);
    if (tool.annotations.destructiveHint) assert.equal(remote.destructiveHint, true, `${tool.name} destructiveHint`);
    if (remoteTierOf(tool.name) === 'owner') assert.equal(remote.destructiveHint, true, `${tool.name} (owner tier) destructiveHint`);
  }
});

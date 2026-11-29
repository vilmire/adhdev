import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { expandModelLaunchArgs, resolveModelLaunchValue } from '../../src/commands/model-launch-args.js';
import { buildModelOverlayPatch } from '../../src/models/overlay.js';
import { decideSlotForModel } from '../../src/mesh/slot-model-enforcement.js';

// This source-contract test needs the sibling providers checkout. Standalone OSS
// checkouts still run their ordinary provider-independent tests.
const manifestPath = new URL('../../../../../adhdev-providers/cli/antigravity-cli/provider.v1.json', import.meta.url);
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined;

describe.skipIf(!manifest)('Antigravity Neon catalogue and legacy launch pins', () => {
    it.each([
        ['Low', 'low'], ['Medium', 'medium'], ['High', 'high'], ['XHigh', 'xhigh'],
    ])('launches the offered Neon %s label with its exact CLI ID', (label, level) => {
        const model = `Gemini 4 Neon (${label})`;
        expect(manifest.modelOptions).toContain(model);
        expect(expandModelLaunchArgs(manifest.modelLaunchArgs, model, manifest.modelLaunchValueMap))
            .toEqual(['--model', `gemini-4-neon-${level}`]);
    });

    it.each([['Low', 'low'], ['Medium', 'medium'], ['High', 'high']])(
        'redirects old explicit Argon %s labels and raw pins without promoting effort', (label, level) => {
            for (const model of [`Gemini 4 Argon (${label})`, `gemini-4-argon-${level}`]) {
                expect(manifest.modelOptions).not.toContain(model);
                expect(resolveModelLaunchValue(` ${model} `, manifest.modelLaunchValueMap))
                    .toBe(`gemini-4-neon-${level}`);
                expect(expandModelLaunchArgs(manifest.modelLaunchArgs, model, manifest.modelLaunchValueMap))
                    .toEqual(['--model', `gemini-4-neon-${level}`]);
            }
        },
    );

    it('offers no Argon option or Argon launch target', () => {
        expect(manifest.modelOptions.some((value: string) => /argon/i.test(value))).toBe(false);
        expect(Object.values(manifest.modelLaunchValueMap).some(value => /argon/i.test(String(value)))).toBe(false);
    });

    it('retains legacy redirects after successful Neon discovery', () => {
        const overlay = buildModelOverlayPatch({
            status: 'ok',
            models: [{ slug: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }],
        } as Parameters<typeof buildModelOverlayPatch>[0], manifest);
        for (const model of ['Gemini 4 Argon (Medium)', 'gemini-4-argon-medium']) {
            expect(resolveModelLaunchValue(model, overlay.modelLaunchValueMap)).toBe('gemini-4-neon-medium');
        }
    });

    it.each(['Gemini 4 Argon (High)', 'gemini-4-argon-high'])(
        'requires coordinator handling for an old explicit pin against a Neon-only slot: %s', requestedModel => {
            expect(decideSlotForModel({
                requestedModel,
                providerType: 'antigravity-cli',
                slots: [{ available: true, slot: { provider: 'antigravity-cli', model: 'Gemini 4 Neon (High)' } }],
            })).toMatchObject({ outcome: 'notify', reason: 'no_slot_declares_requested_model' });
        },
    );

    it.each([
        ['Gemini 3.8 Flash (High)', 'gemini-3.8-flash-high'],
        ['Claude Opus 5.5 (High)', 'claude-opus-5-5-high'],
        ['Claude Sonnet 5.5 (Medium)', 'claude-sonnet-5-5-medium'],
        ['GPT-OSS 120B (Medium)', 'gpt-oss-120b-medium'],
    ])('preserves the unrelated %s mapping', (label, id) => {
        expect(resolveModelLaunchValue(label, manifest.modelLaunchValueMap)).toBe(id);
    });
});

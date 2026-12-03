import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expandModelLaunchArgs, resolveModelLaunchValue } from '../../src/commands/model-launch-args.js';
import { createLaunchDefaultsHandlers } from '../../src/commands/high-family/launch-defaults.js';
import { resolveLaunchSelection } from '../../src/launch-defaults/resolve.js';
import { LaunchDefaultsStore } from '../../src/launch-defaults/store.js';
import { validateLaunchDefault, type LaunchValidationPorts } from '../../src/launch-defaults/validate.js';
import { buildModelOverlayPatch } from '../../src/models/overlay.js';
import type { ModelDiscoverySnapshot } from '../../src/models/types.js';
import { decideSlotForModel } from '../../src/mesh/slot-model-enforcement.js';

// Source-contract tests against the sibling adhdev-providers manifests.
const codexManifestPath = new URL('../../../../../adhdev-providers/cli/codex-cli/provider.v1.json', import.meta.url);
const cursorManifestPath = new URL('../../../../../adhdev-providers/cli/cursor-cli/provider.v1.json', import.meta.url);
const codexManifest = existsSync(codexManifestPath) ? JSON.parse(readFileSync(codexManifestPath, 'utf8')) : undefined;
const cursorManifest = existsSync(cursorManifestPath) ? JSON.parse(readFileSync(cursorManifestPath, 'utf8')) : undefined;

function portsFor(manifest: any, discovery: ModelDiscoverySnapshot | undefined): LaunchValidationPorts {
    return {
        resolveAlias: (p) => p,
        getProvider: (type) => type !== manifest.type ? undefined : {
            type: manifest.type,
            category: 'cli',
            enabled: true,
            detected: true,
            assistant: { supported: true, toolRestriction: 'enforced' },
            coordinator: 'supported',
            modelLaunchArgs: manifest.modelLaunchArgs,
            modelOptions: manifest.modelOptions,
            modelLaunchValueMap: manifest.modelLaunchValueMap,
            discovery,
            thinkingLaunchArgs: manifest.thinkingLaunchArgs,
            thinkingLevelOptions: manifest.thinkingLevelOptions,
        },
    };
}

describe.skipIf(!codexManifest)('Codex Sol 6.2 catalogue, launch defaults, and legacy pins', () => {
    const liveDiscovery: ModelDiscoverySnapshot = {
        provider: 'codex-cli',
        status: 'ok',
        updatedAt: 1,
        fetchedAt: 1,
        models: [
            { slug: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
            { slug: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
            { slug: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
            { slug: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
            { slug: 'gpt-6-luna', label: 'GPT-6-Luna' },
        ],
    };

    it('defaults static fallback to gpt-6.2-sol and offers no 6.1/5.6 Sol entries', () => {
        expect(codexManifest.modelOptions[0]).toBe('gpt-6.2-sol');
        expect(codexManifest.modelOptions).not.toContain('gpt-6.1-sol');
        expect(codexManifest.modelOptions).not.toContain('gpt-5.6-sol');
        expect(codexManifest.modelLaunchValueMap).toBeUndefined();
    });

    it('launches gpt-6.2-sol verbatim and redirects legacy 6.1 pins when 6.2 is discovered', () => {
        const launchProvider = { ...codexManifest, ...buildModelOverlayPatch(liveDiscovery, codexManifest) };
        expect(launchProvider.modelOptions).toContain('gpt-6.2-sol');
        expect(launchProvider.modelOptions).not.toContain('gpt-6.1-sol');
        expect(expandModelLaunchArgs(launchProvider.modelLaunchArgs, 'gpt-6.2-sol', launchProvider.modelLaunchValueMap))
            .toEqual(['-c', 'model=gpt-6.2-sol']);
        for (const legacy of ['gpt-6.1-sol', 'GPT-6.1-Sol']) {
            expect(resolveModelLaunchValue(legacy, launchProvider.modelLaunchValueMap)).toBe('gpt-6.2-sol');
            expect(expandModelLaunchArgs(launchProvider.modelLaunchArgs, legacy, launchProvider.modelLaunchValueMap))
                .toEqual(['-c', 'model=gpt-6.2-sol']);
        }
        expect(resolveModelLaunchValue('gpt-6-luna', launchProvider.modelLaunchValueMap)).toBe('gpt-6-luna');
    });

    it('canonically resolves stored gpt-6.1-sol defaults to gpt-6.2-sol without mutating disk or changing thinking/tool lock', async () => {
        const ports = portsFor(codexManifest, liveDiscovery);
        expect(validateLaunchDefault('coordinator', { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' }, ports))
            .toMatchObject({ ok: true, selection: { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' }, toolRestriction: 'enforced', lowersToolLock: false });
        expect(validateLaunchDefault('coordinator', { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium' }, ports))
            .toMatchObject({ ok: true, selection: { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' }, toolRestriction: 'enforced', lowersToolLock: false });

        const dir = mkdtempSync(join(tmpdir(), 'codex-sol-62-defaults-'));
        try {
            const rawDoc = JSON.stringify({
                version: 1,
                revision: 11,
                history: [],
                coordinator: { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium', revision: 11, setBy: 'owner', setAt: 1 },
                assistant: { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium', revision: 10, setBy: 'owner', setAt: 1 },
            }, null, 2);
            const filePath = join(dir, 'launch-defaults.json');
            writeFileSync(filePath, rawDoc, 'utf8');
            const store = new LaunchDefaultsStore(dir, ports);
            const handlers = createLaunchDefaultsHandlers({ store, validation: ports });
            const read = await handlers.launch_defaults_get({}, { action: 'get' });
            expect(read).toMatchObject({
                success: true,
                result: 'get',
                documentRevision: 11,
                roles: {
                    coordinator: {
                        stored: { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium', revision: 11 },
                        effective: {
                            ok: true,
                            selection: { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' },
                            applied: {
                                provider: { value: 'codex-cli', source: 'stored_default' },
                                model: { value: 'gpt-6.2-sol', source: 'stored_default' },
                                thinkingLevel: { value: 'medium', source: 'stored_default' },
                            },
                            toolRestriction: 'enforced',
                        },
                    },
                    assistant: {
                        stored: { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium', revision: 10 },
                        effective: {
                            ok: true,
                            selection: { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' },
                            applied: { model: { value: 'gpt-6.2-sol', source: 'stored_default' } },
                        },
                    },
                },
            });
            // Stored file on disk is never silently mutated.
            expect(readFileSync(filePath, 'utf8')).toBe(rawDoc);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('fails closed on both gpt-6.2-sol and stored gpt-6.1-sol when the installed CLI lacks 6.2 (zero silent 6.1 execution)', () => {
        const no62: ModelDiscoverySnapshot = {
            provider: 'codex-cli',
            status: 'ok',
            updatedAt: 1,
            fetchedAt: 1,
            models: [{ slug: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' }, { slug: 'gpt-6-luna', label: 'GPT-6-Luna' }],
        };
        const ports = portsFor(codexManifest, no62);
        expect(validateLaunchDefault('coordinator', { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' }, ports))
            .toEqual({ ok: false, issue: { field: 'model', reason: 'model_not_offered', candidates: ['gpt-6-luna'] } });
        expect(validateLaunchDefault('coordinator', { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium' }, ports))
            .toEqual({ ok: false, issue: { field: 'model', reason: 'model_not_offered', candidates: ['gpt-6-luna'] } });
        // Unrelated non-Sol model stays unaffected.
        expect(validateLaunchDefault('coordinator', { provider: 'codex-cli', model: 'gpt-6-luna', thinkingLevel: 'medium' }, ports))
            .toMatchObject({ ok: true, selection: { provider: 'codex-cli', model: 'gpt-6-luna', thinkingLevel: 'medium' } });
        // Stored 6.1 default fails closed through resolveLaunchSelection too.
        expect(resolveLaunchSelection({
            role: 'coordinator',
            stored: {
                status: 'ok',
                document: {
                    version: 1, revision: 11, history: [],
                    coordinator: { provider: 'codex-cli', model: 'gpt-6.1-sol', thinkingLevel: 'medium', revision: 11, setBy: 'owner', setAt: 1 },
                },
            },
        }, ports)).toMatchObject({ ok: false, code: 'launch_default_unavailable', field: 'model', reason: 'model_not_offered', candidates: ['gpt-6-luna'] });
    });

    it('requires coordinator handling for a legacy 6.1 task pin against a 6.2-only slot', () => {
        expect(decideSlotForModel({
            requestedModel: 'gpt-6.1-sol',
            providerType: 'codex-cli',
            slots: [{ available: true, slot: { provider: 'codex-cli', model: 'gpt-6.2-sol', thinkingLevel: 'medium' } }],
        })).toMatchObject({ outcome: 'notify', reason: 'no_slot_declares_requested_model' });
    });
});

describe.skipIf(!cursorManifest)('Cursor Sol 6.2 catalogue and variant-preserving redirects', () => {
    const variants = [
        'low', 'low-fast', 'medium', 'medium-fast',
        'high', 'high-fast', 'xhigh', 'xhigh-fast',
        'max', 'max-fast',
    ];

    it('offers all verified gpt-6.2-sol variants without 6.1/5.6 Sol entries', () => {
        expect(cursorManifest.modelOptions[0]).toBe('auto');
        for (const variant of variants) {
            expect(cursorManifest.modelOptions).toContain(`gpt-6.2-sol-${variant}`);
            expect(cursorManifest.modelOptions).not.toContain(`gpt-6.1-sol-${variant}`);
        }
        expect(cursorManifest.modelOptions.some((m: string) => /^gpt-5\.6-sol\b/.test(m))).toBe(false);
        expect(cursorManifest.modelLaunchValueMap).toBeUndefined();
    });

    it('hides 6.1 variants, resolves matching 6.1 defaults to 6.2, and fails closed when a 6.2 variant is absent', () => {
        const discovery: ModelDiscoverySnapshot = {
            provider: 'cursor-cli',
            status: 'ok',
            updatedAt: 1,
            fetchedAt: 1,
            models: [
                { slug: 'auto', label: 'Auto (current, default)' },
                { slug: 'gpt-6.2-sol-medium', label: 'GPT-6.2 Sol  Medium' },
                { slug: 'gpt-6.2-sol-high-fast', label: 'GPT-6.2 Sol  High Fast' },
                { slug: 'gpt-6.1-sol-medium', label: 'GPT-6.1 Sol  Medium' },
                { slug: 'gpt-6.1-sol-high-fast', label: 'GPT-6.1 Sol  High Fast' },
                { slug: 'gpt-6.1-sol-low', label: 'GPT-6.1 Sol  Low' },
                { slug: 'composer-2.5', label: 'Composer 2.5' },
            ],
        };
        const launchProvider = { ...cursorManifest, ...buildModelOverlayPatch(discovery, cursorManifest) };
        expect(launchProvider.modelOptions).toEqual(['auto', 'gpt-6.2-sol-medium', 'gpt-6.2-sol-high-fast', 'composer-2.5']);
        expect(expandModelLaunchArgs(launchProvider.modelLaunchArgs, 'gpt-6.1-sol-medium', launchProvider.modelLaunchValueMap))
            .toEqual(['--model', 'gpt-6.2-sol-medium']);
        expect(expandModelLaunchArgs(launchProvider.modelLaunchArgs, 'gpt-6.1-sol-high-fast', launchProvider.modelLaunchValueMap))
            .toEqual(['--model', 'gpt-6.2-sol-high-fast']);
        expect(expandModelLaunchArgs(launchProvider.modelLaunchArgs, 'auto', launchProvider.modelLaunchValueMap))
            .toEqual(['--model', 'auto']);

        const ports = portsFor(cursorManifest, discovery);
        expect(validateLaunchDefault('coordinator', { provider: 'cursor-cli', model: 'gpt-6.1-sol-medium' }, ports))
            .toMatchObject({ ok: true, selection: { provider: 'cursor-cli', model: 'gpt-6.2-sol-medium' } });
        expect(validateLaunchDefault('coordinator', { provider: 'cursor-cli', model: 'gpt-6.1-sol-low' }, ports))
            .toEqual({ ok: false, issue: { field: 'model', reason: 'model_not_offered', candidates: ['auto', 'gpt-6.2-sol-medium', 'gpt-6.2-sol-high-fast', 'composer-2.5'] } });
    });
});

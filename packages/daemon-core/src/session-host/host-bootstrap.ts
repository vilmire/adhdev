import { resolveSessionHostAppName } from './app-name.js';
import { maintenanceHeld } from '../maintenance/cooperative-gate.js';
/**
 * bootSessionHost — one session-host bring-up for both hosts
 * (wiring-unification B5, design §B3 "session-host bring-up + PTY factory").
 *
 * Before B5 each host wrote its own copy: cloud started a persistent
 * `SessionHostController` (reconnect + host-event hook) and gave the PTY
 * factory a STABLE client id; standalone used a per-request control plane
 * with no event subscription and a per-pid client id (`daemon-<pid>`), which
 * forced a `force` write re-acquire on every restored session after each
 * daemon restart (session-host-transport.ts `acquire_write` fallback).
 *
 * Winner (D7): the cloud shape for both. Standalone's client id becomes
 * `standalone_<machineId>` — it force-acquires once after this change, then
 * survives restarts. Standalone also gains the host-event hook, so a runtime
 * transition flushes its dashboard's modal / diagnostics topics like cloud.
 *
 * `bootConfig()` is what `DaemonBootConfig.sessionHost` takes.
 */

import type { SessionHostEndpoint, SessionHostEvent } from '@adhdev/session-host-core';
import { SessionHostPtyTransportFactory } from '../cli-adapters/session-host-transport.js';
import type { PtyTransportFactory } from '../cli-adapters/pty-transport.js';
import type { CliTransportFactoryParams, HostedCliRuntimeDescriptor } from '../commands/cli-manager.js';
import type { SessionHostBoot } from '../boot/daemon-components.js';
import { getObservedSessionHostIdentity, listHostedCliRuntimes } from './runtime-support.js';
import { SessionHostController } from './session-host-controller.js';
import { createWedgedHostSupervisor, type WedgedHostSupervisorDeps, type WedgedHostSupervisorOptions } from './wedged-host-supervisor.js';
import { LOG } from '../logging/logger.js';

export type SessionHostManagedBy = 'adhdev-cloud' | 'adhdev-standalone';

export interface SessionHostBootOptions {
    /** Resolve (spawning when needed) the package's own session host. Re-called by the PTY factory before each spawn. */
    ensureReady(): Promise<SessionHostEndpoint>;
    /** Session-host app name the runtimes are created under (cloud: `resolveSessionHostAppName()`). */
    appName?: string;
    /** Host instance identity observed by ensureReady; defaults to diagnostics hostStartedAt. */
    getHostIdentity?(endpoint: SessionHostEndpoint): string | undefined;
    /** Stable write-owner client id = the daemon's status instance id (`daemon_<mid>` / `standalone_<mid>`). */
    clientId: string;
    /** `meta.managedBy` stamp; also the restore filter tag. */
    managedBy: SessionHostManagedBy;
    /** Every host event (after the controller's own logging). */
    onHostEvent?(event: SessionHostEvent): void;
    /**
     * Probe/identity/capture/kill for a host that is alive but serves nothing
     * (`ManagedSessionHost.wedgeRecoveryDeps()`). Omitted = no daemon-side
     * wedge recovery (the host's own watchdog still applies).
     */
    wedgeRecovery?: Pick<WedgedHostSupervisorDeps, 'probe' | 'identity' | 'capture' | 'kill'>;
    /** Test seam for supervisor timing. */
    wedgeRecoveryOptions?: WedgedHostSupervisorOptions;
    /** Test seam: the persistent controller (default {@link SessionHostController}). */
    createController?(
        endpoint: SessionHostEndpoint,
        onEvent: (event: SessionHostEvent) => void,
        respawn: () => Promise<unknown>,
    ): SessionHostController;
    /** Test seam: list hosted runtimes (default: core `listHostedCliRuntimes`). */
    listHostedRuntimes?(endpoint: SessionHostEndpoint, options?: { includeLaunchDetails?: boolean }): Promise<HostedCliRuntimeDescriptor[]>;
}

export interface SessionHostHandle {
    /** Last endpoint `ensureReady` resolved. */
    endpoint(): SessionHostEndpoint;
    /** Re-resolve (and remember) the endpoint — respawns a dead host. */
    ensure(): Promise<SessionHostEndpoint>;
    /** The persistent control plane (cloud-shaped for both hosts). */
    readonly control: SessionHostController;
    /** Replaces both hosts' `createPtyTransportFactory` lambdas. */
    ptyFactory(params: CliTransportFactoryParams): PtyTransportFactory;
    listHostedRuntimes(options?: { includeLaunchDetails?: boolean }): Promise<HostedCliRuntimeDescriptor[]>;
    /** `DaemonBootConfig.sessionHost`. */
    bootConfig(): SessionHostBoot;
    /** Detach from the host WITHOUT killing it (hosted CLIs outlive the daemon). */
    stop(): Promise<void>;
}

export async function bootSessionHost(opts: SessionHostBootOptions): Promise<SessionHostHandle> {
    let current = await opts.ensureReady();
    const identityOf = opts.getHostIdentity ?? getObservedSessionHostIdentity;
    let identity = identityOf(current);
    const replacedListeners = new Set<() => Promise<void> | void>();
    const notifyHostReplaced = async (): Promise<void> => {
        if (maintenanceHeld()) return;
        for (const listener of replacedListeners) {
            try {
                await listener();
            } catch { /* best-effort */ }
        }
    };
    // Single-flight: the PTY factory and the controller's dead-host respawn can both
    // land here at once, and two concurrent ensureReady calls would spawn two hosts.
    let inFlight: Promise<SessionHostEndpoint> | null = null;
    const ensure = (): Promise<SessionHostEndpoint> => {
        if (inFlight) return inFlight;
        const operation = opts.ensureReady()
            .then(async (endpoint) => {
                const nextIdentity = identityOf(endpoint);
                const sameEndpoint = endpoint.kind === current.kind && endpoint.path === current.path;
                const changed = !sameEndpoint
                    || (identity !== undefined && nextIdentity !== undefined && identity !== nextIdentity);
                current = endpoint;
                identity = nextIdentity ?? (sameEndpoint ? identity : undefined);
                // Restore can itself use the PTY factory. Release the startup
                // flight before listeners run so re-adoption can ensure again.
                if (inFlight === operation) inFlight = null;
                if (changed) await notifyHostReplaced();
                return endpoint;
            })
            .finally(() => { if (inFlight === operation) inFlight = null; });
        inFlight = operation;
        return inFlight;
    };
    const onEvent = (event: SessionHostEvent) => { if (!maintenanceHeld()) opts.onHostEvent?.(event); };
    const control = opts.createController
        ? opts.createController(current, onEvent, ensure)
        : new SessionHostController(current, onEvent, ensure);
    await control.start();
    const wedgeSupervisor = opts.wedgeRecovery
        ? createWedgedHostSupervisor({
            ...opts.wedgeRecovery,
            respawn: ensure,
            maintenanceHeld: () => maintenanceHeld(),
            log: (level, message) => LOG[level]('SessionHost', message),
        }, opts.wedgeRecoveryOptions)
        : null;
    wedgeSupervisor?.start();

    const listHostedRuntimes = (options?: { includeLaunchDetails?: boolean }) => options
        ? (opts.listHostedRuntimes ?? listHostedCliRuntimes)(current, options)
        : (opts.listHostedRuntimes ?? listHostedCliRuntimes)(current);
    const ptyFactory = (params: CliTransportFactoryParams): PtyTransportFactory => new SessionHostPtyTransportFactory({
        endpoint: current,
        ensureReady: async () => { await ensure(); },
        clientId: opts.clientId,
        runtimeId: params.runtimeId,
        providerType: params.providerType,
        workspace: params.workspace,
        attachExisting: params.attachExisting,
        ...(params.beforeCreate ? { beforeCreate: params.beforeCreate } : {}),
        ...(params.beforeResume ? { beforeResume: params.beforeResume } : {}),
        ...(params.onAttachDeferred ? { onAttachDeferred: params.onAttachDeferred } : {}),
        ...(params.expectedWorkspaceIdentity ? { expectedWorkspaceIdentity: params.expectedWorkspaceIdentity } : {}),
        ...(opts.appName ? { appName: opts.appName } : {}),
        meta: {
            // Launch-time record meta seeded at create time (SESSION-ACCUMULATION-LEAK
            // defense in depth, CliTransportFactoryParams.initialMeta); the three
            // fields below always win.
            ...(params.initialMeta ?? {}),
            cliArgs: params.cliArgs || [],
            providerSessionId: params.providerSessionId,
            managedBy: opts.managedBy,
        },
    });

    return {
        endpoint: () => current,
        ensure,
        control,
        ptyFactory,
        listHostedRuntimes,
        bootConfig: () => ({
            createPtyTransportFactory: ptyFactory,
            listHostedRuntimes,
            verifiedRetainedEndpoint: ensure,
            managedByTag: opts.managedBy,
            getBindingOwner: () => ({ namespace: opts.appName ?? resolveSessionHostAppName({ standalone: opts.managedBy === 'adhdev-standalone' }), endpoint: `${current.kind}:${current.path}`, managedBy: opts.managedBy, clientId: opts.clientId }),
            control,
            onHostReplaced: (listener) => {
                replacedListeners.add(listener);
            },
        }),
        stop: () => { wedgeSupervisor?.stop(); return control.stop(); },
    };
}

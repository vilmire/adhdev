/**
 * Live 2026-11-30 (cursor-cli worker): the task stayed in the input box as a
 * `[Pasted text #1 +148 lines]` chip while the provider FSM read busy, so the
 * "left idle -> it submitted" resend gate stopped pressing the submit key.
 * A busy FSM with the paste chip still on the input row is NOT a submit.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FsmDriver } from '../../../src/providers/spec/fsm-driver.js';
import { SEND_IN_FLIGHT_MAX_MS } from '../../../src/providers/spec/submit-policy.js';
import type {
    PtyTransportFactory, PtyRuntimeTransport, PtySpawnOptions,
} from '../../../src/cli-adapters/pty-transport.js';

const BP_OPEN = '\x1b[200~';
const BP_CLOSE = '\x1b[201~';
const BODY = 'TASK-HEAD. ' + 'do the thing, carefully. '.repeat(40);
const chip = (n: number) => `[Pasted text #${n} +40 lines]`;
/** The input row sits just above the footer (the last row); the cursor is left at its end. */
const inputRow = (text: string) => `\x1b[999;1H\x1b[1A\r\x1b[2K> ${text}`;
/** Rewrite the footer, then put the cursor back at the end of the input row. */
const footer = (text: string) => `\x1b[999;1H\x1b[2K${text}\x1b[1A\x1b[999C`;

class DrivablePty implements PtyRuntimeTransport {
    readonly pid = 4848;
    readonly ready = Promise.resolve();
    readonly writes: string[] = [];
    onWrite: ((data: string) => void) | null = null;
    private dataCb: ((chunk: string) => void) | null = null;
    private exitCb: ((info: { exitCode: number }) => void) | null = null;
    write(data: string): void { this.writes.push(data); const react = this.onWrite; if (react) queueMicrotask(() => react(data)); }
    resize(): void { /* no-op */ }
    kill(): void { this.exitCb?.({ exitCode: 0 }); }
    onData(cb: (chunk: string) => void): void { this.dataCb = cb; }
    onExit(cb: (info: { exitCode: number }) => void): void { this.exitCb = cb; }
    feed(chunk: string): void { this.dataCb?.(chunk); }
    /**
     * A session host's account of input (PtyRuntimeTransport.inputProvenance):
     * the hosted runtime every production CLI session runs on. `null` models a
     * host too old to announce inputs; `raw` (see readyDriver) removes the
     * method — a raw node-pty with no host at all.
     */
    host: { foreign: number; ownerAway: number; gaps: number; complete: boolean } | null = { foreign: 0, ownerAway: 0, gaps: 0, complete: true };
    inputProvenance(): { foreign: number; ownerAway: number; gaps: number; complete: boolean } | null { return this.host ? { ...this.host } : null; }
    /** Another client's input, announced by the host before it reaches the PTY. */
    hostInputFromOtherClient(): void { if (this.host) this.host.foreign += 1; }
    /** The host's compare-and-write (send_input_if_seq): refused unless the
     *  modelled account is known and complete; `refuseGuarded` models a host
     *  that saw other input in between. */
    refuseGuarded = false;
    async writeIfInputUnchanged(data: string): Promise<boolean> {
        if (!this.host || !this.host.complete || this.refuseGuarded) return false;
        this.write(data);
        return true;
    }
}

class DrivableFactory implements PtyTransportFactory {
    last: DrivablePty | null = null;
    constructor(private readonly raw = false) {}
    spawn(_command: string, _args: string[], _options: PtySpawnOptions): PtyRuntimeTransport {
        this.last = new DrivablePty();
        if (this.raw) {
            (this.last as { inputProvenance?: unknown }).inputProvenance = undefined;
            (this.last as { writeIfInputUnchanged?: unknown }).writeIfInputUnchanged = undefined;
        }
        return this.last;
    }
}

/** agy's send shape: bracketed-paste text, tail echo, a small budget. */
function spec(): Record<string, unknown> {
    return {
        $schema: 'adhdev:cli/spec@4',
        id: 'test.submit-unconfirmed',
        name: 'submit unconfirmed test',
        binary: '/bin/true',
        send_message: { submit_key: '\r', delay_ms_before_submit: 50, echo_confirm: 'tail', max_submit_resends: 3, posix_bracketed_paste_text: true },
        sections: { footer: { from_bottom: 1 } },
        states: [
            { id: 'starting', label: 'Starting', initial: true, status: 'idle' },
            { id: 'idle', label: 'Ready', status: 'idle' },
            { id: 'generating', label: 'Working', status: 'generating' },
        ],
        transitions: [
            { label: 'starting→idle', from: 'starting', to: 'idle', when: { section: 'footer', matches: '\\? for shortcuts' } },
            { label: 'idle→generating', from: 'idle', to: 'generating', when: { section: 'footer', matches: 'Thinking' } },
            { label: 'generating→idle', from: 'generating', to: 'idle', when: { section: 'footer', matches: '\\? for shortcuts' } },
        ],
    };
}

const tmpDirs: string[] = [];
const ORIGINAL_PLATFORM = process.platform;
function setPlatform(p: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

afterEach(() => {
    vi.useRealTimers();
    setPlatform(ORIGINAL_PLATFORM);
    while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function readyDriver(opts: { normalScreen?: boolean; raw?: boolean } = {}): Promise<{ driver: FsmDriver; pty: DrivablePty }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsm-submit-unconfirmed-'));
    tmpDirs.push(dir);
    const specPath = path.join(dir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify(spec()));
    const factory = new DrivableFactory(opts.raw === true);
    const driver = new FsmDriver({ specPath, workingDir: os.tmpdir(), hotReload: false, transportFactory: factory });
    driver.start();
    const pty = factory.last!;
    // The normal screen with scrollback (rows pushed off the top) is exact too.
    pty.feed((opts.normalScreen ? 'old 1\r\nold 2\r\n'.repeat(40) : '\x1b[?1049h') + inputRow('') + footer('? for shortcuts'));
    await vi.advanceTimersByTimeAsync(300);
    return { driver, pty };
}



const crs = (pty: DrivablePty) => pty.writes.filter(w => w === '\r').length;

/** A CLI whose footer reads busy as soon as it is pasted into; Enter submits only on the `takeOnCr`-th press (0 = never). */
function stuckBusyCli(pty: DrivablePty, takeOnCr: number): { composer: () => string } {
    let composer = ''; let n = 0; let pastes = 0;
    pty.onWrite = (data) => {
        if (data.startsWith(BP_OPEN)) { pastes += 1; composer += chip(pastes); pty.feed(inputRow(composer) + footer('Thinking')); }
        else if (data === '\r') {
            n += 1;
            if (takeOnCr && n === takeOnCr) { composer = ''; pty.feed(inputRow('') + footer('Thinking')); }
        }
    };
    return { composer: () => composer };
}

describe('busy FSM with the paste chip still in the composer', () => {
    it('keeps pressing the submit key until the chip is taken', async () => {
        vi.useFakeTimers();
        setPlatform('darwin');
        const { driver, pty } = await readyDriver();
        const cli = stuckBusyCli(pty, 3);
        try {
            driver.sendMessageWithDisposition(BODY, false, 'task:stuck:n0');
            await vi.advanceTimersByTimeAsync(60_000);
            expect(cli.composer()).toBe('');
            expect(crs(pty)).toBe(3); // stops once the chip is gone
        } finally { driver.shutdown(); }
    });

    it('a CLI that never takes it exhausts the bounded budget (no endless Enter spam)', async () => {
        vi.useFakeTimers();
        setPlatform('darwin');
        const { driver, pty } = await readyDriver();
        stuckBusyCli(pty, 0);
        try {
            driver.sendMessageWithDisposition(BODY, false, 'task:never:n0');
            await vi.advanceTimersByTimeAsync(120_000);
            expect(crs(pty)).toBeGreaterThanOrEqual(3);
            expect(crs(pty)).toBeLessThanOrEqual(3 + 1);
        } finally { driver.shutdown(); }
    });
});

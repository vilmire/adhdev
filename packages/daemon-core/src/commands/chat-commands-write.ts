import { MAX_OUTGOING_MESSAGE_ID_LENGTH } from '../seqscribe/outgoing-receipt.js';
import { OutgoingReceiptStore } from '../sessions/outgoing-receipt-store.js';
import { resolveConfigDir } from '../config/config-dir.js';
import { matchesProviderApprovalTarget, projectProviderApproval } from '../status/provider-approval.js';
import { prepareOwnerActionChat } from '../assistant/assistant-action-ingress.js';
import { captureOwnerUploads, withOwnerUploadNote } from './owner-upload-ingress.js';
import { modalIdentity, checkAssistantExecutionGuard } from '../assistant/assistant-execution.js';
/**
 * Chat Commands — write side: handleSendChat, handleListChats, handleNewChat,
 * handleSwitchChat, handleSetMode, handleChangeModel,
 * handleResolveAction and the send/mode/model helpers they use.
 */

import type { CommandResult, CommandHelpers, CommandContext } from './handler.js';
import { normalizeInputEnvelope, type InputEnvelope, type ProviderModule, type ProviderScripts } from '../providers/contracts.js';
import { assertTextOnlyInput } from '../providers/provider-input-support.js';
import { pickApprovalButton, pickLeastPrivilegeApprovalButton, isNegativeApprovalLabel } from '../providers/approval-utils.js';
import { LOG } from '../logging/logger.js';
import { mintLegacyMessageId, preserveTrustedOwnerIngress, readCommandSource, readMessageId, readOutboundOrigin, readSendPolicy, readUnverifiedDashboardInput } from './command-args.js';
import { reportSessionChatInput } from '../assistant/assistant-human-input.js';
import type { SubmitOutcome } from '@adhdev/mesh-shared';
import { createSessionInputService, type SessionInputService } from '../sessions/session-input-service.js';
import { buildSessionInputTarget, type SessionInputAdapterLike, type SessionInputInstanceLike } from '../sessions/session-input-target.js';
import {
    READ_CHAT_PROVIDER_EVAL_TIMEOUT_MS,
    getCurrentManagerKey,
    getCurrentProviderType,
    getTargetTransport,
    getTargetedCliAdapter,
    getTargetInstance,
    isExtensionTransport,
    parseMaybeJson,
} from './chat-commands-shared.js';

type LegacyStringScript = (params?: Record<string, unknown> | string) => string;

function getSendChatInputEnvelope(args: any): InputEnvelope {
    return normalizeInputEnvelope(args?.input ? { input: args.input } : args);
}

function callLegacyTextScript(script: ProviderScripts[keyof ProviderScripts] | undefined, text: string): string | null {
    if (typeof script !== 'function') return null;
    return (script as LegacyStringScript)(text);
}

function didProviderConfirmSend(result: any): boolean {
    const parsed = parseMaybeJson(result);
    if (parsed === true) return true;
    if (typeof parsed === 'string') {
        const normalized = parsed.trim().toLowerCase();
        return normalized === 'ok' || normalized === 'sent' || normalized === 'success' || normalized === 'true';
    }
    if (!parsed || typeof parsed !== 'object') return false;

    return parsed.sent === true
        || parsed.success === true
        || parsed.ok === true
        || parsed.submitted === true
        || parsed.dispatched === true;
}

async function readExtensionChatState(h: CommandHelpers): Promise<any | null> {
    try {
        const evalResult = await h.evaluateProviderScript('readChat', undefined, READ_CHAT_PROVIDER_EVAL_TIMEOUT_MS);
        if (!evalResult?.result) return null;
        const parsed = parseMaybeJson(evalResult.result);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

function getStateMessageCount(state: any): number {
    return Array.isArray(state?.messages) ? state.messages.length : 0;
}

function getStateLastSignature(state: any): string {
    const messages = Array.isArray(state?.messages) ? state.messages : [];
    const last = messages[messages.length - 1];
    if (!last) return '';
    return `${last.role || ''}:${String(last.content || '').replace(/\s+/g, ' ').trim()}`;
}

async function getStableExtensionBaseline(h: CommandHelpers): Promise<any | null> {
    const first = await readExtensionChatState(h);
    if (getStateMessageCount(first) > 0 || getStateLastSignature(first)) return first;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await readExtensionChatState(h);
    return getStateMessageCount(second) >= getStateMessageCount(first) ? second : first;
}

async function verifyExtensionSendObserved(h: CommandHelpers, before: any): Promise<boolean> {
    const beforeCount = getStateMessageCount(before);
    const beforeSignature = getStateLastSignature(before);
    for (let attempt = 0; attempt < 12; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const state = await readExtensionChatState(h);
        if (state?.status === 'waiting_approval') return true;
        const afterCount = getStateMessageCount(state);
        const afterSignature = getStateLastSignature(state);
        if (afterCount > beforeCount) return true;
        if (afterSignature && afterSignature !== beforeSignature) return true;
    }
    return false;
}

// ─── CLI sends: one OutboundMessage into SessionInputService ─────────────

/**
 * Handler-local fallback service for a command context built without the
 * daemon's shared one (tests, embedders). The live daemon passes
 * `DaemonCliManager.input` as `ctx.sessionInput`, so the dashboard shares the
 * one `messageId` dedupe with mesh dispatch and turn-ledger notices.
 */
const fallbackSessionInput = new WeakMap<CommandContext, SessionInputService>();

function sessionInputFor(h: CommandHelpers): SessionInputService {
    if (h.ctx.sessionInput) return h.ctx.sessionInput;
    let service = fallbackSessionInput.get(h.ctx);
    if (!service) {
        const ctx = h.ctx;
        service = createSessionInputService({
            receiptStore: new OutgoingReceiptStore(`${resolveConfigDir()}/outgoing-receipts`),
            resolveSession: (sessionId) => {
                const adapter = ctx.adapters?.get(sessionId) ?? null;
                const instance = ctx.instanceManager?.getInstance(sessionId) ?? null;
                if (!adapter && !instance) return null;
                const providerType = adapter?.cliType || (instance as { type?: string } | null)?.type;
                const provider = providerType
                    ? (ctx.providerLoader?.resolve(providerType) || ctx.providerLoader?.getMeta(providerType) || h.getProvider(providerType))
                    : null;
                return buildSessionInputTarget({
                    adapter: adapter as unknown as SessionInputAdapterLike | null,
                    instance: instance as unknown as SessionInputInstanceLike | null,
                    provider,
                });
            },
            log: (level, msg) => (level === 'debug' ? LOG.debug : level === 'info' ? LOG.info : LOG.warn)('SessionInput', msg),
        });
        fallbackSessionInput.set(ctx, service);
    }
    return service;
}

/**
 * The session key a `send_chat` / `cancel_queued_chat` targets — the key the
 * CLI adapter map and the instance manager share. Resolved through the same
 * helpers the handler has always used (`getTargetedCliAdapter`, then the
 * registry's instance key), so routing is unchanged.
 */
function resolveInputSessionKey(h: CommandHelpers, args: any, providerType: string | undefined): string | null {
    const adapter = getTargetedCliAdapter(h, args, providerType);
    if (adapter && h.ctx.adapters) {
        for (const [key, candidate] of h.ctx.adapters) {
            if (candidate === adapter) return key;
        }
    }
    const targetSessionId = typeof args?.targetSessionId === 'string' ? args.targetSessionId.trim() : '';
    const sessionId = targetSessionId || h.currentSession?.sessionId || '';
    if (!sessionId) return null;
    const session = h.ctx.sessionRegistry?.get(sessionId);
    const key = session?.adapterKey || session?.instanceKey || sessionId;
    return h.ctx.adapters?.has(key) || h.ctx.instanceManager?.getInstance(key) ? key : null;
}

function interruptFields(outcome: SubmitOutcome): Record<string, unknown> {
    if ((outcome.kind === 'delivered' || outcome.kind === 'queued') && outcome.interrupt) {
        return { interrupted: true, interruptKey: outcome.interrupt.keyName, interruptConfidence: outcome.interrupt.confidence };
    }
    return {};
}

/**
 * `SubmitOutcome` → the `send_chat` command result the dashboard reads
 * (`sent`/`queued`/`submitted`/`queuedWithAgent`/`deduplicated`/`restored`).
 * `submitted` is true only for a body written as a real turn; the agent-queue
 * split write is `queuedWithAgent` (in the CLI's queue, not answered yet).
 */
export function sendChatResultFromOutcome(outcome: SubmitOutcome, messageId: string, transport: 'pty', targetAgent?: string): CommandResult {
    switch (outcome.kind) {
        case 'delivered':
            if (outcome.route === 'agent_queue') {
                return { success: true, sent: true, method: 'pty-adapter-agent-queue', targetAgent, messageId, submitted: false, queuedWithAgent: true };
            }
            return {
                success: true,
                sent: true,
                method: outcome.route === 'interrupt' ? 'pty-adapter-interrupt' : `${transport}-adapter`,
                targetAgent,
                messageId,
                submitted: true,
                ...interruptFields(outcome),
            };
        case 'queued':
            return { success: true, sent: false, queued: true, submitted: false, position: outcome.position, method: `${transport}-adapter`, targetAgent, messageId, ...interruptFields(outcome) };
        case 'duplicate':
            return { success: true, sent: false, deduplicated: true, messageId };
        case 'refused':
            return {
                success: false,
                sent: false,
                reason: outcome.reason,
                error: outcome.message || `send refused: ${outcome.reason}`,
                messageId,
                ...(outcome.restored !== undefined ? { restored: outcome.restored } : {}),
            };
    }
}

/** Receipt evidence is optional after the service has accepted native input. */
function chatReceipt(service: SessionInputService, sessionId: string, messageId: string): Record<string, unknown> {
    try {
        const outgoingReceipt = service.getReceipts(sessionId, [messageId])[0];
        if (outgoingReceipt && !service.isReceiptUnverified?.(messageId)) return { outgoingReceipt };
    } catch (error) {
        LOG.warn('OutgoingReceipt', `Receipt unverified for ${messageId}: ${(error as Error).message}`);
    }
    return { receiptUnverified: true, deliveryNote: 'Receipt unverified. Retain the same messageId for any retry.' };
}

async function submitCliChat(h: CommandHelpers, args: any, input: InputEnvelope, provider: ProviderModule | undefined, transport: 'pty'): Promise<CommandResult> {
    const sessionKey = resolveInputSessionKey(h, args, provider?.type);
    if (!sessionKey) {
        return { success: false, error: `CLI instance not found for ${provider?.type || args?.agentType || 'unknown'}` };
    }
    const service = sessionInputFor(h);
    const policy = readSendPolicy(args, (flag) => LOG.debug('Command', `[send_chat] legacy '${flag}' flag mapped to policy (session ${sessionKey})`));
    let messageId = readMessageId(args);
    if (!messageId && policy.mode !== 'queue') {
        // LEGACY (one release): a pre-D dashboard presses Send now on a parked
        // bubble by TEXT; find the id this service parked that text under.
        messageId = await service.findParkedMessageIdByText(sessionKey, input.textFallback);
        if (messageId) LOG.debug('Command', `[send_chat] legacy text-keyed ${policy.mode} resolved to parked ${messageId}`);
        else {
            // ★ DUPLICATE-GATE-REARM (live 2026-09-24, darwin): do NOT fall
            // through to a freshly minted id here. An out-of-band policy means
            // "deliver the body the owner is already looking at" — it is a
            // RESUBMIT under a new policy, never a new logical send. Minting a
            // new identity for it bypasses every dedupe layer at once, because
            // all three are keyed by `messageId`: the settled map has never
            // seen the new id (so the `delivered` check in `run()` cannot
            // fire), the driver FIFO does not hold it (so `parked` is false),
            // and `splitWrite` therefore takes the NOT-parked branch and writes
            // a FRESH body — while the original entry stays parked and the idle
            // drain writes it again seconds later. That is the observed
            // "send suppressed — duplicate" followed 4s later by a second
            // mid-generation write of the same body: one press, two turns.
            //
            // Failing closed is the correct answer and costs nothing real. The
            // only way to reach here is an out-of-band press whose body this
            // daemon has no record of parking — the FIFO entry was already
            // drained, discarded by a session teardown, or belongs to a daemon
            // that has since restarted. In every one of those cases there is no
            // parked body to promote, so the honest outcome is to say so rather
            // than to invent one. A caller that genuinely wants a NEW message
            // sent says so by using `queue` (or by minting its own id), and
            // that path is untouched below.
            LOG.info(
                'Command',
                `[send_chat] ${policy.mode} refused — no parked body matched (session ${sessionKey}); `
                + 'refusing rather than minting a new messageId, which would bypass the messageId dedupe and double-send',
            );
            return {
                success: false,
                sent: false,
                reason: 'not_parked',
                error: 'That message is no longer waiting to be sent — it was already delivered or the queue was cleared.',
            };
        }
    }
    if (!messageId) messageId = mintLegacyMessageId();
    let prepared: ReturnType<typeof prepareOwnerActionChat> | undefined;
    const uploadNote = captureOwnerUploads(args, sessionKey, messageId, input);
    const decorate = (env: InputEnvelope): InputEnvelope => (uploadNote ? withOwnerUploadNote(env, uploadNote) : env);
    // The note rides on the submitted input itself so a FIFO-parked body carries it too.
    const outbound = decorate(input);
    const outcome = await service.submit(preserveTrustedOwnerIngress(args, {
        messageId,
        sessionId: sessionKey,
        input: outbound,
        origin: readOutboundOrigin(args, 'dashboard'),
        policy,
        createdAt: Date.now(),
    }), () => {
        prepared = prepareOwnerActionChat({ sessionRegistry: h.ctx.sessionRegistry, instanceManager: h.ctx.instanceManager, cliManager: h.ctx.adapters ? { adapters: h.ctx.adapters } : undefined }, readCommandSource(args), sessionKey, input.textFallback ?? '', args?.assistantOwnerAction, args?.expectedOwnerModalIdentity, args?.expectedOwnerApprovalTarget);
        if (!prepared.success) return { refusal: prepared.code };
        if (prepared.text === input.textFallback) return outbound;
        // Keep every original image/part. Only the native delivery body receives
        // the daemon-issued authorization; logical receipt identity stays original.
        const hasTextPart = input.parts.some(part => part.type === 'text' && part.text.trim());
        return decorate({ ...input, textFallback: prepared.text,
            parts: [...input.parts, { type: 'text' as const, text: hasTextPart ? prepared.text.slice(input.textFallback.length) : prepared.text }] });
    });
    if (prepared && !prepared.success) return { ...prepared, error: prepared.code, sent: false,
        messageId, ...chatReceipt(service, sessionKey, messageId) };
    // Assistant input attribution (§4.10.2 check 5): the hook keeps only
    // router-stamped dashboard sources and only the bound assistant session.
    const requested = typeof args?.targetSessionId === 'string' ? args.targetSessionId.trim() : '';
    reportSessionChatInput({ sessionIds: requested && requested !== sessionKey ? [sessionKey, requested] : [sessionKey], messageId, source: readCommandSource(args), outcome, unverified: readUnverifiedDashboardInput(args),
        ...(typeof input.textFallback === 'string' && !args?.assistantOwnerAction ? { text: input.textFallback } : {}) });
    const receiptFields = chatReceipt(service, sessionKey, messageId);
    const parkedDuplicate = outcome.kind === 'duplicate' && await service.isParked(sessionKey, messageId);
    return { ...sendChatResultFromOutcome(outcome, messageId, transport, provider?.type),
        ...(parkedDuplicate ? { queued: true } : {}),
        ...receiptFields,
        ...(prepared && 'expiresAt' in prepared ? { ownerActionExpiresAt: prepared.expiresAt, ownerActionRetry: 'If execution expires while queued or busy, select the current permission again. Consent is never renewed automatically.' } : {}) };
}

export async function handleSendChat(h: CommandHelpers, args: any): Promise<CommandResult> {
    const input = getSendChatInputEnvelope(args);
    const text = input.textFallback;
    const hasInput = input.parts.length > 0 || (typeof text === 'string' && text.trim().length > 0);
    if (!hasInput) return { success: false, error: 'input required' };
    const _log = (msg: string) => LOG.debug('Command', `[send_chat] ${msg}`);
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);

    const _logSendSuccess = (method: string, targetAgent?: string) => {
        // Sending and transcript persistence are intentionally decoupled.
        // User turns should reach history through read_chat/runtime transcript sync,
        // not by eagerly appending the outgoing input here.
        return { success: true, sent: true, method, targetAgent };
    };

    // CLI: the one send funnel (wiring-unification D2). IDE/extension (CDP)
    // sends below are a different mechanism (provider scripts in a browser page)
    // and are not part of it.
    if (transport === 'pty') {
        return submitCliChat(h, args, input, provider, transport);
    }

    assertTextOnlyInput(provider, input);
    if (!text) return { success: false, error: 'text required' };

    // Extension transport: via AgentStreamManager
    if (isExtensionTransport(transport)) {
        _log(`Extension: ${provider?.type || 'unknown_extension'}`);
        // Method 1: provider sendMessage script via evaluateInSession
        try {
            const beforeState = await getStableExtensionBaseline(h);
            const evalResult = await h.evaluateProviderScript('sendMessage', { message: text }, 30000);
            if (evalResult?.result) {
                const parsed = parseMaybeJson(evalResult.result);
                if (didProviderConfirmSend(parsed)) {
                    const observed = await verifyExtensionSendObserved(h, beforeState);
                    if (observed) {
                        _log(`Extension script sent OK`);
                        return _logSendSuccess('extension-script');
                    }
                    _log(`Extension script reported send but no chat-state change was observed`);
                }
                if (parsed?.needsTypeAndSend) {
                    _log(`Extension needsTypeAndSend → AgentStreamManager`);
                }
            }
        } catch (e: any) {
            _log(`Extension script error: ${e.message}`);
        }
        // Method 2: AgentStreamManager
        const extensionSessionId = h.currentSession?.sessionId;
        if (h.agentStream && h.getCdp() && extensionSessionId) {
            const ok = await h.agentStream.sendToSession(h.getCdp()!, extensionSessionId, text);
            if (ok) {
                _log(`AgentStreamManager sent OK`);
                return _logSendSuccess('agent-stream');
            }
        }
        return { success: false, error: `Extension '${provider?.type || 'unknown_extension'}' send failed` };
    }

    // IDE category (default): provider sendMessage script is authoritative when present.
    const targetCdp = h.getCdp();
    if (!targetCdp?.isConnected) {
        const managerKey = getCurrentManagerKey(h);
        _log(`No CDP for ${managerKey}`);
        return { success: false, error: `CDP for ${managerKey || 'unknown'} not connected` };
    }

    _log(`Targeting IDE: ${getCurrentManagerKey(h)}`);
    const sendScript = h.getProviderScript('sendMessage', { message: text });
    if (sendScript) {
        try {
            const result = await targetCdp.evaluate(sendScript, 30000);
            const parsed: any = parseMaybeJson(result);
            if (didProviderConfirmSend(parsed)) {
                _log(`sendMessage script OK`);
                return _logSendSuccess('script');
            }
            if (parsed?.needsTypeAndSend && parsed?.selector) {
                try {
                    const sent = await targetCdp.typeAndSend(parsed.selector, text);
                    if (sent) {
                        _log(`typeAndSend(script.selector=${parsed.selector}) success`);
                        return _logSendSuccess('typeAndSend-script');
                    }
                } catch (e: any) {
                    _log(`typeAndSend(script.selector) failed: ${e.message}`);
                }
            }
            if (parsed?.needsTypeAndSend && parsed?.clickCoords) {
                try {
                    const { x, y } = parsed.clickCoords;
                    const sent = await targetCdp.typeAndSendAt(x, y, text);
                    if (sent) {
                        _log(`typeAndSendAt(${x},${y}) success`);
                        return _logSendSuccess('typeAndSendAt-script');
                    }
                } catch (e: any) {
                    _log(`typeAndSendAt failed: ${e.message}`);
                }
            }
            if (parsed?.needsTypeAndSend && provider?.inputMethod === 'cdp-type-and-send' && provider.inputSelector) {
                try {
                    const sent = await targetCdp.typeAndSend(provider.inputSelector, text);
                    if (sent) {
                        _log(`typeAndSend(provider.inputSelector=${provider.inputSelector}) success`);
                        return _logSendSuccess('typeAndSend-provider');
                    }
                } catch (e: any) {
                    _log(`typeAndSend(provider) failed: ${e.message}`);
                }
            }
            if (parsed?.needsTypeAndSend && provider?.webviewMatchText && provider?.scripts?.webviewSendMessage) {
                try {
                    const webviewScript = callLegacyTextScript(provider.scripts.webviewSendMessage, text);
                    if (webviewScript && targetCdp.evaluateInWebviewFrame) {
                        const matchText = provider.webviewMatchText;
                        const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
                        const wvResult = await targetCdp.evaluateInWebviewFrame(webviewScript, matchFn);
                        const wvParsed: any = parseMaybeJson(wvResult);
                        if (didProviderConfirmSend(wvParsed)) {
                            _log(`webviewSendMessage OK`);
                            return _logSendSuccess('webview-script');
                        }
                    }
                } catch (e: any) {
                    _log(`webviewSendMessage failed: ${e.message}`);
                }
            }
            return { success: false, error: parsed?.error || 'Provider sendMessage did not confirm send' };
        } catch (e: any) {
            _log(`sendMessage script failed: ${e.message}`);
            return { success: false, error: `Provider sendMessage failed: ${e.message}` };
        }
    }

    if (provider?.webviewMatchText && provider?.scripts?.webviewSendMessage) {
        try {
            const webviewScript = callLegacyTextScript(provider.scripts.webviewSendMessage, text);
            if (webviewScript && targetCdp.evaluateInWebviewFrame) {
                const matchText = provider.webviewMatchText;
                const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
                const wvResult = await targetCdp.evaluateInWebviewFrame(webviewScript, matchFn);
                const wvParsed: any = parseMaybeJson(wvResult);
                if (didProviderConfirmSend(wvParsed)) {
                    _log(`webviewSendMessage OK`);
                    return _logSendSuccess('webview-script');
                }
            }
        } catch (e: any) {
            _log(`webviewSendMessage failed: ${e.message}`);
        }
    }

    if (provider?.inputMethod === 'cdp-type-and-send' && provider.inputSelector) {
        try {
            const sent = await targetCdp.typeAndSend(provider.inputSelector, text);
            if (sent) {
                _log(`typeAndSend(provider.inputSelector=${provider.inputSelector}) success`);
                return _logSendSuccess('typeAndSend-provider');
            }
        } catch (e: any) {
            _log(`typeAndSend(provider) failed: ${e.message}`);
        }
    }

    _log('All methods failed');
    return { success: false, error: 'No provider method could send the message' };
}

/**
 * (QUEUED-SEND-CANCEL) Withdraw a body that is parked in the driver's FIFO but
 * has NOT been written to the PTY yet.
 *
 * ★ Why the daemon has to be involved at all: a queued send is not just a UI
 * state — `FsmDriver.pendingSends` genuinely holds the body and the idle drain
 * WILL write it. A dashboard that merely hid its bubble would be lying: the
 * agent would answer the "cancelled" message minutes later. Cancellation has to
 * remove the body at the only place that holds it.
 *
 * ★ Keyed by `messageId` (wiring-unification D2): the FIFO entry carries the id
 * the dashboard minted, so the withdrawal is exact. A pre-D dashboard that sends
 * only the text is served for one release through the service's legacy
 * text → parked-id lookup (DEBUG-logged).
 *
 * ★ Reports `cancelled: 0` rather than failing when nothing matched — the race
 * the caller must distinguish: the queue drained while the owner was deciding,
 * and the agent already has the message. PTY-only by construction.
 */
export async function handleCancelQueuedChat(h: CommandHelpers, args: any): Promise<CommandResult> {
    const text = typeof args?.message === 'string' ? args.message : '';
    let messageId = readMessageId(args);
    if (!messageId && !text.trim()) return { success: false, error: 'messageId required' };

    const _log = (msg: string) => LOG.debug('Command', `[cancel_queued_chat] ${msg}`);
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);

    if (transport !== 'pty') {
        return { success: false, error: `cancel_queued_chat is only supported on PTY sessions (got ${transport || 'unknown'})` };
    }

    const sessionKey = resolveInputSessionKey(h, args, provider?.type);
    if (!sessionKey) {
        return { success: false, error: 'CLI adapter not found for this session' };
    }
    const service = sessionInputFor(h);
    if (!messageId) {
        messageId = await service.findParkedMessageIdByText(sessionKey, text);
        _log(`legacy text-keyed cancel resolved to ${messageId || 'nothing parked'}`);
        if (!messageId) return { success: true, cancelled: 0, removed: false };
    }
    const { removed, unsupported } = await service.withdraw(sessionKey, messageId);
    if (unsupported) return { success: false, error: 'This session does not support cancelling a queued send' };
    _log(`${removed ? 'withdrew' : 'nothing parked under'} ${messageId} (session ${sessionKey})`);
    return {
        success: true,
        cancelled: removed ? 1 : 0,
        // `false` is the honest answer to "did I stop it?" when the FIFO had
        // already drained — the caller must not clear its bubble on this.
        removed,
        messageId,
    };
}

export async function handleListChats(h: CommandHelpers, args: any): Promise<CommandResult> {
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);

    // Extension transport: via AgentStreamManager
    if (isExtensionTransport(transport) && h.agentStream && h.getCdp() && h.currentSession?.sessionId) {
        try {
            const chats = await h.agentStream.listSessionChats(h.getCdp()!, h.currentSession.sessionId);
            LOG.info('Command', `[list_chats] Extension: ${chats.length} chats`);
            return { success: true, chats };
        } catch (e: any) {
            LOG.info('Command', `[list_chats] Extension error: ${e.message}`);
        }
    }

    // webview IDE
    try {
        const webviewScript = h.getProviderScript('webviewListSessions') || h.getProviderScript('webview_list_sessions');
        if (webviewScript) {
            const matchText = provider?.webviewMatchText;
            const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
            const raw = await h.getCdp()?.evaluateInWebviewFrame?.(webviewScript, matchFn);
            let parsed: any = raw;
            if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { } }
            if (parsed?.sessions) {
                LOG.info('Command', `[list_chats] Webview OK: ${parsed.sessions.length} chats`);
                return { success: true, chats: parsed.sessions };
            }
        }
    } catch (e: any) {
        LOG.info('Command', `[list_chats] Webview error: ${e.message}`);
    }

    // IDE/default: evaluateProviderScript
    try {
        const evalResult = await h.evaluateProviderScript('listSessions');
        if (evalResult) {
            let parsed = evalResult.result;
            if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { } }
            if (parsed?.sessions && Array.isArray(parsed.sessions)) {
                LOG.info('Command', `[list_chats] OK: ${parsed.sessions.length} chats`);
                return { success: true, chats: parsed.sessions };
            }
            if (parsed?.chats && Array.isArray(parsed.chats)) {
                LOG.info('Command', `[list_chats] OK: ${parsed.chats.length} chats`);
                return { success: true, chats: parsed.chats };
            }
            if (Array.isArray(parsed)) {
                LOG.info('Command', `[list_chats] OK: ${parsed.length} chats`);
                return { success: true, chats: parsed };
            }
        }
    } catch (e: any) {
        LOG.info('Command', `[list_chats] error: ${e.message}`);
    }

    return { success: false, error: 'listSessions script not available for this provider' };
}

export async function handleNewChat(h: CommandHelpers, args: any): Promise<CommandResult> {
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);

    if (transport === 'pty') {
        const adapter = getTargetedCliAdapter(h, args, provider?.type);
        if (!adapter) return { success: false, error: 'CLI adapter not running' };
        if (typeof adapter.clearHistory === 'function') {
            adapter.clearHistory();
            return { success: true, cleared: true };
        }
        return { success: false, error: 'new_chat not supported by this CLI provider' };
    }

    if (isExtensionTransport(transport) && h.agentStream && h.getCdp() && h.currentSession?.sessionId) {
        const ok = await h.agentStream.newSession(h.getCdp()!, h.currentSession.sessionId);
        return { success: ok };
    }

    // webview IDE
    try {
        const webviewScript = h.getProviderScript('webviewNewSession') || h.getProviderScript('webview_new_session');
        if (webviewScript) {
            const matchText = provider?.webviewMatchText;
            const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
            const raw = await h.getCdp()?.evaluateInWebviewFrame?.(webviewScript, matchFn);
            if (raw) return { success: true, result: raw };
        }
    } catch (e: any) {
        return { success: false, error: `webviewNewSession failed: ${e.message}` };
    }

    try {
        const evalResult = await h.evaluateProviderScript('newSession');
        if (evalResult) return { success: true };
    } catch (e: any) {
        return { success: false, error: `newSession failed: ${e.message}` };
    }

    return { success: false, error: 'newSession script not available for this provider' };
}

export async function handleSwitchChat(h: CommandHelpers, args: any): Promise<CommandResult> {
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);
    const managerKey = getCurrentManagerKey(h);
    const sessionId = args?.sessionId || args?.id || args?.chatId;
    if (!sessionId) return { success: false, error: 'sessionId required' };
    LOG.info('Command', `[switch_chat] sessionId=${sessionId}, manager=${managerKey}`);

    if (isExtensionTransport(transport) && h.agentStream && h.getCdp() && h.currentSession?.sessionId) {
        const ok = await h.agentStream.switchConversation(h.getCdp()!, h.currentSession.sessionId, sessionId);
        return { success: ok, result: ok ? 'switched' : 'failed' };
    }

    const cdp = h.getCdp(managerKey);
    if (!cdp?.isConnected) return { success: false, error: 'CDP not connected' };

    // webview IDE
    try {
        const webviewScript = h.getProviderScript('webviewSwitchSession', { SESSION_ID: JSON.stringify(sessionId) });
        if (webviewScript) {
            const matchText = provider?.webviewMatchText;
            const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
            const raw = await cdp.evaluateInWebviewFrame?.(webviewScript, matchFn);
            if (raw) return { success: true, result: raw };
        }
    } catch (e: any) {
        return { success: false, error: `webviewSwitchSession failed: ${e.message}` };
    }

    const switchParams = {
        sessionId,
        title: sessionId,
        id: sessionId,
        SESSION_ID: JSON.stringify(sessionId),
    };
    const script = h.getProviderScript('switchSession', switchParams)
        || h.getProviderScript('switch_session', switchParams);
    if (!script) return { success: false, error: 'switch_session script not available' };

    try {
        const raw = await cdp.evaluate(script, 15000);
        LOG.info('Command', `[switch_chat] result: ${raw}`);

        let parsed: any = null;
        try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { }

        if (parsed?.action === 'click' && parsed.clickX && parsed.clickY) {
            const x = Math.round(parsed.clickX);
            const y = Math.round(parsed.clickY);
            LOG.info('Command', `[switch_chat] CDP click at (${x}, ${y}) for "${parsed.title}"`);
            await cdp.send('Input.dispatchMouseEvent', {
                type: 'mousePressed', x, y, button: 'left', clickCount: 1
            });
            await cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseReleased', x, y, button: 'left', clickCount: 1
            });
            await new Promise(r => setTimeout(r, 2000));

            // Auto-handle workspace selection dialog
            const wsResult = await cdp.evaluate(`
                (() => {
                    const inp = Array.from(document.querySelectorAll('input[type="text"]'))
                        .find(i => i.offsetWidth > 0 && (i.placeholder || '').includes('Select where'));
                    if (!inp) return null;
                    const rows = inp.closest('[class*="quickInput"]')?.querySelectorAll('[class*="cursor-pointer"]');
                    if (rows && rows.length > 0) {
                        const r = rows[0].getBoundingClientRect();
                        return JSON.stringify({ x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) });
                    }
                    return null;
                })()
            `, 5000);
            if (wsResult) {
                try {
                    const ws = JSON.parse(wsResult as string);
                    await cdp.send('Input.dispatchMouseEvent', {
                        type: 'mousePressed', x: ws.x, y: ws.y, button: 'left', clickCount: 1
                    });
                    await cdp.send('Input.dispatchMouseEvent', {
                        type: 'mouseReleased', x: ws.x, y: ws.y, button: 'left', clickCount: 1
                    });
                } catch { }
            }
            return { success: true, result: 'switched' };
        }

        if (parsed?.error) return { success: false, error: parsed.error };
        return { success: true, result: raw };
    } catch (e: any) {
        LOG.error('Command', `[switch_chat] error: ${e.message}`);
        return { success: false, error: e.message };
    }
}

export async function handleSetMode(h: CommandHelpers, args: any): Promise<CommandResult> {
    const provider = h.getProvider(args?.agentType);
    const mode = args?.mode || 'agent';

    // 1. webview setMode
    const webviewScript = h.getProviderScript('webviewSetMode', { MODE: JSON.stringify(mode) });
    if (webviewScript) {
        const cdp = h.getCdp();
        if (cdp?.isConnected) {
            try {
                const matchText = provider?.webviewMatchText;
                const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
                const raw = await cdp.evaluateInWebviewFrame?.(webviewScript, matchFn);
                let result: any = raw;
                if (typeof raw === 'string') { try { result = JSON.parse(raw); } catch { } }
                if (result?.success) return { success: true, mode, method: 'webview-script' };
            } catch (e: any) {
                LOG.info('Command', `[set_mode] webview script error: ${e.message}`);
            }
        }
    }

    // 2. main frame setMode
    const mainScript = h.getProviderScript('setMode', { MODE: JSON.stringify(mode) });
    if (mainScript) {
        try {
            const evalResult = await h.evaluateProviderScript('setMode', { MODE: JSON.stringify(mode) }, 15000);
            if (evalResult?.result) {
                let parsed = evalResult.result;
                if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { } }
                if (parsed?.success) return { success: true, mode, method: 'script' };
            }
        } catch (e: any) {
            LOG.info('Command', `[set_mode] script error: ${e.message}`);
        }
    }

    return { success: false, error: `setMode '${mode}' not supported by this provider` };
}

/**
 * Phase E: a successful runtime model / thinking change updates the session's
 * launch record (`current` + history). The addressed session is the explicit
 * `targetSessionId`, else the routed current session. A session with no launch
 * record (IDE / extension, or launched before Phase E) is a silent no-op.
 */
function recordRuntimeAxisChange(h: CommandHelpers, args: any, axis: 'model' | 'thinkingLevel', value: unknown): void {
    if (typeof value !== 'string' || !value.trim()) return;
    const targetSessionId = typeof args?.targetSessionId === 'string' && args.targetSessionId.trim()
        ? args.targetSessionId.trim()
        : h.currentSession?.sessionId;
    try {
        h.ctx.sessionRegistry?.updateLaunchAxis?.(targetSessionId, axis, value);
    } catch { /* provenance bookkeeping must never fail the command */ }
}

export async function handleChangeModel(h: CommandHelpers, args: any): Promise<CommandResult> {
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);
    const model = args?.model;

    LOG.info('Command', `[change_model] model=${model} provider=${provider?.type} transport=${transport} manager=${getCurrentManagerKey(h)} providerType=${getCurrentProviderType(h)}`);

    // 1. webview setModel
    const webviewScript = h.getProviderScript('webviewSetModel', { MODEL: JSON.stringify(model) });
    if (webviewScript) {
        const cdp = h.getCdp();
        if (cdp?.isConnected) {
            try {
                const matchText = provider?.webviewMatchText;
                const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
                const raw = await cdp.evaluateInWebviewFrame?.(webviewScript, matchFn);
                let result: any = raw;
                if (typeof raw === 'string') { try { result = JSON.parse(raw); } catch { } }
                if (result?.success) {
                    recordRuntimeAxisChange(h, args, 'model', model);
                    return { success: true, model, method: 'webview-script' };
                }
            } catch (e: any) {
                LOG.info('Command', `[change_model] webview script error: ${e.message}`);
            }
        }
    }

    // 2. main frame setModel
    const mainScript = h.getProviderScript('setModel', { MODEL: JSON.stringify(model) });
    if (mainScript) {
        try {
            const evalResult = await h.evaluateProviderScript('setModel', { MODEL: JSON.stringify(model) }, 15000);
            if (evalResult?.result) {
                let parsed = evalResult.result;
                if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { } }
                if (parsed?.success) {
                    recordRuntimeAxisChange(h, args, 'model', model);
                    return { success: true, model, method: 'script' };
                }
            }
        } catch (e: any) {
            LOG.info('Command', `[change_model] script error: ${e.message}`);
        }
    }

    return { success: false, error: 'changeModel not supported by this IDE provider' };
}

/**
 * Validate an explicit button on an exact-target (`approvalTarget`) resolve.
 * No button argument → ordinary approve/reject (`button: null`). Otherwise the
 * label must be a non-empty string, `button`/`buttonText` must agree, it must be
 * literally one of the target episode's offered buttons, a `buttonIndex` must
 * point at that same button, and the label's polarity must match the action
 * (a decline label is only pressed by `reject`, an affirmative only by `approve`).
 */
export function readExactTargetButton(args: any, offered: string[]):
    | { ok: true; button: string | null }
    | { ok: false; code: string; error: string } {
    const hasButton = args?.button !== undefined || args?.buttonText !== undefined;
    if (!hasButton && args?.buttonIndex === undefined) return { ok: true, button: null };
    const refuse = (code: string, error: string) => ({ ok: false as const, code, error });
    if (!hasButton) return refuse('approval_button_required', 'An exact provider button label is required with buttonIndex');
    if (args?.button !== undefined && args?.buttonText !== undefined && args.button !== args.buttonText) {
        return refuse('approval_button_mismatch', 'button and buttonText disagree');
    }
    const label = args?.button !== undefined ? args.button : args.buttonText;
    if (typeof label !== 'string' || !label.trim()) return refuse('approval_button_required', 'An exact provider button label is required');
    const index = offered.indexOf(label.slice(0, 120));
    if (index < 0) return refuse('approval_button_not_offered', 'The button is not one of this permission request\'s provider buttons');
    if (args?.buttonIndex !== undefined && (!Number.isInteger(args.buttonIndex) || offered[args.buttonIndex] !== label.slice(0, 120))) {
        return refuse('approval_button_mismatch', 'buttonIndex does not name the requested button');
    }
    if (isNegativeApprovalLabel(label) !== (args?.action === 'reject')) {
        return refuse('approval_button_action_mismatch', 'The button does not match the requested approve/reject action');
    }
    return { ok: true, button: label };
}

export async function handleResolveAction(h: CommandHelpers, args: any): Promise<CommandResult> {
    const provider = h.getProvider(args?.agentType);
    const transport = getTargetTransport(h, provider);
    if (transport !== 'pty' && (args?.expectedModalIdentity !== undefined || args?.assistantExecutionGuard !== undefined)) {
        return { success: false, code: 'assistant_action_transport_unsupported' };
    }
    if (args?.data && (args?.expectedModalIdentity !== undefined || args?.assistantExecutionGuard !== undefined)) return { success: false, code: 'assistant_action_payload_unsupported' };
    const action = args?.action || 'approve';
    if (args?.approvalTarget && transport !== 'pty') return { success: false, error: 'Exact provider permission target requires its live CLI session' };
    const button = args?.button || args?.buttonText
        || (action === 'approve' ? 'Accept' : action === 'reject' ? 'Reject' : 'Accept');

    LOG.info('Command', `[resolveAction] action=${action} button="${button}" provider=${provider?.type}`);

    // 0. PTY transport: navigate approval dialog via PTY arrow keys + Enter
    if (transport === 'pty') {
        const adapter = getTargetedCliAdapter(h, args, provider?.type);
        if (!adapter) return { success: false, error: 'CLI adapter not running' };

        // Exact provider button for an exact target (owner one-tap). Accepted only
        // when the button is literally one of the target episode's offered
        // buttons; every identity check below still runs before the key write.
        let exactTargetButton: string | null = null;
        if (args?.approvalTarget) {
            const approval = projectProviderApproval(adapter.getStatus()?.providerApproval, args.targetSessionId || h.currentSession?.sessionId || '', provider?.type || '');
            if (!matchesProviderApprovalTarget(approval, args.approvalTarget)) return { success: false, stalePrompt: true, error: 'Approval target is no longer live or does not match the current modal/attempt' };
            if (args.data || !['approve', 'reject'].includes(action)) return { success: false, error: 'Inbox permission actions require ordinary approve/reject' };
            const exact = readExactTargetButton(args, approval!.buttons);
            if (!exact.ok) return { success: false, code: exact.code, error: exact.error };
            exactTargetButton = exact.button;
        }

        // Handle data-driven resolve actions (like from the dashboard 'Fix' button)
        if (args?.data && typeof adapter.resolveAction === 'function') {
            try {
                await adapter.resolveAction(args.data);
                LOG.info('Command', `[resolveAction] CLI PTY → resolveAction triggered with data payload`);
                return { success: true, method: 'cli-resolve-action' };
            } catch (e: any) {
                return { success: false, error: `CLI resolveAction failed: ${e.message}` };
            }
        }

        const status = adapter.getStatus();
        const targetInstance = getTargetInstance(h, args);
        const targetState = targetInstance?.getState?.() as { activeChat?: { status?: string; activeModal?: { message?: string; buttons?: string[] } | null; activeInteractivePrompt?: { promptId?: string } | null } } | undefined;
        // ASKUSERQUESTION-NOT-APPROVAL (rc.19 live defect): a session parked on an
        // AskUserQuestion picker holds an activeInteractivePrompt (waiting_choice). That
        // is a multi-choice QUESTION, not a yes/no consent — answering it via
        // resolve_action clicks an arbitrary picker row ("approve" → the first
        // affirmative-looking label, e.g. Continue), which is semantically wrong. Refuse
        // and point the caller at the question path, which drives the answer through
        // setInteractivePromptResponse against the authoritative held prompt.
        const heldPrompt = (status as { activeInteractivePrompt?: { promptId?: unknown } | null } | null)?.activeInteractivePrompt
            ?? targetState?.activeChat?.activeInteractivePrompt
            ?? null;
        if (heldPrompt && typeof heldPrompt.promptId === 'string' && heldPrompt.promptId) {
            LOG.info('Command', `[resolveAction] refused — session holds interactive prompt ${heldPrompt.promptId} (waiting_choice, not an approval)`);
            return {
                success: false,
                error: `Session is awaiting a multi-choice answer (waiting_choice), not an approval. Use mesh_answer_question with promptId "${heldPrompt.promptId}" instead of mesh_approve.`,
                waitingChoice: true,
                promptId: heldPrompt.promptId,
            };
        }
        // The three modal sources the gate consults, derived together so the whole
        // read can be REPEATED after a live re-parse (APPROVE-LATCH-STALE below).
        // `st`/`ts` are passed in rather than closed over precisely so the second
        // pass reads fresh values instead of the pre-refresh snapshot.
        const readModals = (
            st: typeof status,
            ts: typeof targetState,
        ) => {
            const surfacedModal = ts?.activeChat?.activeModal && Array.isArray(ts.activeChat.activeModal.buttons)
                && ts.activeChat.activeModal.buttons.some((candidate) => typeof candidate === 'string' && candidate.trim())
                ? ts.activeChat.activeModal
                : null;
            const statusModal = st?.activeModal && Array.isArray(st.activeModal.buttons)
                && st.activeModal.buttons.some((candidate) => typeof candidate === 'string' && candidate.trim())
                ? st.activeModal
                : null;
            const parsedStatus = !statusModal && !surfacedModal && typeof adapter.getScriptParsedStatus === 'function'
                ? (() => {
                    try {
                        return parseMaybeJson(adapter.getScriptParsedStatus());
                    } catch {
                        return null;
                    }
                })()
                : null;
            const parsedModal = parsedStatus?.status === 'waiting_approval'
                && parsedStatus?.activeModal
                && Array.isArray(parsedStatus.activeModal.buttons)
                && parsedStatus.activeModal.buttons.some((candidate: unknown) => typeof candidate === 'string' && candidate.trim())
                ? parsedStatus.activeModal
                : null;
            const effectiveStatus = st?.status === 'waiting_approval' || ts?.activeChat?.status === 'waiting_approval' || parsedStatus?.status === 'waiting_approval'
                ? 'waiting_approval'
                : st?.status;
            return {
                surfacedModal,
                statusModal,
                parsedModal,
                effectiveModal: statusModal || surfacedModal || parsedModal,
                effectiveStatus,
            };
        };
        const logGate = (pass: string, m: ReturnType<typeof readModals>) => {
            LOG.info('Command', `[resolveAction] CLI PTY gate${pass} target=${String(args?.targetSessionId || '')} rawStatus=${String(status?.status || '')} effectiveStatus=${String(m.effectiveStatus || '')} statusModal=${m.statusModal ? 'yes' : 'no'} surfacedModal=${m.surfacedModal ? 'yes' : 'no'} parsedModal=${m.parsedModal ? 'yes' : 'no'} instance=${targetInstance ? 'yes' : 'no'}`);
        };

        let modals = readModals(status, targetState);
        logGate('', modals);

        // APPROVE-LATCH-STALE (live defect, 2026-09-23, win32 + antigravity 3/3):
        // status says waiting_approval but NO source has a modal. That combination
        // is not a contradiction — it is a STALE LATCH. The adapter's modal is
        // refreshed only when the FSM driver emits, the driver emits only on a PTY
        // frame or an armed wake timer, and an approval state whose exits are pure
        // content guards arms no timer (scheduleWakeForState: nothing finite to
        // wake for; the stall watchdog is `generating`-only). A focus-event TUI
        // (antigravity's `agy`) then draws the modal once and goes silent, so the
        // latch freezes at whatever the ENTRY frame parsed — and a priority-90
        // `busy→approval-timeout` / `signing_in→approval-timeout` entry has no
        // modal anchor at all, so that frame legitimately latches null.
        //
        // Ask the adapter to re-parse the CURRENT screen once, then re-read. This
        // re-reads the MODAL only; status stays FSM-derived, so the
        // adapter-status-projection.ts:81-84 rule ("never infer status from
        // whether a modal parsed") is untouched. Cost is bounded: only a frame
        // that was about to hard-fail pays for the extra parse.
        // A modal-less FSM `approval` frame projects status `generating` (never infer
        // status from a failed modal parse), so the status string alone would hide
        // exactly this stale latch behind "Not in approval state": also treat a live
        // FSM approval state as the failing shape.
        const fsmProbe = (adapter as unknown as { isFsmApprovalState?: () => boolean }).isFsmApprovalState;
        const fsmInApproval = typeof fsmProbe === 'function' && fsmProbe.call(adapter);
        let refreshAttempted = false;
        if (!modals.effectiveModal
            && (modals.effectiveStatus === 'waiting_approval' || fsmInApproval)
            && typeof adapter.refreshModalNow === 'function') {
            refreshAttempted = true;
            const refreshed = adapter.refreshModalNow();
            LOG.info('Command', `[resolveAction] CLI PTY → modal latch was empty at waiting_approval; forced live re-parse (modalNowLatched=${refreshed ? 'yes' : 'no'})`);
            modals = readModals(adapter.getStatus(), targetInstance?.getState?.() as typeof targetState);
            logGate(' (post-refresh)', modals);
        }

        const { effectiveModal, effectiveStatus } = modals;
        if (!effectiveModal) {
            // APPROVAL Defect-B (live re-probe race): the modal is gone because the worker
            // already resolved this very approval moments ago (delegated auto-approve fired,
            // or a prior resolveAction landed) and the coordinator's approve raced in just
            // after. That is NOT a caller error — return a SOFT already_resolved result so the
            // coordinator does not hard-fail the task on a benign race. Mirrors the in-modal
            // idempotency guard below (isApprovalRecentlyResolved → stalePrompt). Only a session
            // that never had a recently-resolved approval reports the hard 'Not in approval state'.
            if (typeof adapter.isApprovalRecentlyResolved === 'function' && adapter.isApprovalRecentlyResolved()) {
                LOG.info('Command', `[resolveAction] CLI PTY → already_resolved (modal gone, resolved within cooldown)`);
                return { success: true, alreadyResolved: true, status: 'already_resolved' };
            }
            // APPROVE-LATCH-STALE fix ③ — two very different failures used to share
            // one message. 'Not in approval state' read as a flat contradiction of the
            // waiting_approval that mesh_status/notifications report (they key off the
            // status string alone), which sent a coordinator hunting for a nonexistent
            // status bug. Say which one actually happened.
            if (effectiveStatus === 'waiting_approval' || fsmInApproval) {
                return {
                    success: false,
                    approvalModalUnavailable: true,
                    refreshAttempted,
                    error: (effectiveStatus === 'waiting_approval'
                        ? 'Session status IS waiting_approval, but no approval modal could be read'
                        : 'An approval prompt is pending (the FSM is in its approval state; the status reads generating only because no modal parsed), but no approval modal could be read')
                        + (refreshAttempted ? ' even after forcing a live re-parse of the screen' : '')
                        + '. The status is not wrong — there are simply no buttons to press from here. '
                        + 'This happens when the state was entered by a timeout rather than by a modal '
                        + 'appearing, or when the screen has since moved on. Read the terminal to see what '
                        + 'is actually on it; if a prompt is visible, drive it with send_keys rather than retrying approve.',
                };
            }
            return { success: false, error: 'Not in approval state' };
        }
        if (args?.expectedModalIdentity && modalIdentity(effectiveModal) !== args.expectedModalIdentity) return { success: false, code: 'consent_modal_changed', error: 'Authorized approval modal changed' };
        const buttons: string[] = Array.isArray(effectiveModal.buttons) ? effectiveModal.buttons : [];
        // Resolve button index: explicit buttonIndex arg → exact text match → explicit action mapping
        let buttonIndex = typeof args?.buttonIndex === 'number' ? args.buttonIndex : -1;
        if (exactTargetButton !== null) {
            // Exact-target button: literal equality against the LIVE modal, never a
            // substring or action heuristic. A caller index must name that same button.
            const liveIndex = buttons.findIndex((candidate) => candidate === exactTargetButton);
            if (liveIndex < 0 || (args?.buttonIndex !== undefined && args.buttonIndex !== liveIndex)) {
                return { success: false, stalePrompt: true, code: 'approval_button_changed', error: 'The requested provider button is not on the live approval modal' };
            }
            buttonIndex = liveIndex;
        }
        if (buttonIndex < 0 && button) {
            const btnLower = button.toLowerCase();
            buttonIndex = buttons.findIndex(b => b.toLowerCase().includes(btnLower));
        }
        if (buttonIndex < 0 && (action === 'reject' || action === 'deny')) {
            // Use the canonical negative detector (no|deny|reject|cancel|skip|exit|stop)
            // rather than a narrow /deny|reject|no/ — cursor's decline button is
            // "Skip", which the old regex missed, so reject reported "did not match
            // any visible button" and left the modal wedged. This mirrors the
            // negative guard pickApprovalButton already applies on the approve side.
            buttonIndex = buttons.findIndex(b => isNegativeApprovalLabel(b));
        }
        if (buttonIndex < 0 && (action === 'always' || /always/i.test(button))) {
            buttonIndex = buttons.findIndex(b => /always/i.test(b));
        }
        if (buttonIndex < 0 && (action === 'approve' || action === 'accept')) {
            // A plain "approve" on an exact Inbox target means THIS request only:
            // the least-privilege one-time option, never a persistent grant. A
            // standing grant needs the exact provider button.
            if (args?.approvalTarget) {
                buttonIndex = pickLeastPrivilegeApprovalButton(buttons, provider).index;
                if (buttonIndex < 0) return { success: false, code: 'approval_one_time_unavailable', error: 'No one-time approve option; choose the exact provider button' };
            } else {
                buttonIndex = pickApprovalButton(buttons, provider).index;
            }
        }
        if (buttonIndex < 0) {
            return { success: false, error: 'Approval action did not match any visible button' };
        }
        // Idempotency: if the adapter already resolved this approval within cooldown, report
        // stale_prompt rather than writing a second key to the PTY.
        if (typeof adapter.isApprovalRecentlyResolved === 'function' && adapter.isApprovalRecentlyResolved()) {
            LOG.info('Command', `[resolveAction] CLI PTY → stale_prompt (already resolved within cooldown)`);
            return { success: true, stalePrompt: true, buttonIndex, button: buttons[buttonIndex] ?? button };
        }
        // BUTTON-INDEX-MISMAP (Fix C.3): prefer resolveModalMatched — it maps the array
        // position to the real FSM display index AND reports whether a button was actually
        // matched. The old path called the void resolveModal and unconditionally returned
        // success:true, so a mis-mapped index (partial/non-contiguous modal) that pressed
        // NOTHING still reported success and left the worker wedged at the modal. When the
        // adapter tells us no button matched, report failure so mesh_approve / the coordinator
        // sees the miss instead of a false success. Legacy adapters without resolveModalMatched
        // keep the prior void-resolveModal behaviour.
        if (args?.assistantExecutionGuard !== undefined && !checkAssistantExecutionGuard(args.assistantExecutionGuard)) return { success: false, code: 'assistant_execution_revoked', error: 'Assistant execution authority expired or changed' };
        if (args?.assistantExecutionGuard !== undefined && typeof adapter.resolveModalMatched !== 'function') return { success: false, code: 'assistant_action_transport_unsupported' };
        // Revalidate the approval episode after live modal refresh and execution checks.
        if (args?.approvalTarget) {
            const approval = projectProviderApproval(adapter.getStatus()?.providerApproval, args.targetSessionId || h.currentSession?.sessionId || '', provider?.type || '');
            if (!matchesProviderApprovalTarget(approval, args.approvalTarget)) return { success: false, stalePrompt: true, error: 'Approval target changed before dispatch' };
        }
        if (typeof adapter.resolveModalMatched === 'function') {
            const matched = adapter.resolveModalMatched(buttonIndex);
            if (!matched) {
                // MESHAPPROVE-STALE-MODAL: a miss here now has two distinct causes and the
                // coordinator needs to tell them apart. Either the index did not map to a
                // visible button (the original Fix C.3 case), or the driver refused because
                // the button list it parsed is dead SCROLLBACK from an approval that was
                // already answered — the modal box is still on screen, but the live picker
                // is gone, so there is nothing left to press. Retrying is futile in the
                // second case: the session is not actually waiting on us, and every earlier
                // "success" was a bare CR submitting an empty message into the composer.
                LOG.warn('Command', `[resolveAction] CLI PTY → no button matched for buttonIndex=${buttonIndex} "${buttons[buttonIndex] ?? '?'}" (modal not resolved — either a mis-mapped index or a stale scrollback modal whose picker is already gone)`);
                return {
                    success: false,
                    error: 'Approval was not pressed: the modal on screen could not be actioned. '
                        + 'Either the button index did not map to a visible button, or the parsed '
                        + 'choice list is stale scrollback from an already-answered approval (the '
                        + 'live picker is gone). Do NOT retry blindly — re-read the session to '
                        + 'check whether it is actually still waiting.',
                    buttonIndex,
                    button: buttons[buttonIndex] ?? button,
                };
            }
        } else if (typeof adapter.resolveModal === 'function') {
            adapter.resolveModal(buttonIndex);
        } else {
            const keys = '\x1B[B'.repeat(Math.max(0, buttonIndex)) + '\r';
            adapter.writeRaw?.(keys);
        }
        LOG.info('Command', `[resolveAction] CLI PTY → buttonIndex=${buttonIndex} "${buttons[buttonIndex] ?? '?'}"`);
        getTargetInstance(h, args)?.recordApprovalSelection?.(buttons[buttonIndex] ?? button);
        return { success: true, buttonIndex, button: buttons[buttonIndex] ?? button };
    }

    // 1. Extension transport: via AgentStreamManager
    if (isExtensionTransport(transport) && h.agentStream && h.getCdp() && h.currentSession?.sessionId) {
        const ok = await h.agentStream.resolveSessionAction(h.getCdp()!, h.currentSession.sessionId, action, button);
        return { success: ok };
    }

    // 2. Webview Provider script
    if (provider?.scripts?.webviewResolveAction || provider?.scripts?.webview_resolve_action) {
        const script = h.getProviderScript('webviewResolveAction', { action, button, buttonText: button })
            || h.getProviderScript('webview_resolve_action', { action, button, buttonText: button });
        if (script) {
            const cdp = h.getCdp();
            if (cdp?.isConnected) {
                try {
                    const matchText = provider?.webviewMatchText;
                    const matchFn = matchText ? (body: string) => body.includes(matchText) : undefined;
                    const raw = await cdp.evaluateInWebviewFrame?.(script, matchFn);
                    let result: any = raw;
                    if (typeof raw === 'string') { try { result = JSON.parse(raw); } catch { } }
                    LOG.info('Command', `[resolveAction] webview script result: ${JSON.stringify(result)}`);

                    if (result?.resolved) return { success: true, clicked: result.clicked };
                    if (result?.found && result.x != null && result.y != null) {
                        LOG.info('Command', `[resolveAction] Webview coordinate click not fully supported via CDP. Click directly in script.`);
                    }
                    if (result?.found || result?.resolved) return { success: true };
                } catch (e: any) {
                    return { success: false, error: `webviewResolveAction failed: ${e.message}` };
                }
            }
        }
    }

    // 3. Provider script (Main DOM) → returns coords → CDP mouse click
    if (provider?.scripts?.resolveAction) {
        const script = provider.scripts.resolveAction({ action, button, buttonText: button });
        if (script) {
            const cdp = h.getCdp();
            if (!cdp?.isConnected) return { success: false, error: 'CDP not connected' };
            try {
                const raw = await cdp.evaluate(script, 30000);
                let result: any = raw;
                if (typeof raw === 'string') { try { result = JSON.parse(raw); } catch {} }
                LOG.info('Command', `[resolveAction] script result: ${JSON.stringify(result)}`);

                if (result?.resolved) {
                    LOG.info('Command', `[resolveAction] script-click resolved — "${result.clicked}"`);
                    return { success: true, clicked: result.clicked };
                }
                if (result?.found && result.x != null && result.y != null) {
                    const x = result.x;
                    const y = result.y;
                    await cdp.send('Input.dispatchMouseEvent', {
                        type: 'mousePressed', x, y, button: 'left', clickCount: 1
                    });
                    await cdp.send('Input.dispatchMouseEvent', {
                        type: 'mouseReleased', x, y, button: 'left', clickCount: 1
                    });
                    LOG.info('Command', `[resolveAction] CDP click at (${x}, ${y}) — "${result.text}"`);
                    return { success: true, clicked: result.text };
                }
                return { success: false, error: result?.found === false ? `Button not found: ${button}` : 'No coordinates' };
            } catch (e: any) {
                return { success: false, error: `resolveAction failed: ${e.message}` };
            }
        }
    }

    return { success: false, error: 'resolveAction script not available for this provider' };
}

/** Read-only replay of content-free send evidence, under the same owner/session routing as send_chat. */
export async function handleOutgoingReceipts(h: CommandHelpers, args: any): Promise<CommandResult> {
    const sessionKey = resolveInputSessionKey(h, args, h.getProvider(args?.agentType)?.type);
    if (!sessionKey) return { success: false, error: 'Session not found' };
    const ids = Array.isArray(args?.messageIds) ? args.messageIds.filter((id: unknown) => typeof id === 'string' && id.length <= MAX_OUTGOING_MESSAGE_ID_LENGTH).slice(0, 32) : [];
    return { success: true, receipts: sessionInputFor(h).getReceipts(sessionKey, ids) };
}

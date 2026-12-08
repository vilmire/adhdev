/**
 * Shared credential and bearer-token redactor used across:
 *   - command history logging (`command-log.ts`),
 *   - runtime debug trace (`debug-trace.ts`, including `traceContent=true`),
 *   - chat debug bundle sanitizer (`chat-commands-debug-bundle.ts`, inline & `daemon_file`),
 *   - artifact secret content scanner (`artifact-path-guard.ts`).
 */

import { createHash } from 'crypto';

const CREDENTIAL_KEY_SET = new Set([
    'token',
    'bind',
    'password',
    'passwd',
    'secret',
    'apiKey',
    'api_key',
    'accessKey',
    'access_key',
    'connectionToken',
    'mcpSessionCredential',
    'sessionCredential',
    'credential',
    'authorization',
    'authToken',
    'accessToken',
    'refreshToken',
    'refresh_token',
    'clientSecret',
    'client_secret',
    'privateKey',
    'private_key',
    'originFetchGrant',
    'cookie',
    'peerSecret',
]);

export const CREDENTIAL_KEY_PATTERN =
    /(?:credential|token|secret|password|passwd|api[_-]?key|access[_-]?key|refresh[_-]?token|client[_-]?secret|authorization|cookie|bearer|private[_-]?key|session[_-]?bind|fetch[_-]?grant)/i;

const KEY_VALUE_CREDENTIAL_RE =
    /(?<!\?\s*)(?:api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?credential|mcpSessionCredential|connectionToken|originFetchGrant|peerSecret|credential|token|secret|password|passwd)(?:\s*(?<![=!<>])[:=](?![=>])|["']\s*:(?![=>]))\s*(?:(["'])(?!\[REDACTED|\$\{)(?![a-z][A-Za-z]*\1\s*(?:\||,\s*description\s*:))(?:[^\s"'`\\]{6,}|[^\s"'`\\]*\u2026[^\s"'`\\]*)\1|(?![\"'])(?!\[REDACTED)(?:mcp_sess_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|eyJ|(?:adk|adm|adp|shr|wtk|wtt|wsb)_|[A-Za-z0-9_~+/-]*[0-9][A-Za-z0-9_~+/-]*)[A-Za-z0-9_~+/-]{5,}={0,2}(?=$|[\s,;}\]&'"]))/i;

const KEY_VALUE_CREDENTIAL_REDACT_RE =
    /((?<!\?\s*)(?:api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?credential|mcpSessionCredential|connectionToken|originFetchGrant|peerSecret|credential|token|secret|password|passwd|ADHDEV_MCP_SESSION_CREDENTIAL)(?:\s*(?<![=!<>])[:=](?![=>])|["']\s*:(?![=>]))\s*)(?:(["'])(?!\[REDACTED|\$\{)(?![a-z][A-Za-z]*\2\s*(?:\||,\s*description\s*:))(?:[^\s"'`\\]{6,}|[^\s"'`\\]*\u2026[^\s"'`\\]*)\2|(?![\"'])(?!\[REDACTED)(?:mcp_sess_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|eyJ|(?:adk|adm|adp|shr|wtk|wtt|wsb)_|[A-Za-z0-9_~+/-]*[0-9][A-Za-z0-9_~+/-]*)[A-Za-z0-9_~+/-]{5,}={0,2}(?=$|[\s,;}\]&'"]))/gi;

const RAW_CREDENTIAL_PATTERNS: readonly RegExp[] = [
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
    /\bmcp_sess_[A-Za-z0-9._~+/-]{8,}/,
    /\bmcp(?:\\?[\s"'`+]){0,12}_(?:\\?[\s"'`+]){0,12}sess(?:\\?[\s"'`+]){0,12}_(?:\\?[\s"'`+]){0,12}[A-Za-z0-9._~+/-]{8,}/i,
    /\b(?:adk|adm|adp|shr|wtk|wtt|wsb)_[A-Za-z0-9_-]{8,}\b/,
    /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/,
    /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    /\bAIza[0-9A-Za-z_-]{35}\b/,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    /\bADHDEV_MCP_SESSION_CREDENTIAL\b/,
    /Authorization\s*:\s*Bearer\s+(?!\[REDACTED)[^\s'"`,;]+/i,
    // Bare `Bearer <token>` (without `Authorization:`): require token-like character evidence
    // (digit, mixed case, or base64/prefix punctuation `_`/`+`/`/`/`=`) so plain lowercase English
    // prose like "bearer authorization" or diff-collapsed "bearer tokens.\n-final" does not false-positive.
    /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+(?!\[REDACTED)(?=[A-Za-z0-9._~+/-]*(?:[0-9_+=/]|[A-Z][A-Za-z0-9._~+/-]*[a-z]|[a-z][A-Za-z0-9._~+/-]*[A-Z]))[A-Za-z0-9._~+/-]{12,}=*/,
    KEY_VALUE_CREDENTIAL_RE,
    /[?&](?:api[_-]?key|access[_-]?key|token|secret|password|client_secret|credential|mcpSessionCredential)=(?!\[REDACTED|\$\{)[A-Za-z0-9._~+%/-]{4,}(?=$|[&#\s'")\]};,])/i,
];

const PERCENT_ENCODED_RUN_RE = /(?<![A-Za-z0-9+/_~=%-])(?:[A-Za-z0-9+/_~=-]|%[0-9A-Fa-f]{2}){10,}/g;
const BASE64_RUN_RE = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{12,}={0,2}/g;
const SPLIT_BASE64_RUN_RE =
    /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{4,}(?![A-Za-z0-9+/_-])(?:(?:\\[rnt]|[\r\n\t]+|(?:\\?["'`])\s*(?:\+\s*)?(?:\\?["'`])|\\(?:\r?\n))[A-Za-z0-9+/_-]{4,}(?![A-Za-z0-9+/_-]))+={0,2}/g;
const INTRA_TOKEN_SPLIT_RE =
    /(?:\\[rnt]|[\r\n\t])+|(?:\\?["'`])\s*(?:\+\s*)?(?:\\?["'`])|\\(?:\r?\n)/g;

export const MAX_CREDENTIAL_DECODE_DEPTH = 4;
const SCAN_WINDOW_CHARS = 65_536;
const SCAN_WINDOW_OVERLAP_CHARS = 4_096;
const SCAN_WINDOW_STEP_CHARS = SCAN_WINDOW_CHARS - SCAN_WINDOW_OVERLAP_CHARS;
const MAX_BASE64_SLICE_CHARS = 65_536;
const BASE64_SLICE_OVERLAP_CHARS = 4_096;
const BASE64_SLICE_STEP_CHARS = MAX_BASE64_SLICE_CHARS - BASE64_SLICE_OVERLAP_CHARS;
const MAX_DECODABLE_CANDIDATES_PER_WINDOW = 1_024;
const MAX_DECODE_OPS_PER_WINDOW = 2_048;
const MAX_CANDIDATE_RUNS_PER_SUBLAYER = 128;
const MAX_NON_DECODABLE_CACHE_ENTRIES = 4_096;

interface DecodeBudget {
    /** Complete bounded stage scan: no window/slice truncation. Legacy callers unchanged. */
    complete?: boolean;
    remainingDecodeChars?: number;
    operations: number;
    maxOperations: number;
    visited: Set<string>;
    nonDecodableCache: Set<string>;
    exhausted: boolean;
}

export function isCredentialKey(key: string): boolean {
    if (!key) return false;
    return CREDENTIAL_KEY_SET.has(key) || CREDENTIAL_KEY_PATTERN.test(key);
}

function getLiveSessionCredential(): string {
    const raw =
        typeof process.env.ADHDEV_MCP_SESSION_CREDENTIAL === 'string'
            ? process.env.ADHDEV_MCP_SESSION_CREDENTIAL.trim()
            : '';
    return raw.length >= 8 ? raw : '';
}

/** Generated-token prefixes: their bodies are random, so low variety / ascending runs prove a fixture. */
const GENERATED_TOKEN_PREFIX_RE = /^(?:sk-(?:ant-|proj-|live-|test-)?|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|(?:adk|adm|adp|shr|wtk|wtt|wsb)_|eyJ)/;
const PLACEHOLDER_MARKER_RE = /([Ee][Xx][Aa][Mm][Pp][Ll][Ee]|[Pp]laceholder|PLACEHOLDER|[Dd]ummy|DUMMY|[Ff]ake|FAKE|[Rr]edacted|REDACTED|[Cc]hangeme|CHANGEME|[Nn]ot[_-]?[Aa]?[_-]?[Rr]eal|NOT[_-]?A?[_-]?REAL|[Yy]our[_-]?(?:[Aa]pi[_-]?)?(?:[Kk]ey|[Tt]oken|[Ss]ecret|[Pp]assword)|YOUR[_-]?(?:API[_-]?)?(?:KEY|TOKEN|SECRET|PASSWORD)|[xX]{6,}|\*{6,}|<(?:[A-Z][A-Z0-9_]{0,39}|[a-z][a-z0-9_. -]{0,39})>|\$\{(?:[A-Z][A-Z0-9_]{0,39}|[a-z][a-z0-9_.]{0,39})\}|\{\{\s*(?:[A-Z][A-Z0-9_]{0,39}|[a-z][a-z0-9_.]{0,39})\s*\}\})/g;
/** The live ADHDev session credential family is never exempt — even "mcp_sess_…" is a leak signal. */
const NEVER_PLACEHOLDER_RE = /mcp_?sess|ADHDEV_MCP_SESSION_CREDENTIAL|mcpSessionCredential|PRIVATE KEY/i;
const ASCENDING = '0123456789abcdefghijklmnopqrstuvwxyz';
/** Vendor-documented example credentials, exempt by exact value only. */
// Assembled at runtime so the published bundle never carries a token-shaped literal (release prescan).
const DOCUMENTED_EXAMPLES = new Set([['AK', 'IAIOSFODNN7', 'EXAMPLE'], ['wJalrXUtnFEMI/K7MDENG/', 'bPxRfiCY', 'EXAMPLEKEY']].map((p) => p.join('')));
/** What is left after the placeholder parts are removed must be shorter than any real credential body. */
const MIN_CREDENTIAL_REMAINDER = 8;

function stripAscendingRuns(lower: string): string {
    let out = '';
    let i = 0;
    while (i < lower.length) {
        let j = i;
        while (j + 1 < lower.length && ASCENDING.indexOf(lower[j + 1]!) === ASCENDING.indexOf(lower[j]!) + 1 && ASCENDING.includes(lower[j]!)) j++;
        if (j - i + 1 < 6) out += lower.slice(i, j + 1);
        i = j + 1;
    }
    return out;
}

/**
 * A token-shaped match that is obviously not a real credential. The WHOLE value must be placeholder:
 * placeholder parts (markers such as `your_api_key`, `<token>`, `${…}`, `xxxx`, `example`; for generated
 * tokens also ascending runs like `123456`/`abcdef`) are removed first, and the match is exempt only when
 * what remains is shorter than any real credential — so `ghp_<real body>example` or `<real>123456` still block.
 * A generated token (ghp_/sk-/adk_/AKIA/eyJ…) whose entire body has almost no variety (`ghp_aaaa…`) is also
 * exempt. Human-chosen values (`password=…`, `Bearer …`) are exempt only through markers. The ADHDev
 * session credential family and private keys are never exempt.
 */
export function isPlaceholderCredential(match: string): boolean {
    if (NEVER_PLACEHOLDER_RE.test(match)) return false;
    let v = match;
    const kv = /[:=]/.exec(v);
    if (kv && !/^Authorization/i.test(v)) v = v.slice(kv.index + 1);
    v = v.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^(?:Authorization\s*:\s*)?Bearer\s+/i, '');
    if (DOCUMENTED_EXAMPLES.has(v)) return true;
    const prefix = GENERATED_TOKEN_PREFIX_RE.exec(v);
    const body = prefix ? v.slice(prefix[0].length) : v;
    const alnum = (x: string) => x.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
    const full = alnum(body);
    if (prefix && full.length > 0 && new Set(full).size <= 4) return true;
    const unmarked = body.replace(PLACEHOLDER_MARKER_RE, '');
    const markerStripped = unmarked !== body;
    // Remainder counts every character except plain separators — symbols are credential material too.
    let rest = unmarked.replace(/[\s_.-]/g, '');
    let runsStripped = false;
    if (prefix) {
        const lowered = rest.toLowerCase();
        const noRuns = stripAscendingRuns(lowered);
        runsStripped = noRuns.length < lowered.length;
        rest = noRuns;
    }
    if (prefix && full.length === 0) return true;
    return (markerStripped || runsStripped) && rest.length < MIN_CREDENTIAL_REMAINDER;
}

const globalCopies = new WeakMap<RegExp, RegExp>();
function globalCopy(re: RegExp): RegExp {
    let g = globalCopies.get(re);
    if (!g) { g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`); globalCopies.set(re, g); }
    return g;
}

function matchesAnyPattern(text: string, patterns: readonly RegExp[], liveCred: string): boolean {
    if (liveCred && text.includes(liveCred)) return true;
    for (const pattern of patterns) {
        if (!pattern.test(text)) continue;
        // Every match a placeholder → not a credential. One real-looking match is enough to block.
        const g = globalCopy(pattern);
        g.lastIndex = 0;
        let m: RegExpExecArray | null;
        let any = false;
        while ((m = g.exec(text)) !== null) {
            any = true;
            if (!isPlaceholderCredential(m[0])) return true;
            if (m[0].length === 0) g.lastIndex++;
        }
        if (!any) return true;
    }
    return false;
}

function chargeDecode(budget: DecodeBudget | undefined, chars: number): boolean {
    if (!budget?.complete) return true;
    if (chars > (budget.remainingDecodeChars ?? 0)) { budget.exhausted = true; return false; }
    budget.remainingDecodeChars! -= chars;
    return true;
}

function decodeOnePercentLayer(input: string, budget?: DecodeBudget): string {
    if (!input.includes('%') || !/%[0-9A-Fa-f]{2}/.test(input)) return input;
    if (!chargeDecode(budget, input.length * 2)) return input;
    try {
        return decodeURIComponent(input);
    } catch {
        return input.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) =>
            String.fromCharCode(Number.parseInt(hex, 16)),
        );
    }
}

function isPlausibleDecodedText(str: string): boolean {
    if (!str || str.length < 6) return false;
    const len = Math.min(str.length, 512);
    let asciiPrintable = 0;
    for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        if (code === 0xfffd) return false;
        if (
            (code >= 0x00 && code <= 0x08) ||
            code === 0x0b ||
            code === 0x0c ||
            (code >= 0x0e && code <= 0x1f) ||
            (code >= 0x7f && code <= 0x9f)
        ) {
            return false;
        }
        if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x7e)) {
            asciiPrintable++;
        }
    }
    const minRequiredAscii = Math.max(6, Math.ceil(len * 0.8));
    return asciiPrintable >= minRequiredAscii;
}

function isUniformRepeatedChar(s: string): boolean {
    if (s.length <= 1) return true;
    const first = s.charCodeAt(0);
    for (let i = 1; i < s.length; i++) {
        if (s.charCodeAt(i) !== first) return false;
    }
    return true;
}

type DecodedBase64Slice =
    | { kind: 'none' }
    | { kind: 'match' }
    | { kind: 'incomplete' }
    | { kind: 'text'; text: string };

function decodeBase64Slice(
    candidate: string,
    patterns: readonly RegExp[],
    liveCred: string,
    complete = false,
    budget?: DecodeBudget,
): DecodedBase64Slice {
    if (candidate.length < 12 || (!complete && candidate.length > MAX_BASE64_SLICE_CHARS)) return { kind: 'none' };
    if (!chargeDecode(budget, candidate.length * 2)) return { kind: 'incomplete' };
    const normalized = candidate.replace(/-/g, '+').replace(/_/g, '/');
    const padMod = normalized.length % 4;
    if (padMod === 1) return { kind: 'none' };
    const padded = padMod === 0 ? normalized : normalized + '='.repeat(4 - padMod);
    try {
        const buf = Buffer.from(padded, 'base64');
        if (buf.byteLength < 6) return { kind: 'none' };
        if (complete && ((buf[0] === 0x1f && buf[1] === 0x8b) || (buf[0] === 0x50 && buf[1] === 0x4b)
            || (buf[0] === 0x78 && ((buf[0] * 256 + buf[1]!) % 31 === 0)))) { return { kind: 'incomplete' }; }
        const decoded = buf.toString('utf8');
        if (complete && /\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/.test(decoded)) { return { kind: 'incomplete' }; }
        // Always scan the FULL decoded buffer for literal or live credentials regardless of
        // whether a binary prefix is present in the first 512 bytes.
        if (matchesAnyPattern(decoded, patterns, liveCred)) {
            return { kind: 'match' };
        }
        INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
        if (INTRA_TOKEN_SPLIT_RE.test(decoded)) {
            INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
            const collapsed = decoded.replace(INTRA_TOKEN_SPLIT_RE, '');
            if (collapsed && collapsed !== decoded && matchesAnyPattern(collapsed, patterns, liveCred)) {
                return { kind: 'match' };
            }
        }
        const sampleBytes = Math.min(buf.byteLength, 512);
        let controlInPrefix = false;
        for (let i = 0; i < sampleBytes; i++) {
            const b = buf[i]!;
            if (
                (b >= 0x00 && b <= 0x08) ||
                b === 0x0b ||
                b === 0x0c ||
                (b >= 0x0e && b <= 0x1f) ||
                b === 0x7f
            ) {
                controlInPrefix = true;
                break;
            }
        }
        if (!controlInPrefix && isPlausibleDecodedText(decoded)) {
            return { kind: 'text', text: decoded };
        }
        // If a binary prefix preceded an ASCII text block (e.g. binary prefix + nested encoded credential),
        // extract printable ASCII segments of >= 16 chars so deeper layers are still inspected.
        const asciiSegments = decoded.match(/[\x09\x0a\x0d\x20-\x7e]{16,}/g);
        if (asciiSegments && asciiSegments.length > 0) {
            return { kind: 'text', text: asciiSegments.join('\n') };
        }
        return { kind: 'none' };
    } catch {
        return { kind: 'none' };
    }
}

function tryDecodeBase64Slice(candidate: string): string | null {
    const res = decodeBase64Slice(candidate, RAW_CREDENTIAL_PATTERNS, getLiveSessionCredential());
    if (res.kind === 'match') return candidate;
    if (res.kind === 'text') return res.text;
    return null;
}

function rememberNonDecodable(budget: DecodeBudget, run: string): void {
    if (budget.nonDecodableCache.size < MAX_NON_DECODABLE_CACHE_ENTRIES) {
        budget.nonDecodableCache.add(run);
    }
}

function* iterateBase64Slices(run: string, complete = false): Generator<string> {
    if (complete) { yield run; return; }
    if (run.length <= MAX_BASE64_SLICE_CHARS) {
        yield run;
        return;
    }
    for (let offset = 0; offset < run.length; offset += BASE64_SLICE_STEP_CHARS) {
        const alignedStart = offset - (offset % 4);
        const rawEnd = Math.min(run.length, alignedStart + MAX_BASE64_SLICE_CHARS);
        const alignedEnd = rawEnd < run.length ? rawEnd - (rawEnd % 4) : rawEnd;
        if (alignedEnd - alignedStart >= 12) {
            yield run.slice(alignedStart, alignedEnd);
        }
        if (rawEnd >= run.length) break;
    }
}

/**
 * Classifies decoded text from a percent or base64 layer:
 * - `'match'`: directly contains a literal/live credential (or split credential).
 * - `'plausible'`: contains a further decodable layer (percent-encoding or a decodable base64 sub-run).
 * - `'benign'`: cannot contain credential-shaped content at any deeper layer; must NOT count toward
 *   per-window candidate exhaustion.
 */
function classifyDecodedCandidate(
    decodedText: string,
    patterns: readonly RegExp[],
    liveCred: string,
    budget: DecodeBudget,
): 'match' | 'plausible' | 'benign' {
    if (!decodedText) return 'benign';
    if (budget.complete && /\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/.test(decodedText)) { budget.exhausted = true; return 'plausible'; }
    if (matchesAnyPattern(decodedText, patterns, liveCred)) return 'match';

    let collapsed = '';
    INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
    if (INTRA_TOKEN_SPLIT_RE.test(decodedText)) {
        INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
        collapsed = decodedText.replace(INTRA_TOKEN_SPLIT_RE, '');
        if (collapsed && collapsed !== decodedText && matchesAnyPattern(collapsed, patterns, liveCred)) {
            return 'match';
        }
    }

    if (decodedText.includes('%') && /%[0-9A-Fa-f]{2}/.test(decodedText)) {
        const nextPercent = decodeOnePercentLayer(decodedText, budget);
        if (nextPercent !== decodedText) {
            if (matchesAnyPattern(nextPercent, patterns, liveCred)) return 'match';
            return 'plausible';
        }
    }

    const targets = collapsed && collapsed !== decodedText ? [decodedText, collapsed] : [decodedText];
    for (const target of targets) {
        for (const match of target.matchAll(BASE64_RUN_RE)) {
            const subRun = match[0];
            if (isUniformRepeatedChar(subRun)) continue;
            if (subRun.length <= MAX_BASE64_SLICE_CHARS && budget.nonDecodableCache.has(subRun)) continue;
            for (const slice of iterateBase64Slices(subRun, budget.complete)) {
                if (budget.nonDecodableCache.has(slice)) continue;
                const subDecoded = decodeBase64Slice(slice, patterns, liveCred, budget.complete, budget);
                if (subDecoded.kind === 'incomplete') { budget.exhausted = true; return 'plausible'; }
                if (subDecoded.kind === 'match') return 'match';
                if (subDecoded.kind === 'text') return 'plausible';
                rememberNonDecodable(budget, slice);
            }
        }
    }

    return 'benign';
}

function examineBase64Run(
    run: string,
    patterns: readonly RegExp[],
    liveCred: string,
    depth: number,
    budget: DecodeBudget,
    onPlausibleCandidate: () => boolean,
): boolean {
    if (isUniformRepeatedChar(run)) return false;
    if (run.length <= MAX_BASE64_SLICE_CHARS && budget.nonDecodableCache.has(run)) {
        return false;
    }
    let anyDecoded = false;
    for (const slice of iterateBase64Slices(run, budget.complete)) {
        if (budget.nonDecodableCache.has(slice)) continue;
        const decodedRes = decodeBase64Slice(slice, patterns, liveCred, budget.complete, budget);
        if (decodedRes.kind === 'incomplete') { budget.exhausted = true; return true; }
        if (decodedRes.kind === 'none') {
            rememberNonDecodable(budget, slice);
            continue;
        }
        if (decodedRes.kind === 'match') {
            return true;
        }
        anyDecoded = true;
        const classification = classifyDecodedCandidate(decodedRes.text, patterns, liveCred, budget);
        if (classification === 'match') {
            return true;
        }
        if (classification === 'benign') {
            continue;
        }
        if (!onPlausibleCandidate()) {
            budget.exhausted = true;
            return true;
        }
        if (checkLayerRecursive(decodedRes.text, patterns, liveCred, depth + 1, budget)) {
            return true;
        }
    }
    if (!anyDecoded && run.length <= MAX_BASE64_SLICE_CHARS) {
        rememberNonDecodable(budget, run);
    }
    return budget.exhausted;
}

function examineWindowTransforms(
    windowText: string,
    patterns: readonly RegExp[],
    liveCred: string,
    depth: number,
    budget: DecodeBudget,
): boolean {
    if (windowText.includes('%') && /%[0-9A-Fa-f]{2}/.test(windowText)) {
        let cur = windowText;
        for (let d = depth; d < MAX_CREDENTIAL_DECODE_DEPTH; d++) {
            if (!cur.includes('%') || !/%[0-9A-Fa-f]{2}/.test(cur)) break;
            const next = decodeOnePercentLayer(cur, budget);
            if (next === cur) break;
            if (budget.complete && /\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/.test(next)) { budget.exhausted = true; return true; }
            if (matchesAnyPattern(next, patterns, liveCred)) {
                return true;
            }
            INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
            if (INTRA_TOKEN_SPLIT_RE.test(next)) {
                INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
                const nextCollapsed = next.replace(INTRA_TOKEN_SPLIT_RE, '');
                if (nextCollapsed && nextCollapsed !== next && matchesAnyPattern(nextCollapsed, patterns, liveCred)) {
                    return true;
                }
            }
            cur = next;
        }
    }

    return budget.exhausted;
}

function computeVisitKey(depth: number, rawText: string): string {
    if (rawText.length <= 256) {
        return `${depth}:raw:${rawText}`;
    }
    const digest = createHash('sha256').update(rawText).digest('base64url');
    return `${depth}:${rawText.length}:${digest}`;
}

function scanPercentRuns(
    text: string,
    patterns: readonly RegExp[],
    liveCred: string,
    depth: number,
    budget: DecodeBudget,
): boolean {
    if (!text.includes('%') || !/%[0-9A-Fa-f]{2}/.test(text)) return false;
    let pctCount = 0;
    let currentWindowIdx = 0;
    const maxPerScope =
        depth === 0 ? MAX_DECODABLE_CANDIDATES_PER_WINDOW : MAX_CANDIDATE_RUNS_PER_SUBLAYER;
    for (const match of text.matchAll(PERCENT_ENCODED_RUN_RE)) {
        const run = match[0];
        if (!run.includes('%') || !/%[0-9A-Fa-f]{2}/.test(run)) continue;
        if (depth === 0) {
            const winIdx = Math.floor((match.index ?? 0) / SCAN_WINDOW_STEP_CHARS);
            if (winIdx !== currentWindowIdx) {
                currentWindowIdx = winIdx;
                pctCount = 0;
            }
        }
        const decodedRun = decodeOnePercentLayer(run, budget);
        if (decodedRun === run) continue;
        const classification = classifyDecodedCandidate(decodedRun, patterns, liveCred, budget);
        if (classification === 'match') {
            return true;
        }
        if (classification === 'benign') {
            continue;
        }
        if (
            depth >= MAX_CREDENTIAL_DECODE_DEPTH ||
            ++pctCount > maxPerScope ||
            budget.operations >= budget.maxOperations
        ) {
            budget.exhausted = true;
            return true;
        }
        if (checkLayerRecursive(decodedRun, patterns, liveCred, depth + 1, budget)) {
            return true;
        }
    }
    return budget.exhausted;
}

function scanBase64Runs(
    text: string,
    patterns: readonly RegExp[],
    liveCred: string,
    depth: number,
    budget: DecodeBudget,
): boolean {
    let b64Count = 0;
    let currentWindowIdx = 0;
    const maxPerScope =
        depth === 0 ? MAX_DECODABLE_CANDIDATES_PER_WINDOW : MAX_CANDIDATE_RUNS_PER_SUBLAYER;
    for (const match of text.matchAll(BASE64_RUN_RE)) {
        const run = match[0];
        if (depth === 0) {
            const winIdx = Math.floor((match.index ?? 0) / SCAN_WINDOW_STEP_CHARS);
            if (winIdx !== currentWindowIdx) {
                currentWindowIdx = winIdx;
                b64Count = 0;
            }
        }
        if (
            examineBase64Run(run, patterns, liveCred, depth, budget, () => {
                if (
                    depth >= MAX_CREDENTIAL_DECODE_DEPTH ||
                    ++b64Count > maxPerScope ||
                    budget.operations >= budget.maxOperations
                ) {
                    return false;
                }
                return true;
            })
        ) {
            return true;
        }
    }
    return budget.exhausted;
}

function checkLayerRecursive(
    rawText: string,
    patterns: readonly RegExp[],
    liveCred: string,
    depth: number,
    budget: DecodeBudget,
): boolean {
    if (!rawText) return false;
    if (budget.complete && /\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/.test(rawText)) { budget.exhausted = true; return true; }
    // Full-input linear literal scan with no character cap.
    if (matchesAnyPattern(rawText, patterns, liveCred)) return true;

    if (budget.operations >= budget.maxOperations) {
        budget.exhausted = true;
        return true;
    }

    const visitKey = computeVisitKey(depth, rawText);
    if (budget.visited.has(visitKey)) return false;
    budget.visited.add(visitKey);
    budget.operations++;

    // 0. Window-independent streaming split-separator collapse across the full input.
    // Catches credentials (or encoded runs) split by arbitrary-length newline/escape/concat runs
    // even when the separator exceeds SCAN_WINDOW_OVERLAP_CHARS (4,096) across a window boundary.
    let fullCollapsed = '';
    INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
    if (INTRA_TOKEN_SPLIT_RE.test(rawText)) {
        INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
        if (!chargeDecode(budget, rawText.length)) return true;
        fullCollapsed = rawText.replace(INTRA_TOKEN_SPLIT_RE, '');
        if (fullCollapsed && fullCollapsed !== rawText && matchesAnyPattern(fullCollapsed, patterns, liveCred)) {
            return true;
        }
    }

    // 1. Windowed whole-window percent decoding
    if (budget.complete || rawText.length <= SCAN_WINDOW_CHARS) {
        if (examineWindowTransforms(rawText, patterns, liveCred, depth, budget)) {
            return true;
        }
    } else {
        for (let offset = 0; offset < rawText.length; offset += SCAN_WINDOW_STEP_CHARS) {
            const windowText = rawText.slice(offset, Math.min(rawText.length, offset + SCAN_WINDOW_CHARS));
            if (examineWindowTransforms(windowText, patterns, liveCred, depth, budget)) {
                return true;
            }
            if (offset + SCAN_WINDOW_CHARS >= rawText.length) break;
        }
    }

    // 2. Percent-encoded candidate runs across the full input
    if (scanPercentRuns(rawText, patterns, liveCred, depth, budget)) {
        return true;
    }

    // 3. Base64 / Base64url candidate runs across the full input
    if (scanBase64Runs(rawText, patterns, liveCred, depth, budget)) {
        return true;
    }

    // 4. Split-collapsed percent and base64 runs across the full input (window-independent)
    if (fullCollapsed && fullCollapsed !== rawText) {
        for (const match of rawText.matchAll(SPLIT_BASE64_RUN_RE)) {
            INTRA_TOKEN_SPLIT_RE.lastIndex = 0;
            const collapsedRun = match[0].replace(INTRA_TOKEN_SPLIT_RE, '');
            if (
                examineBase64Run(collapsedRun, patterns, liveCred, depth, budget, () => {
                    if (depth + 1 >= MAX_CREDENTIAL_DECODE_DEPTH || budget.operations >= budget.maxOperations) {
                        return false;
                    }
                    return true;
                })
            ) {
                return true;
            }
        }
        if (scanPercentRuns(fullCollapsed, patterns, liveCred, depth, budget)) {
            return true;
        }
    }

    return budget.exhausted;
}

export function containsEncodedOrRawSecret(value: string, extraPatterns: readonly RegExp[] = []): boolean {
    return inspectCredentialContent(value, extraPatterns).blocked;
}

/** Internal diagnostic seam. Complete mode requires an admission-bounded caller and deadline. */
export function inspectCredentialContent(value: string, extraPatterns: readonly RegExp[] = [], complete = false): {
    blocked: boolean; exhausted: boolean;
} {
    if (!value) return { blocked: false, exhausted: false };
    const patterns =
        extraPatterns.length > 0 ? [...RAW_CREDENTIAL_PATTERNS, ...extraPatterns] : RAW_CREDENTIAL_PATTERNS;
    const liveCred = getLiveSessionCredential();
    const numWindows = Math.max(1, Math.ceil(value.length / SCAN_WINDOW_STEP_CHARS));
    const budget: DecodeBudget = {
        operations: 0,
        maxOperations: complete ? MAX_DECODE_OPS_PER_WINDOW : numWindows * MAX_DECODE_OPS_PER_WINDOW,
        complete,
        remainingDecodeChars: 32 * 1024 * 1024,
        visited: new Set(),
        nonDecodableCache: new Set(),
        exhausted: false,
    };
    const blocked = checkLayerRecursive(value, patterns, liveCred, 0, budget);
    return { blocked, exhausted: budget.exhausted };
}

export function containsCredentialValue(value: unknown): value is string {
    return typeof value === 'string' && containsEncodedOrRawSecret(value);
}

export function redactCredentialString(value: string): string {
    if (!value) return value;
    const liveCred = getLiveSessionCredential();
    let redacted = value;
    if (liveCred && redacted.includes(liveCred)) {
        redacted = redacted.split(liveCred).join('[REDACTED:mcp-session-credential]');
    }
    redacted = redacted
        .replace(/(Authorization\s*:\s*Bearer\s+)[^\s'"`,;]+/gi, '$1[REDACTED:bearer]')
        .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[REDACTED:bearer]')
        .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED:github-token]')
        .replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]')
        .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]')
        .replace(/\bmcp_sess_[A-Za-z0-9._~+/-]{8,}/g, '[REDACTED:mcp-session-credential]')
        .replace(
            /\bmcp(?:\\?[\s"'`+]){0,12}_(?:\\?[\s"'`+]){0,12}sess(?:\\?[\s"'`+]){0,12}_(?:\\?[\s"'`+]){0,12}[A-Za-z0-9._~+/-]{8,}/gi,
            '[REDACTED:mcp-session-credential]',
        )
        .replace(/\b(?:adk|adm|adp|shr|wtk|wtt|wsb)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:adhdev-token]')
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:jwt]')
        .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]')
        .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:api-key]')
        .replace(KEY_VALUE_CREDENTIAL_REDACT_RE, '$1[REDACTED:secret]')
        .replace(
            /([?&](?:api[_-]?key|access[_-]?key|token|secret|password|client_secret|credential|mcpSessionCredential)=)(?!\[REDACTED|\$\{)[A-Za-z0-9._~+%/-]{4,}(?=$|[&#\s'")\]};,])/gi,
            '$1[REDACTED:secret]',
        );

    if (redacted.includes('%')) {
        redacted = redacted.replace(PERCENT_ENCODED_RUN_RE, (run) => {
            if (!run.includes('%')) return run;
            if (containsEncodedOrRawSecret(run)) {
                return '[REDACTED:encoded-credential]';
            }
            return run;
        });
    }

    redacted = redacted.replace(SPLIT_BASE64_RUN_RE, (run) => {
        if (containsEncodedOrRawSecret(run)) {
            return '[REDACTED:encoded-credential]';
        }
        return run;
    });

    const nonDecodableSeen = new Set<string>();
    redacted = redacted.replace(BASE64_RUN_RE, (run) => {
        if (isUniformRepeatedChar(run) || nonDecodableSeen.has(run)) return run;
        if (run.length <= MAX_BASE64_SLICE_CHARS && !tryDecodeBase64Slice(run)) {
            if (nonDecodableSeen.size < MAX_NON_DECODABLE_CACHE_ENTRIES) {
                nonDecodableSeen.add(run);
            }
            return run;
        }
        if (containsEncodedOrRawSecret(run)) {
            return '[REDACTED:encoded-credential]';
        }
        return run;
    });

    if (containsEncodedOrRawSecret(redacted)) {
        return '[REDACTED:encoded-credential]';
    }

    return redacted;
}

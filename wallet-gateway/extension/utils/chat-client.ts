// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Chat transport for the wallet assistant.
 *
 * The extension talks to the local `llm-chat` Rust service directly. The base
 * URL lives here as a single constant so it is easy to change later; there is
 * no env convention for the extension yet.
 *
 * Everything in this module is a plain function so it can be unit tested
 * without a browser: `parseChatResult` and `describeChatFailure` take already
 * read values, and only `postChat` performs I/O.
 */

/** Base URL of the local llm-chat service. Single place to change. */
export const CHAT_SERVICE_BASE_URL = 'http://127.0.0.1:8090'

/** Chat completion endpoint. */
export const CHAT_ENDPOINT = `${CHAT_SERVICE_BASE_URL}/v1/chat`

/**
 * Client-side cap on how many prior turns are sent. The service accepts at
 * most 50 messages; staying well under that keeps room for long replies.
 */
export const MAX_HISTORY_MESSAGES = 20

/**
 * Per-message limit, in Unicode codepoints.
 *
 * The service measures this with Rust `content.chars().count()`, which counts
 * Unicode scalar values. JavaScript's `String.length` counts UTF-16 code
 * units, so a non-BMP character such as an emoji counts as 2 there and 1 in
 * Rust. Everything below therefore works on codepoint arrays, never on
 * `length`/`slice`, which would also split surrogate pairs.
 */
export const MAX_CONTENT_CHARS = 4000

/**
 * Hard limit on the serialized request, in bytes.
 *
 * The service applies `DefaultBodyLimit::max(64 * 1024)` to the raw HTTP body,
 * so this counts UTF-8 bytes *after* JSON escaping, plus the envelope. A
 * conversation whose individual messages are all legal can still exceed it.
 */
export const MAX_BODY_BYTES = 64 * 1024

/**
 * Leave room for the envelope and for growth between the check and the send.
 * The budget below is applied to the fully serialized body, so this is only a
 * safety margin, not the limit itself.
 */
const BODY_BYTES_SAFETY_MARGIN = 1024

/**
 * Abort slightly above the service's own 60s upstream timeout, so a slow
 * provider surfaces as the service's error rather than as a client abort.
 */
export const CHAT_REQUEST_TIMEOUT_MS = 65_000

export type ChatRole = 'user' | 'assistant'

export interface ChatMessage {
    role: ChatRole
    content: string
}

/** Successful `/v1/chat` payload. */
export interface ChatReply {
    reply: string
    model?: string
}

/** The parts of a problem-details error body this UI relies on. */
export interface ChatProblem {
    code?: string
    status?: number
    title?: string
    detail?: string
}

export type ChatResult =
    { ok: true; reply: ChatReply } | { ok: false; failure: ChatFailure }

export type ChatFailure =
    /** The service could not be reached at all (not running, DNS, CORS). */
    | { kind: 'unreachable' }
    /** The request was aborted locally, usually by the timeout. */
    | { kind: 'timeout' }
    /** The service answered with a problem-details body. */
    | { kind: 'problem'; problem: ChatProblem }
    /** The service answered, but not with something this client understands. */
    | { kind: 'malformed'; status: number }

/**
 * Count Unicode codepoints, matching Rust `chars().count()`.
 *
 * String iteration yields codepoints, unlike `length`, which counts UTF-16
 * code units and so double-counts anything outside the BMP.
 */
export function codepointLength(text: string): number {
    let count = 0
    for (const char of text) {
        void char
        count += 1
    }
    return count
}

/**
 * Keep the first `max` codepoints, never splitting a surrogate pair.
 *
 * `String.prototype.slice` works on UTF-16 code units and would both cut at
 * the wrong place and be able to leave a lone surrogate behind.
 */
export function sliceCodepoints(text: string, max: number): string {
    if (max <= 0) return ''
    let out = ''
    let count = 0
    for (const char of text) {
        if (count >= max) break
        out += char
        count += 1
    }
    return out
}

/**
 * A user question together with the assistant replies that answered it.
 *
 * Grouping is what makes eviction safe: dropping a lone message could leave
 * an assistant reply with no question in front of it, which reads as the
 * assistant talking first and misleads the model about who said what.
 */
export interface TurnGroup {
    messages: ChatMessage[]
}

/**
 * Split a transcript into user-led groups, oldest first.
 *
 * No alternation is assumed. A group starts at each user message and absorbs
 * every assistant message that follows it, so consecutive assistant replies
 * stay with their question and a question still awaiting an answer forms a
 * standalone group. Assistant messages before any user message (which the
 * service would reject anyway) are kept as a leading group so nothing is
 * silently lost.
 */
export function groupTurns(messages: readonly ChatMessage[]): TurnGroup[] {
    const groups: TurnGroup[] = []
    for (const message of messages) {
        const last = groups[groups.length - 1]
        if (message.role === 'user' || last === undefined) {
            groups.push({ messages: [message] })
        } else {
            last.messages.push(message)
        }
    }
    return groups
}

/** Flatten groups back into a message list, preserving order. */
export function flattenGroups(groups: readonly TurnGroup[]): ChatMessage[] {
    return groups.flatMap((group) => [...group.messages])
}

/**
 * Keep only the most recent whole groups that fit within `max` messages.
 *
 * Evicting by group rather than by message is what prevents an orphaned
 * assistant reply at the head of the context. The newest group is always
 * retained, even when it alone exceeds `max`, because it carries the question
 * being asked right now.
 */
export function limitHistory(
    messages: readonly ChatMessage[],
    max: number = MAX_HISTORY_MESSAGES
): ChatMessage[] {
    if (max <= 0) return []
    const groups = groupTurns(messages)
    if (groups.length === 0) return []

    const kept: TurnGroup[] = []
    let total = 0
    // Walk newest to oldest and admit only groups that fit in full.
    for (let index = groups.length - 1; index >= 0; index -= 1) {
        const group = groups[index]
        if (!group) continue
        const size = group.messages.length
        if (kept.length > 0 && total + size > max) break
        kept.unshift(group)
        total += size
    }
    return flattenGroups(kept)
}

/**
 * Trim one message to the service's per-message codepoint limit.
 *
 * Used for what the user typed, so the UI can say the message was shortened.
 */
export function truncateContent(
    content: string,
    max: number = MAX_CONTENT_CHARS
): { content: string; truncated: boolean } {
    if (codepointLength(content) <= max) return { content, truncated: false }
    return { content: sliceCodepoints(content, max), truncated: true }
}

/** Exact serialized size of a request body, in UTF-8 bytes. */
export function serializedBodyBytes(messages: readonly ChatMessage[]): number {
    return new TextEncoder().encode(JSON.stringify({ messages })).length
}

export interface OutboundContext {
    /** Messages to send, oldest first, always ending with the user's turn. */
    messages: ChatMessage[]
    /** Prior turns dropped to fit the limits. */
    droppedTurns: number
    /** A prior assistant reply was shortened for the outbound context only. */
    shortenedHistory: boolean
}

/**
 * Build a request body that satisfies every service limit.
 *
 * Order matters, because the service checks the body size before it parses and
 * only then checks per-message length:
 *
 * 1. cap the turn count;
 * 2. clamp every message to {@link MAX_CONTENT_CHARS} codepoints, which is
 *    what makes an over-long *assistant* reply safe to send;
 * 3. drop whole oldest turns until the serialized body fits in
 *    {@link MAX_BODY_BYTES}.
 *
 * The newest user message is never dropped. If it alone cannot fit, it is
 * clamped by codepoints until it does, so the result is always a request the
 * service accepts rather than a guaranteed 413.
 *
 * Only the outbound copy is changed. The transcript the user sees keeps the
 * full assistant text, so shortening history never corrupts the display.
 */
export function buildOutboundContext(
    messages: readonly ChatMessage[],
    limits: {
        maxTurns?: number
        maxContentChars?: number
        maxBodyBytes?: number
    } = {}
): OutboundContext {
    const {
        maxTurns = MAX_HISTORY_MESSAGES,
        maxContentChars = MAX_CONTENT_CHARS,
        maxBodyBytes = MAX_BODY_BYTES - BODY_BYTES_SAFETY_MARGIN,
    } = limits

    const capped = limitHistory(messages, maxTurns)
    let droppedTurns = messages.length - capped.length
    let shortenedHistory = false

    // Clamp per message first: an assistant reply longer than the per-message
    // limit would be rejected outright, however few turns we send.
    const clamped: ChatMessage[] = capped.map((message) => {
        const { content, truncated } = truncateContent(
            message.content,
            maxContentChars
        )
        if (truncated) shortenedHistory = true
        return { role: message.role, content }
    })

    // Then drop whole oldest GROUPS until the serialized body fits. Dropping
    // single messages here would orphan an assistant reply, so eviction works
    // at group granularity on every path.
    const groups = groupTurns(clamped)
    while (
        groups.length > 1 &&
        serializedBodyBytes(flattenGroups(groups)) > maxBodyBytes
    ) {
        const removed = groups.shift()
        droppedTurns += removed?.messages.length ?? 0
    }

    // Only the newest group remains. It leads with the current question, so
    // shed its trailing assistant replies before touching the question text.
    const newest = groups[0]
    if (newest) {
        while (
            newest.messages.length > 1 &&
            serializedBodyBytes(flattenGroups(groups)) > maxBodyBytes
        ) {
            newest.messages.pop()
            droppedTurns += 1
        }
    }

    const remaining = flattenGroups(groups)

    // A single over-long question: shrink it by codepoints until it fits, so
    // the result is a request the service accepts rather than a certain 413.
    if (
        remaining.length === 1 &&
        serializedBodyBytes(remaining) > maxBodyBytes
    ) {
        const only = remaining[0]
        if (only) {
            let budget = codepointLength(only.content)
            while (budget > 0) {
                budget = Math.floor(budget / 2)
                const candidate: ChatMessage = {
                    role: only.role,
                    content: sliceCodepoints(only.content, budget),
                }
                if (serializedBodyBytes([candidate]) <= maxBodyBytes) {
                    remaining[0] = candidate
                    shortenedHistory = true
                    break
                }
            }
        }
    }

    return { messages: remaining, droppedTurns, shortenedHistory }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

/**
 * Turn a status code plus an already parsed body into a result.
 *
 * Kept separate from {@link postChat} so the mapping is directly testable.
 */
export function parseChatResult(status: number, body: unknown): ChatResult {
    if (status >= 200 && status < 300) {
        if (isRecord(body) && typeof body.reply === 'string') {
            const model =
                typeof body.model === 'string' ? body.model : undefined
            return { ok: true, reply: { reply: body.reply, model } }
        }
        return { ok: false, failure: { kind: 'malformed', status } }
    }

    if (isRecord(body)) {
        return {
            ok: false,
            failure: {
                kind: 'problem',
                problem: {
                    code: typeof body.code === 'string' ? body.code : undefined,
                    status:
                        typeof body.status === 'number' ? body.status : status,
                    title:
                        typeof body.title === 'string' ? body.title : undefined,
                    detail:
                        typeof body.detail === 'string'
                            ? body.detail
                            : undefined,
                },
            },
        }
    }

    return { ok: false, failure: { kind: 'malformed', status } }
}

/**
 * Whether resending the identical payload could succeed.
 *
 * A validation or size rejection is deterministic: the same body produces the
 * same error, so offering a retry would only repeat it. Transport failures,
 * timeouts and upstream problems are transient and worth retrying unchanged.
 */
export function isRetryableFailure(failure: ChatFailure): boolean {
    switch (failure.kind) {
        case 'unreachable':
        case 'timeout':
            return true
        case 'malformed':
            return true
        case 'problem':
            switch (failure.problem.code) {
                case 'CHAT.INVALID_REQUEST':
                case 'CHAT.REQUEST_TOO_LARGE':
                    return false
                default:
                    return true
            }
    }
}

/** Hint shown whenever the service cannot be reached. */
export const CHAT_SERVICE_DOWN_MESSAGE =
    "Chat service isn't running — start it with `docker compose --profile chat up --build --wait`"

/**
 * A short, friendly sentence for a failure.
 *
 * Codes come from the service's `error.rs`; anything unrecognised falls back to
 * a generic sentence rather than leaking raw server text.
 */
export function describeChatFailure(failure: ChatFailure): string {
    switch (failure.kind) {
        case 'unreachable':
            return CHAT_SERVICE_DOWN_MESSAGE
        case 'timeout':
            return 'The chat service took too long to answer. Try again.'
        case 'malformed':
            return "The chat service sent a reply this page couldn't read. Try again."
        case 'problem':
            return describeChatProblem(failure.problem)
    }
}

function describeChatProblem(problem: ChatProblem): string {
    switch (problem.code) {
        case 'CHAT.REQUEST_TOO_LARGE':
            return 'This conversation is too long for the chat service. Start a new one or send a shorter message.'
        case 'CHAT.UPSTREAM_RATE_LIMITED':
            return 'The language model provider is rate limiting requests. Wait a moment and try again.'
        case 'CHAT.UPSTREAM_UNUSABLE':
            return "The language model returned an unusable answer. Try again, or raise LLM_MAX_TOKENS if you're using a reasoning model."
        case 'CHAT.UPSTREAM_TIMEOUT':
            return 'The language model provider took too long to answer. Try again.'
        case 'CHAT.UPSTREAM_UNAVAILABLE':
            return 'The chat service could not reach the language model provider. Check its configuration and try again.'
        case 'CHAT.UPSTREAM_REJECTED':
            return 'The language model provider rejected the request. Check the configured model and key.'
        case 'CHAT.INVALID_REQUEST':
            return 'The chat service rejected this message. Try rephrasing it.'
        default:
            return 'The chat service could not answer that. Try again.'
    }
}

/**
 * POST a conversation to the chat service.
 *
 * The body is always built with {@link buildOutboundContext}, so every limit
 * (group count, per-message codepoints and serialized bytes) is enforced on a
 * single path. Callers that already built a context pay only an idempotent
 * re-check; callers that pass a raw transcript are still protected, and
 * neither path can evict a lone message and orphan an assistant reply.
 *
 * `fetchImpl` and `timeoutMs` are injectable so tests can drive this without a
 * real service or a real clock.
 */
export async function postChat(
    messages: readonly ChatMessage[],
    options: {
        fetchImpl?: typeof fetch
        timeoutMs?: number
        signal?: AbortSignal
    } = {}
): Promise<ChatResult> {
    const {
        fetchImpl = fetch,
        timeoutMs = CHAT_REQUEST_TIMEOUT_MS,
        signal,
    } = options

    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
        const response = await fetchImpl(CHAT_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                messages: buildOutboundContext(messages).messages,
            }),
            signal: controller.signal,
        })

        let body: unknown = null
        try {
            body = await response.json()
        } catch {
            body = null
        }

        return parseChatResult(response.status, body)
    } catch {
        // fetch rejects for aborts and for anything that stopped the request
        // from completing: service down, refused connection, blocked origin.
        const kind = controller.signal.aborted ? 'timeout' : 'unreachable'
        return { ok: false, failure: { kind } }
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
    }
}

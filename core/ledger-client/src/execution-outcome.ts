// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { RetryableOptions } from './ledger-api-utils.js'
import type { LedgerClient, Types } from './ledger-client.js'

/**
 * Establishing the real outcome of a submission whose HTTP call failed.
 *
 * A transport error, including a 503 or a timeout, says nothing about whether
 * the ledger accepted the command: acceptance may precede the error. Marking
 * such a submission failed mislabels accepted transactions, so the outcome is
 * read back from the ledger's own completions instead.
 *
 * The lookup is deliberately expressed over a narrow read-only port
 * ({@link LedgerCompletionReader}): it can read the ledger end and completion
 * pages and nothing else. A full `LedgerClient` is not assignable to that
 * port, so resubmitting the signed payload or re-signing it is not merely
 * discouraged here, it is unrepresentable.
 */

/**
 * A single attempt, so no call that may already have reached the ledger is
 * repeated: `retries: 1` is one attempt in `retryable`, and an empty
 * `cantonErrorKeys` list is only consulted when another attempt remains.
 */
export const NO_RETRY_OPTIONS: RetryableOptions = {
    retries: 1,
    delayMs: 0,
    cantonErrorKeys: [],
}

/**
 * Completions endpoint used for the lookup.
 *
 * `/v2/commands/completions` is marked deprecated in favour of
 * `GetCompletions` in both pinned specs (openapi-3.5.10.ts lines 125-136 and
 * openapi-3.6.0.ts lines 105-116), and `/v2/commands/command-completions`
 * does exist in both. It is nevertheless not a drop-in replacement for this
 * lookup: its body type `GetCompletionsRequest` (openapi-3.5.10.ts lines
 * 2747-2769) has no `userId` field at all and makes `parties` optional, where
 * `CompletionStreamRequest` (lines 1642-1672) carries `userId` and requires a
 * non-empty `parties`. Switching would therefore drop the server-side
 * user filter that this request relies on, so the deprecated-but-present
 * endpoint is kept until a migration can be validated against a real
 * participant. The response type is identical for both endpoints
 * (`CompletionStreamResponse[]`), so only the request blocks the move.
 */
export const COMPLETIONS_ENDPOINT = '/v2/commands/completions'

/** Ledger-end endpoint read before submission. */
export const LEDGER_END_ENDPOINT = '/v2/state/ledger-end'

/**
 * Observed acceptance was ~11.5s after the HTTP timeout, so 60s leaves
 * roughly five times that margin while keeping the caller's wait short.
 * The iteration cap only limits work; the deadline bounds the wait.
 */
export const COMPLETION_DEADLINE_MS = 60_000

/** Work cap; the deadline, not this number, bounds the caller's wait. */
export const COMPLETION_MAX_ATTEMPTS = 16

/**
 * Cap for one completions page. The server's own idle timeout is 10s, and a
 * 503 was observed taking 20.6s, which alone consumed a third of the budget.
 * 25s leaves room for that slow-but-answering case while still guaranteeing
 * at least two attempts inside the deadline when a page hangs outright.
 */
export const COMPLETION_PAGE_TIMEOUT_MS = 25_000

/** Pause between empty completion pages, so the deadline bounds the lookup. */
export const COMPLETION_POLL_DELAY_MS = 5_000

/** Page size requested from the completions endpoint. */
const COMPLETIONS_PAGE_LIMIT = '100'

/** Server-side idle timeout for one completions page. */
const COMPLETIONS_STREAM_IDLE_TIMEOUT_MS = '10000'

type CompletionStreamResponse = Types['CompletionStreamResponse']

/** Request body for one completions page. */
export interface CompletionPageRequest {
    userId: string
    parties: string[]
    beginExclusive: number
}

/** Just enough logging for the lookup to explain itself. */
export interface CompletionLookupLogger {
    warn(details: Record<string, unknown>, message: string): void
}

/**
 * The only ledger capability the lookup is given.
 *
 * Read-only by construction: there is no submit client, no prepared
 * transaction and no signing driver on this port, so an implementation of the
 * lookup cannot resubmit or re-sign. Keep it that way; adding a write method
 * here would silently grant resubmission to every caller.
 */
export interface LedgerCompletionReader {
    /** Reads the current ledger end. */
    readLedgerEnd(): Promise<{ offset?: number }>
    /** Reads one completion page, bounded by `signal`. */
    readCompletions(
        request: CompletionPageRequest,
        signal: AbortSignal
    ): Promise<CompletionStreamResponse[]>
}

/**
 * Compile-time guard pinning the port's exact member list.
 *
 * It lives in this source file deliberately: the package tsconfig excludes
 * test files and Vitest transpiles without type-checking, so a type-level
 * assertion written in a test file is never verified by anything. Here `tsc`
 * checks it on every build.
 *
 * An `extends` check would prove nothing, because structural typing lets any
 * wider object satisfy a narrow interface — "LedgerClient is not a
 * LedgerCompletionReader" would stay true even if this port gained a submit
 * method. So the key set is pinned in both directions instead: every expected
 * member is present and no unexpected member exists. Adding a submit client, a
 * prepared transaction or a signing driver to `LedgerCompletionReader` breaks
 * the build here.
 */
type ExpectedCompletionReaderKeys = 'readLedgerEnd' | 'readCompletions'
type ExactKeys<A, B> = [A] extends [B]
    ? [B] extends [A]
        ? true
        : never
    : never
const _portKeysAreExactlyTheTwoReads: ExactKeys<
    keyof LedgerCompletionReader,
    ExpectedCompletionReaderKeys
> = true
void _portKeysAreExactlyTheTwoReads

/**
 * And the port must not acquire any member whose name means submitting,
 * preparing or signing. `Extract` is `never` while no such key exists, so this
 * empty array type-checks; the day one is added, it stops compiling.
 */
type WriteShapedKey =
    | 'post'
    | 'postWithRetry'
    | 'patch'
    | 'patchWithRetry'
    | 'submit'
    | 'submitAndWait'
    | 'execute'
    | 'executeAndWait'
    | 'sign'
    | 'signTransaction'
    | 'prepare'
const _portHasNoWriteCapability: Extract<
    keyof LedgerCompletionReader,
    WriteShapedKey
>[] = []
void _portHasNoWriteCapability

/** What the ledger says actually happened to a submitted command. */
export type ExecutionOutcome =
    | {
          /** The ledger accepted the command. */
          kind: 'executed'
          updateId: string
          completionOffset: number
      }
    | {
          /** The ledger rejected this exact command. Definite, never unknown. */
          kind: 'rejected'
          failureReason: string
      }
    | {
          /**
           * No completion for this command could be established inside the
           * deadline. The transaction may or may not have reached the ledger,
           * so it is neither a success nor a failure.
           */
          kind: 'inconclusive'
          reason?: string
      }

/**
 * Signal carried by the error's `name`, so it survives boundaries that
 * serialize an error into a plain object and rebuild a bare `Error`.
 *
 * The extension keeps its own copy of this constant next to the helper its UI
 * uses, because that signal has to cross `@webext-core/messaging`, where class
 * identity is lost. The two must stay spelled identically; this is the
 * definition new code should import.
 */
export const UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME =
    'UnknownExecutionOutcomeError'

/** Stable prefix of the error message, for transports that drop the name. */
export const UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX =
    'Execution outcome unknown for command'

/**
 * A command whose execution outcome could not be established.
 *
 * The transaction is signed and may or may not have reached the ledger, so it
 * is never a failure and never a success. Callers must leave the transaction
 * `signed` and must not present this as a rejection.
 */
export class UnknownExecutionOutcomeError extends Error {
    public override readonly name = UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME

    constructor(commandId: string) {
        super(`${UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX} ${commandId}`)
    }
}

/**
 * A definite ledger outcome, or a failure to persist one. Never an unknown
 * outcome: a consumer must not soften this into "still pending".
 *
 * Carried by `name` for the same reason as the unknown-outcome signal, so a
 * boundary that rebuilds a plain `Error` still conveys which of the two it is.
 */
export const LEDGER_EXECUTION_REJECTED_ERROR_NAME =
    'LedgerExecutionRejectedError'

/** The ledger rejected this exact command, or its rejection could not be stored. */
export class LedgerExecutionRejectedError extends Error {
    public override readonly name = LEDGER_EXECUTION_REJECTED_ERROR_NAME
}

/** Identity of the command whose outcome is being established. */
export interface ExecutionOutcomeQuery {
    userId: string
    partyId: string
    commandId: string
    /** Ledger end captured *before* submission. */
    beginExclusive: number
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason)
            return
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        function onAbort() {
            clearTimeout(timer)
            reject(signal.reason)
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * Adapts a full ledger client to the narrow read-only port.
 *
 * This is the only place a `LedgerClient` and the lookup meet, and it exposes
 * exactly two reads. The returned object is frozen so a caller cannot widen
 * the port after construction.
 */
export function completionReaderFromLedgerClient(
    ledgerClient: LedgerClient
): LedgerCompletionReader {
    return Object.freeze({
        readLedgerEnd: () => ledgerClient.getWithRetry(LEDGER_END_ENDPOINT),
        readCompletions: (
            request: CompletionPageRequest,
            signal: AbortSignal
        ) =>
            ledgerClient.postWithRetry(
                COMPLETIONS_ENDPOINT,
                request,
                NO_RETRY_OPTIONS,
                {
                    query: {
                        limit: COMPLETIONS_PAGE_LIMIT,
                        stream_idle_timeout_ms:
                            COMPLETIONS_STREAM_IDLE_TIMEOUT_MS,
                    },
                },
                { signal }
            ),
    })
}

/**
 * Captures the ledger end before submission, so a later lookup can start from
 * an offset that certainly precedes any completion for this command.
 *
 * Fails closed: without a usable offset there is no sound place to start
 * reading, so the caller must not submit.
 */
export async function captureLedgerEnd(
    reader: LedgerCompletionReader
): Promise<number> {
    const { offset } = await reader.readLedgerEnd()
    if (offset === undefined || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Cannot capture ledger end before execution')
    }
    return offset
}

/**
 * Establishes the real outcome of a command whose submission call failed.
 *
 * Bounded by {@link COMPLETION_DEADLINE_MS} overall and
 * {@link COMPLETION_MAX_ATTEMPTS} pages, each page additionally capped by
 * {@link COMPLETION_PAGE_TIMEOUT_MS}. A failed page read establishes nothing,
 * so it is retried at the same offset until the deadline or the cap. Only a
 * completion matching this user, this party and this exact command id is
 * attributed to the command.
 *
 * Returns a verdict rather than persisting one: persistence, and the rule that
 * a definite outcome must never be downgraded to unknown when persistence
 * fails, belong to the caller that owns the store.
 */
export async function resolveExecutionOutcome(
    reader: LedgerCompletionReader,
    query: ExecutionOutcomeQuery,
    logger: CompletionLookupLogger
): Promise<ExecutionOutcome> {
    const { userId, partyId, commandId } = query
    let beginExclusive = query.beginExclusive
    const controller = new AbortController()
    const signal = AbortSignal.any([
        AbortSignal.timeout(COMPLETION_DEADLINE_MS),
        controller.signal,
    ])
    try {
        for (let attempt = 0; attempt < COMPLETION_MAX_ATTEMPTS; attempt++) {
            signal.throwIfAborted()
            let sawCompletion = false
            let responses: CompletionStreamResponse[]
            // One page's own cap, so a hung read cannot eat the deadline.
            const pageSignal = AbortSignal.any([
                signal,
                AbortSignal.timeout(COMPLETION_PAGE_TIMEOUT_MS),
            ])
            try {
                responses = await reader.readCompletions(
                    { userId, parties: [partyId], beginExclusive },
                    pageSignal
                )
            } catch (pageError: unknown) {
                // A failed read (503, timeout, raw string) says nothing about
                // the submission, so retry the same offset until the deadline
                // or the cap. Only the deadline or the caller ends the loop,
                // and that is rethrown by throwIfAborted below.
                signal.throwIfAborted()
                logger.warn(
                    {
                        commandId,
                        attempt: attempt + 1,
                        error: describeError(pageError),
                    },
                    'Completion page read failed; retrying'
                )
                await abortableDelay(COMPLETION_POLL_DELAY_MS, signal)
                continue
            }
            signal.throwIfAborted()
            for (const response of responses) {
                const wrapped = response.completionResponse
                if (!wrapped || !('Completion' in wrapped)) continue
                const completion = wrapped.Completion.value
                sawCompletion = true
                if (Number.isSafeInteger(completion.offset)) {
                    beginExclusive = Math.max(beginExclusive, completion.offset)
                }
                if (
                    completion.userId !== userId ||
                    !completion.actAs.includes(partyId) ||
                    completion.commandId !== commandId
                )
                    continue
                const code = completion.status?.code
                if (code !== undefined && code !== 0) {
                    return {
                        kind: 'rejected',
                        failureReason:
                            completion.status?.message ||
                            `Ledger rejected command ${commandId} (code ${code})`,
                    }
                }
                if (code === 0 && completion.updateId) {
                    return {
                        kind: 'executed',
                        updateId: completion.updateId,
                        completionOffset: completion.offset,
                    }
                }
            }
            // Nothing arrived: wait before re-reading, cancellable by the
            // deadline, so the cap cannot burn through instant replies.
            if (!sawCompletion) {
                await abortableDelay(COMPLETION_POLL_DELAY_MS, signal)
            }
        }
    } catch (error: unknown) {
        // Keep the cause: the message is the only clue to why the lookup
        // ended. Ledger errors carry no wallet secrets or key material.
        const reason = describeError(error)
        logger.warn(
            { commandId, error: reason },
            'Completion lookup inconclusive'
        )
        return { kind: 'inconclusive', reason }
    } finally {
        // Cancel on iteration exhaustion as well as on the genuine deadline.
        controller.abort()
    }
    return { kind: 'inconclusive' }
}

// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The single definition of the "execution outcome unknown" signal, shared by
 * the background service that raises it and the UI that reacts to it.
 *
 * The background and the UI run in different JavaScript contexts, so the error
 * crosses `@webext-core/proxy-service`, which hands it to
 * `@webext-core/messaging`. That boundary serializes a thrown error into
 * `{ name, message, stack, ...ownEnumerableProperties }` and rebuilds a plain
 * `Error` on the other side. The class itself therefore does not survive:
 * `instanceof` against a custom subclass is always false in the receiving
 * context. The error's `name` does survive, which is why the signal is carried
 * by `name` rather than by class identity.
 */

/** Signal carried across the background/UI boundary by the error's `name`. */
export const UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME =
    'UnknownExecutionOutcomeError'

/**
 * Stable prefix of the error message.
 *
 * Defence in depth, not a path in use today. On the extension's own RPC path
 * the name always survives: `ExtensionTransport` returns the background's
 * promise directly and never produces an `{ error }` response, so the
 * generated client's `'RPC error: ' + code + ' - ' + message` re-wrap — which
 * would keep the message but discard the name — is unreachable here. The
 * prefix is kept so a future transport that does re-wrap, or a context that
 * loses the name some other way, still carries the signal, and matching it in
 * one place keeps that concern out of the call sites.
 */
export const UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX =
    'Execution outcome unknown for command'

/**
 * A command whose execution outcome could not be established.
 *
 * The transaction is signed and may or may not have reached the ledger, so it
 * is never a failure and never a success. The message is unchanged from the
 * plain `Error` this replaced, so existing message assertions still hold.
 */
export class UnknownExecutionOutcomeError extends Error {
    public override readonly name = UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME

    constructor(commandId: string) {
        super(`${UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX} ${commandId}`)
    }
}

/**
 * Whether a value received from the background carries the unknown-outcome
 * signal.
 *
 * It accepts any object with the expected `name` or message, not only an
 * `Error` instance, because the receiving context may be handed a rebuilt
 * error or a plain object, and never the original class.
 *
 * The name decides whenever one is present and meaningful. The message prefix
 * is consulted only when the value carries no name, or the default `'Error'`:
 * another explicit name, such as `LedgerExecutionRejectedError`, states a
 * different and definite outcome, and must not be reinterpreted as unknown
 * just because some text matched.
 */
export function isUnknownExecutionOutcomeError(error: unknown): boolean {
    if (error === null || typeof error !== 'object') {
        return false
    }

    const candidate = error as { name?: unknown; message?: unknown }

    if (candidate.name === UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME) {
        return true
    }

    const hasOverridingName =
        typeof candidate.name === 'string' &&
        candidate.name !== '' &&
        candidate.name !== 'Error'

    if (hasOverridingName) {
        return false
    }

    return (
        typeof candidate.message === 'string' &&
        candidate.message.includes(UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX)
    )
}

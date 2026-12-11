// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Notice for a transaction whose signature exists but whose execution outcome
 * is unknown.
 *
 * The extension signs with the wallet kernel and executes in the same action,
 * so it never offers a second approval for an already-signed transaction. A
 * `signed` status is persisted before the transaction reaches the ledger, so
 * the notice must not claim the transaction was submitted or succeeded.
 */
export const SIGNED_OUTCOME_NOTICE =
    'This transaction was signed, but whether it was executed is not confirmed yet.'

/**
 * Message describing why a transaction cannot be approved in its current
 * status, or `null` when the status still allows approval.
 */
export function transactionStatusMessage(status: string): string | null {
    if (status === 'signed') {
        return SIGNED_OUTCOME_NOTICE
    }

    if (status !== 'pending') {
        return `This transaction is ${status} and can no longer be approved or rejected.`
    }

    return null
}

/** Severity of the approve page's status banner. */
export type StatusBannerTone = 'warning' | 'danger'

/**
 * Whether a transaction may be approved from the extension approve page.
 *
 * The extension signs with the wallet kernel and executes in the same action,
 * so only a `pending` transaction is approvable. An already-signed
 * transaction must never be offered for approval again.
 */
export function canApproveStatus(status: string): boolean {
    return status === 'pending'
}

/**
 * Value the approve page passes as the shared transaction-detail's `disabled`
 * property.
 *
 * The shared component still offers Approve for a `signed` transaction because
 * the remote gateway executes external-provider signatures through that
 * button. The extension has no such step, so it disables the action itself
 * instead of changing the shared component for every consumer.
 */
export function transactionDetailDisabled(
    status: string,
    disabled: boolean
): boolean {
    return disabled || !canApproveStatus(status)
}

/**
 * Banner shown by the approve page for a status that blocks approval.
 *
 * A `signed` transaction is not a failure, only an unconfirmed outcome, so it
 * is announced with warning styling rather than the error styling used for
 * genuinely blocked or failed states.
 */
export function approvePageBannerMessage(
    status: string
): { message: string; tone: StatusBannerTone } | null {
    const message = transactionStatusMessage(status)

    if (!message) {
        return null
    }

    return {
        message,
        tone: status === 'signed' ? 'warning' : 'danger',
    }
}

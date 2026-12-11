// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

export function canCheckStatus(status: string, checking: boolean): boolean {
    return status === 'signed' && !checking
}

/**
 * Banner the approve page shows after a status check, or `null` to keep the
 * banner the page already had.
 *
 * A failed transaction returns `null`: the shared transaction-detail component
 * already renders the failure reason, so repeating it in the banner would show
 * the same reason twice.
 */
export function checkStatusMessage(status: string): string | null {
    if (status === 'executed') return 'Activity executed successfully'
    if (status === 'failed') return null
    return 'The outcome is still not confirmed. No transaction was resubmitted. The saved ledger offset may no longer be available if it was pruned.'
}

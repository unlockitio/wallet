// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isUnknownExecutionOutcomeError } from '../../utils/unknown-execution-outcome.js'
import {
    SIGNED_OUTCOME_NOTICE,
    type StatusBannerTone,
} from './status-message.js'

/**
 * How the approve page reacts when `execute` rejects.
 *
 * - `unknown_outcome`: the transaction is signed and may or may not have
 *   reached the ledger. Announcing a failure would be a false claim, so the
 *   page refreshes and shows the honest signed notice as a warning.
 * - `generic_toast`: every other error keeps the previous error toast.
 */
export type ExecutionFailureHandling = 'unknown_outcome' | 'generic_toast'

/** Chooses the reaction for an error thrown by the `execute` RPC call. */
export function executionFailureHandling(
    error: unknown
): ExecutionFailureHandling {
    return isUnknownExecutionOutcomeError(error)
        ? 'unknown_outcome'
        : 'generic_toast'
}

/**
 * Notice to show after the unknown-outcome refresh, or `null` when the
 * refreshed status already states the outcome itself.
 *
 * The refresh can reveal that the outcome did become known, in which case the
 * status banner the page already derives from that status is the accurate
 * message and must not be replaced by an "unconfirmed" claim. While the
 * outcome stays unknown the transaction is still `signed`, so the signed
 * notice is re-asserted: it is the one message that neither claims success nor
 * claims failure.
 */
export function unknownOutcomeNoticeAfterRefresh(
    refreshedStatus: string
): { message: string; tone: StatusBannerTone } | null {
    if (
        refreshedStatus === 'executed' ||
        refreshedStatus === 'failed' ||
        refreshedStatus === 'rejected'
    ) {
        return null
    }

    return { message: SIGNED_OUTCOME_NOTICE, tone: 'warning' }
}

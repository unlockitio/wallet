// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import {
    executionFailureHandling,
    unknownOutcomeNoticeAfterRefresh,
} from './execution-failure.js'
import { SIGNED_OUTCOME_NOTICE } from './status-message.js'
import {
    UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME,
    UnknownExecutionOutcomeError,
} from '../../utils/unknown-execution-outcome.js'

/**
 * The approve page is a Lit element and the extension's vitest project runs in
 * the `node` environment with no DOM, so the branch itself is tested through
 * the helper the page ships and calls, not by rendering the page.
 */
describe('approve page execute-failure handling', () => {
    it('maps the unknown-outcome signal to the warning path, not a failure', () => {
        expect(
            executionFailureHandling(new UnknownExecutionOutcomeError('cmd-1'))
        ).toBe('unknown_outcome')
    })

    it('maps the boundary-rebuilt error to the warning path', () => {
        // What the UI actually receives: a plain Error carrying the name.
        const fromBoundary = new Error(
            'Execution outcome unknown for command cmd-1'
        )
        fromBoundary.name = UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME

        expect(executionFailureHandling(fromBoundary)).toBe('unknown_outcome')
    })

    it('keeps the generic toast for every other error', () => {
        expect(
            executionFailureHandling(new Error('No network session found'))
        ).toBe('generic_toast')
        expect(
            executionFailureHandling(
                new Error('Requested wallet not found for user')
            )
        ).toBe('generic_toast')
        expect(executionFailureHandling('submission rejected')).toBe(
            'generic_toast'
        )
        expect(executionFailureHandling(undefined)).toBe('generic_toast')
    })

    it('keeps the generic toast for a definite ledger rejection', () => {
        // The background raises this as a distinct, definite outcome; it must
        // not be softened into "unconfirmed".
        const rejection = new Error('ledger rejected the command')
        rejection.name = 'LedgerExecutionRejectedError'

        expect(executionFailureHandling(rejection)).toBe('generic_toast')
    })

    it('shows the honest signed notice as a warning while the outcome is unknown', () => {
        expect(unknownOutcomeNoticeAfterRefresh('signed')).toEqual({
            message: SIGNED_OUTCOME_NOTICE,
            tone: 'warning',
        })
    })

    it('never claims the transaction failed', () => {
        const notice = unknownOutcomeNoticeAfterRefresh('signed')

        expect(notice?.tone).not.toBe('danger')
        expect(notice?.message).toContain('was signed')
        expect(notice?.message).toContain('not confirmed yet')
        expect(notice?.message).not.toContain('failed')
        expect(notice?.message).not.toContain('Error')
    })

    it('defers to the refreshed status once the outcome became known', () => {
        expect(unknownOutcomeNoticeAfterRefresh('executed')).toBeNull()
        expect(unknownOutcomeNoticeAfterRefresh('failed')).toBeNull()
        expect(unknownOutcomeNoticeAfterRefresh('rejected')).toBeNull()
    })
})

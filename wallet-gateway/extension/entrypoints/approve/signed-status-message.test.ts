// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import {
    approvePageBannerMessage,
    canApproveStatus,
    transactionDetailDisabled,
    transactionStatusMessage,
} from './status-message.js'

describe('approve page status messaging', () => {
    it('tells the user a signed transaction has an unconfirmed execution outcome', () => {
        const message = transactionStatusMessage('signed')

        expect(message).toBeTruthy()
        expect(message).toContain('was signed')
        expect(message).toContain('not confirmed yet')
    })

    it('does not claim a signed transaction was submitted or executed', () => {
        const message = transactionStatusMessage('signed') ?? ''

        expect(message).not.toContain('submitted')
        expect(message).not.toContain('can no longer be approved or rejected')
    })

    it('shows no status message for a pending transaction', () => {
        expect(transactionStatusMessage('pending')).toBeNull()
    })

    it('keeps the wording of other non-pending statuses unchanged', () => {
        expect(transactionStatusMessage('executed')).toBe(
            'This transaction is executed and can no longer be approved or rejected.'
        )
        expect(transactionStatusMessage('failed')).toBe(
            'This transaction is failed and can no longer be approved or rejected.'
        )
        expect(transactionStatusMessage('rejected')).toBe(
            'This transaction is rejected and can no longer be approved or rejected.'
        )
    })
})

describe('approve page status banner', () => {
    it('announces a signed transaction once with warning styling', () => {
        const banner = approvePageBannerMessage('signed')

        expect(banner).not.toBeNull()
        expect(banner!.message).toContain('was signed')
        expect(banner!.message).toContain('not confirmed yet')
        expect(banner!.tone).toBe('warning')
        expect(banner!.tone).not.toBe('danger')
    })

    it('keeps error styling for genuinely blocked statuses', () => {
        expect(approvePageBannerMessage('executed')).toEqual({
            message:
                'This transaction is executed and can no longer be approved or rejected.',
            tone: 'danger',
        })
        expect(approvePageBannerMessage('failed')?.tone).toBe('danger')
        expect(approvePageBannerMessage('rejected')?.tone).toBe('danger')
    })

    it('shows no banner for a pending transaction', () => {
        expect(approvePageBannerMessage('pending')).toBeNull()
    })
})

/**
 * `canApproveStatus` is the status guard the approve page's own `canApprove`
 * getter calls. The extension signs with the wallet kernel and executes in the
 * same action, so an already-signed transaction must never be offered for
 * approval again.
 */
describe('extension approval eligibility', () => {
    it('does not allow approving a signed transaction', () => {
        expect(canApproveStatus('signed')).toBe(false)
    })

    it('still allows approving a pending transaction', () => {
        expect(canApproveStatus('pending')).toBe(true)
    })

    it('does not allow approving other terminal statuses', () => {
        expect(canApproveStatus('executed')).toBe(false)
        expect(canApproveStatus('failed')).toBe(false)
        expect(canApproveStatus('rejected')).toBe(false)
    })

    it('blocks approval whenever a status banner is shown', () => {
        for (const status of ['signed', 'executed', 'failed', 'rejected']) {
            expect(approvePageBannerMessage(status)).not.toBeNull()
            expect(canApproveStatus(status)).toBe(false)
        }
    })
})

/**
 * The value the page binds to the shared component's `disabled` property. The
 * rendered outcome of that property is covered by the shared component's own
 * browser test (`disabled` + `signed` leaves Approve disabled).
 */
describe('shared transaction-detail disabled binding', () => {
    it('disables the shared action for a signed transaction', () => {
        expect(transactionDetailDisabled('signed', false)).toBe(true)
    })

    it('leaves a pending transaction enabled, matching the previous binding', () => {
        expect(transactionDetailDisabled('pending', false)).toBe(false)
        // Equivalent to the former `.disabled=${this.disabled}` for pending.
        expect(transactionDetailDisabled('pending', true)).toBe(true)
    })

    it('still honours the page own disabled flag', () => {
        expect(transactionDetailDisabled('signed', true)).toBe(true)
        expect(transactionDetailDisabled('executed', true)).toBe(true)
    })

    it('disables the shared action for other non-pending statuses', () => {
        expect(transactionDetailDisabled('executed', false)).toBe(true)
        expect(transactionDetailDisabled('failed', false)).toBe(true)
        expect(transactionDetailDisabled('rejected', false)).toBe(true)
    })
})

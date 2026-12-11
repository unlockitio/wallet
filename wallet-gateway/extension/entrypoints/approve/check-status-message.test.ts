// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { canCheckStatus, checkStatusMessage } from './check-status-message.js'

describe('shipped check status decisions', () => {
    it('only enables signed transactions when idle', () => {
        expect(canCheckStatus('signed', false)).toBe(true)
        expect(canCheckStatus('signed', true)).toBe(false)
        for (const status of ['pending', 'failed', 'executed']) {
            expect(canCheckStatus(status, false)).toBe(false)
        }
    })
    it('shows success or honest uncertainty', () => {
        expect(checkStatusMessage('executed')).toBe(
            'Activity executed successfully'
        )
        expect(checkStatusMessage('signed')).toContain('still not confirmed')
        expect(checkStatusMessage('signed')).toContain(
            'No transaction was resubmitted'
        )
    })

    it('leaves a failed transaction to the shared component alone', () => {
        // The shared transaction-detail already renders the failure reason, so
        // a banner message here would show the same reason twice.
        expect(checkStatusMessage('failed')).toBeNull()
    })
})

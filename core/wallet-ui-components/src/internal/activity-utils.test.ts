// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import {
    getActivityStatusBadgeClass,
    getActivityStatusTone,
} from './activity-utils.js'

describe('getActivityStatusTone', () => {
    it('does not treat a signed transaction as successful', () => {
        expect(getActivityStatusTone('signed')).not.toBe('success')
    })

    it('treats a signed transaction as an unconfirmed outcome', () => {
        expect(getActivityStatusTone('signed')).toBe('warning')
        expect(getActivityStatusBadgeClass('signed')).not.toBe(
            'wg-activity-status-success'
        )
    })

    it('keeps the tone of other statuses unchanged', () => {
        expect(getActivityStatusTone('executed')).toBe('success')
        expect(getActivityStatusTone('pending')).toBe('warning')
        expect(getActivityStatusTone('failed')).toBe('danger')
        expect(getActivityStatusTone('rejected')).toBe('danger')
        expect(getActivityStatusTone('anything-else')).toBe('default')
    })
})

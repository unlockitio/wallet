// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (name: string) =>
    readFileSync(new URL(name, import.meta.url), 'utf8')

/**
 * The offset is an internal lookup hint, and the check path is read-only.
 * Both are structural properties of the source, not of a single call.
 */
describe('check status boundary', () => {
    it('keeps the pre-submit offset out of the RPC surface', () => {
        expect(read('./rpc-gen/typings.ts')).not.toContain('preSubmitOffset')
        const controller = read('./controller.ts')
        const getTransaction = controller.slice(
            controller.indexOf('getTransaction: async'),
            controller.indexOf('deleteTransaction')
        )
        expect(getTransaction).not.toContain('preSubmitOffset')
    })

    it('mentions the offset in the controller only on the check path', () => {
        const controller = read('./controller.ts')
        const checkPath = controller.slice(
            controller.indexOf('getTransactionStatus: async'),
            controller.indexOf('listSigningProviderKeys')
        )
        const total = controller.split('preSubmitOffset').length - 1
        const onCheckPath = checkPath.split('preSubmitOffset').length - 1
        expect(total).toBe(onCheckPath)
    })

    it('cannot submit or sign from the check path', () => {
        const source = read('./check-transaction-status.ts')
        for (const forbidden of [
            'executeAndWait',
            'postWithRetry',
            'signTransaction',
            'setTransactionSigned',
            'SigningDriver',
            'LedgerClient',
        ]) {
            expect(source).not.toContain(forbidden)
        }
        // Only the read-only completion port and the store reach the ledger.
        expect(source).toContain('LedgerCompletionReader')
    })
})

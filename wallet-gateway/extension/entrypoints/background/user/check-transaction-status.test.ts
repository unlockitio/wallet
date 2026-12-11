// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest'
import type { Store, Transaction } from '@canton-network/core-wallet-store'
import type { LedgerCompletionReader } from '@canton-network/core-ledger-client'
import type { Logger } from 'pino'
import { checkTransactionStatus } from './check-transaction-status.js'

function setup(offset: number | null = 10) {
    let tx: Transaction = {
        id: 'tx',
        commandId: 'cmd',
        status: 'signed',
        origin: null,
        preparedTransaction: 'prepared',
        preparedTransactionHash: 'hash',
        preSubmitOffset: offset,
    }
    let writes = 0
    const store = {
        getTransaction: vi.fn(async () => ({ ...tx })),
        setTransactionStatus: vi.fn(async (_id, status, updates, opts) => {
            if (tx.status !== opts?.expectedStatus) return false
            tx = { ...tx, ...updates, status }
            writes++
            return true
        }),
    } satisfies Pick<Store, 'getTransaction' | 'setTransactionStatus'>
    const completion = (code = 0) => [
        {
            completionResponse: {
                Completion: {
                    value: {
                        userId: 'user',
                        actAs: ['party'],
                        commandId: 'cmd',
                        status: { code, message: 'permission denied' },
                        updateId: code ? undefined : 'update',
                        offset: 22,
                    },
                },
            },
        },
    ]
    const reader = {
        readLedgerEnd: vi.fn(async () => ({ offset: 25 })),
        readCompletions: vi.fn(async () => completion()),
    } as unknown as LedgerCompletionReader & {
        readCompletions: ReturnType<typeof vi.fn>
    }
    const logger = {
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
    } as unknown as Logger
    return {
        store,
        reader,
        completion,
        writes: () => writes,
        check: () =>
            checkTransactionStatus(
                store,
                reader,
                'user',
                'party',
                'tx',
                logger
            ),
    }
}

describe('read-only Check status', () => {
    it('resolves executed from the saved offset and same command', async () => {
        const s = setup(0)
        expect(await s.check()).toEqual({ status: 'executed' })
        expect(s.reader.readCompletions.mock.calls[0]?.[0]).toEqual({
            userId: 'user',
            parties: ['party'],
            beginExclusive: 0,
        })
        expect(s.writes()).toBe(1)
    })
    it('persists a matched rejection and exposes its reason', async () => {
        const s = setup()
        s.reader.readCompletions.mockResolvedValue(s.completion(7))
        expect(await s.check()).toEqual({
            status: 'failed',
            failureReason: 'permission denied',
        })
    })
    it('does not scan old transactions without an offset', async () => {
        const s = setup(null)
        await expect(s.check()).rejects.toThrow("Can't determine automatically")
        expect(s.reader.readCompletions).not.toHaveBeenCalled()
        expect(s.writes()).toBe(0)
    })
    it('concurrent checks return the CAS winner with one write', async () => {
        const s = setup()
        expect(await Promise.all([s.check(), s.check()])).toEqual([
            { status: 'executed' },
            { status: 'executed' },
        ])
        expect(s.writes()).toBe(1)
    })
    it('an inconclusive lookup stays signed without writing', async () => {
        vi.useFakeTimers()
        try {
            const s = setup()
            s.reader.readCompletions.mockRejectedValue(
                new Error('offset pruned')
            )
            const pending = s.check()
            await vi.runAllTimersAsync()
            expect(await pending).toEqual({ status: 'signed' })
            expect(s.writes()).toBe(0)
        } finally {
            vi.useRealTimers()
        }
    })
})

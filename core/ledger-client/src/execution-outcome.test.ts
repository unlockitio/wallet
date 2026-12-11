// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    captureLedgerEnd,
    completionReaderFromLedgerClient,
    resolveExecutionOutcome,
    COMPLETIONS_ENDPOINT,
    LEDGER_END_ENDPOINT,
    NO_RETRY_OPTIONS,
    type CompletionLookupLogger,
    type LedgerCompletionReader,
} from './execution-outcome.js'
import type { LedgerClient } from './ledger-client.js'

const USER_ID = 'user-1'
const PARTY_ID = 'party::namespace'
const COMMAND_ID = 'cmd-1'

const query = {
    userId: USER_ID,
    partyId: PARTY_ID,
    commandId: COMMAND_ID,
    beginExclusive: 10,
}

const logger = { warn: vi.fn() } as unknown as CompletionLookupLogger & {
    warn: ReturnType<typeof vi.fn>
}

function completion(overrides: Record<string, unknown> = {}) {
    return {
        completionResponse: {
            Completion: {
                value: {
                    userId: USER_ID,
                    actAs: [PARTY_ID],
                    commandId: COMMAND_ID,
                    status: { code: 0 },
                    updateId: 'real-update',
                    offset: 22,
                    ...overrides,
                },
            },
        },
    }
}

function createReader() {
    const readLedgerEnd = vi.fn().mockResolvedValue({ offset: 10 })
    const readCompletions = vi.fn().mockResolvedValue([])
    return {
        reader: { readLedgerEnd, readCompletions } as LedgerCompletionReader,
        readLedgerEnd,
        readCompletions,
    }
}

describe('captureLedgerEnd', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('returns the current ledger end offset', async () => {
        const { reader, readLedgerEnd } = createReader()
        await expect(captureLedgerEnd(reader)).resolves.toBe(10)
        expect(readLedgerEnd).toHaveBeenCalledTimes(1)
    })

    it.each([{ offset: undefined }, { offset: -1 }, { offset: 1.5 }, {}])(
        'fails closed on an unusable ledger end %j',
        async (response) => {
            const { reader, readLedgerEnd } = createReader()
            readLedgerEnd.mockResolvedValue(response)
            await expect(captureLedgerEnd(reader)).rejects.toThrow(
                'Cannot capture ledger end before execution'
            )
        }
    )

    it('propagates a failed ledger-end read instead of guessing an offset', async () => {
        const { reader, readLedgerEnd } = createReader()
        readLedgerEnd.mockRejectedValue(new Error('503 service unavailable'))
        await expect(captureLedgerEnd(reader)).rejects.toThrow('503')
    })
})

describe('resolveExecutionOutcome', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('reports executed for a matched successful completion', async () => {
        const { reader, readCompletions } = createReader()
        readCompletions.mockResolvedValueOnce([completion()])
        await expect(
            resolveExecutionOutcome(reader, query, logger)
        ).resolves.toEqual({
            kind: 'executed',
            updateId: 'real-update',
            completionOffset: 22,
        })
        expect(readCompletions).toHaveBeenCalledTimes(1)
        expect(readCompletions.mock.calls[0]?.[0]).toEqual({
            userId: USER_ID,
            parties: [PARTY_ID],
            beginExclusive: 10,
        })
        expect(readCompletions.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal)
    })

    it('reports a matched non-zero status as a definite rejection', async () => {
        const { reader, readCompletions } = createReader()
        readCompletions.mockResolvedValueOnce([
            completion({
                status: { code: 7, message: 'permission denied' },
                updateId: undefined,
            }),
        ])
        await expect(
            resolveExecutionOutcome(reader, query, logger)
        ).resolves.toEqual({
            kind: 'rejected',
            failureReason: 'permission denied',
        })
    })

    it('describes a rejection without a message by command id and code', async () => {
        const { reader, readCompletions } = createReader()
        readCompletions.mockResolvedValueOnce([
            completion({
                status: { code: 7, message: '' },
                updateId: undefined,
            }),
        ])
        await expect(
            resolveExecutionOutcome(reader, query, logger)
        ).resolves.toEqual({
            kind: 'rejected',
            failureReason: 'Ledger rejected command cmd-1 (code 7)',
        })
    })

    it.each([
        { userId: 'other-user' },
        { actAs: ['other-party'] },
        { commandId: 'other-command', submissionId: COMMAND_ID },
        { status: undefined },
        { updateId: '' },
    ])(
        'does not attribute an unrelated or incomplete completion %j',
        async (other) => {
            vi.useFakeTimers()
            try {
                const { reader, readCompletions } = createReader()
                readCompletions.mockResolvedValue([completion(other)])
                const pending = resolveExecutionOutcome(reader, query, logger)
                const assertion = expect(pending).resolves.toMatchObject({
                    kind: 'inconclusive',
                })
                await vi.advanceTimersByTimeAsync(120_000)
                await assertion
                expect(readCompletions.mock.calls.length).toBeLessThanOrEqual(
                    16
                )
            } finally {
                vi.useRealTimers()
            }
        },
        20_000
    )

    it('advances past unrelated completions to find the command on a later page', async () => {
        const { reader, readCompletions } = createReader()
        readCompletions
            .mockResolvedValueOnce([
                completion({ commandId: 'other-command', offset: 21 }),
            ])
            .mockResolvedValueOnce([completion()])
        await expect(
            resolveExecutionOutcome(reader, query, logger)
        ).resolves.toEqual({
            kind: 'executed',
            updateId: 'real-update',
            completionOffset: 22,
        })
        expect(readCompletions.mock.calls[1]?.[0].beginExclusive).toBe(21)
    })

    it('retries a failed completion page at the same offset and recovers', async () => {
        vi.useFakeTimers()
        try {
            const { reader, readCompletions } = createReader()
            readCompletions
                .mockRejectedValueOnce('503 pekko request timeout')
                .mockRejectedValueOnce(
                    'The server was not able to produce a timely response'
                )
                .mockResolvedValueOnce([completion()])
            const pending = resolveExecutionOutcome(reader, query, logger)
            const assertion = expect(pending).resolves.toEqual({
                kind: 'executed',
                updateId: 'real-update',
                completionOffset: 22,
            })
            await vi.advanceTimersByTimeAsync(10_000)
            await assertion
            expect(readCompletions.mock.calls[0]?.[0].beginExclusive).toBe(10)
            expect(readCompletions.mock.calls[1]?.[0].beginExclusive).toBe(10)
            expect(readCompletions.mock.calls[2]?.[0].beginExclusive).toBe(10)
        } finally {
            vi.useRealTimers()
        }
    })

    it('paces empty completion pages so the cap cannot exhaust instantly', async () => {
        vi.useFakeTimers()
        try {
            const { reader, readCompletions } = createReader()
            readCompletions.mockResolvedValue([])
            const pending = resolveExecutionOutcome(reader, query, logger)
            const assertion = expect(pending).resolves.toMatchObject({
                kind: 'inconclusive',
            })
            await vi.advanceTimersByTimeAsync(1_000)
            expect(readCompletions).toHaveBeenCalledTimes(1)
            await vi.advanceTimersByTimeAsync(120_000)
            await assertion
        } finally {
            vi.useRealTimers()
        }
    })

    it('stays inconclusive when every completion page keeps failing', async () => {
        vi.useFakeTimers()
        try {
            const { reader, readCompletions } = createReader()
            readCompletions.mockRejectedValue('503 service unavailable')
            const pending = resolveExecutionOutcome(reader, query, logger)
            const assertion = expect(pending).resolves.toMatchObject({
                kind: 'inconclusive',
            })
            await vi.advanceTimersByTimeAsync(120_000)
            await assertion
            expect(readCompletions.mock.calls.length).toBeGreaterThan(1)
            expect(readCompletions.mock.calls.length).toBeLessThanOrEqual(16)
            expect(readCompletions.mock.calls[0]?.[1].aborted).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    /**
     * AbortSignal.timeout is not driven by Vitest's fake timers, so these
     * tests replace it with controllers: 60_000 is the overall deadline and
     * 25_000 the per-page cap, which also asserts both budgets explicitly.
     */
    function withTimeoutControllers() {
        const deadline = new AbortController()
        const pages: AbortController[] = []
        const timeout = vi
            .spyOn(AbortSignal, 'timeout')
            .mockImplementation((ms: number) => {
                if (ms === 60_000) return deadline.signal
                expect(ms).toBe(25_000)
                const page = new AbortController()
                pages.push(page)
                return page.signal
            })
        return { deadline, pages, timeout }
    }

    it('caps one hung completion page instead of spending the whole budget', async () => {
        vi.useFakeTimers()
        const { pages, timeout } = withTimeoutControllers()
        try {
            const { reader, readCompletions } = createReader()
            readCompletions
                .mockImplementationOnce(
                    async (_request: unknown, pageSignal: AbortSignal) =>
                        new Promise((_resolve, reject) => {
                            pageSignal.addEventListener(
                                'abort',
                                () => reject(pageSignal.reason),
                                { once: true }
                            )
                        })
                )
                .mockResolvedValueOnce([completion()])
            const pending = resolveExecutionOutcome(reader, query, logger)
            const assertion = expect(pending).resolves.toEqual({
                kind: 'executed',
                updateId: 'real-update',
                completionOffset: 22,
            })
            await vi.advanceTimersByTimeAsync(0)
            pages[0]?.abort(new Error('page timeout'))
            await vi.advanceTimersByTimeAsync(10_000)
            await assertion
            expect(timeout).toHaveBeenCalledWith(60_000)
            expect(timeout).toHaveBeenCalledWith(25_000)
            expect(readCompletions).toHaveBeenCalledTimes(2)
        } finally {
            timeout.mockRestore()
            vi.useRealTimers()
        }
    })

    it('ends promptly when the deadline fires during the retry delay', async () => {
        vi.useFakeTimers()
        const { deadline, timeout } = withTimeoutControllers()
        try {
            const { reader, readCompletions } = createReader()
            readCompletions.mockRejectedValue('503')
            const pending = resolveExecutionOutcome(reader, query, logger)
            const assertion = expect(pending).resolves.toMatchObject({
                kind: 'inconclusive',
            })
            await vi.advanceTimersByTimeAsync(0)
            const callsBefore = readCompletions.mock.calls.length
            deadline.abort(new Error('deadline'))
            await assertion
            expect(readCompletions.mock.calls.length).toBe(callsBefore)
        } finally {
            timeout.mockRestore()
            vi.useRealTimers()
        }
    })

    it('reports inconclusive without reading when the deadline already passed', async () => {
        const { reader, readCompletions } = createReader()
        const timeout = vi
            .spyOn(AbortSignal, 'timeout')
            .mockImplementation(() => AbortSignal.abort(new Error('aborted')))
        try {
            await expect(
                resolveExecutionOutcome(reader, query, logger)
            ).resolves.toMatchObject({ kind: 'inconclusive' })
            expect(readCompletions).not.toHaveBeenCalled()
        } finally {
            timeout.mockRestore()
        }
    })
})

/**
 * The compile-time key-set guard for `LedgerCompletionReader` deliberately
 * lives in `execution-outcome.ts`, not here: this package's tsconfig excludes
 * test files and Vitest transpiles without type-checking, so a type-level
 * assertion in this file would never be verified. What follows are the
 * runtime checks that complement it.
 */
describe('LedgerCompletionReader port', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('is not satisfied by a full ledger client at runtime', () => {
        // The runtime counterpart of the type guard above: the adapter, not
        // the client, is what the lookup receives.
        const client = {
            getWithRetry: vi.fn(),
            postWithRetry: vi.fn(),
        } as unknown as LedgerClient
        const reader = completionReaderFromLedgerClient(client)
        expect(reader).not.toBe(client)
        expect(Object.keys(reader)).not.toContain('postWithRetry')
    })

    it('exposes exactly the two read operations and no submit capability', () => {
        const client = {
            getWithRetry: vi.fn().mockResolvedValue({ offset: 10 }),
            postWithRetry: vi.fn().mockResolvedValue([]),
        } as unknown as LedgerClient
        const reader = completionReaderFromLedgerClient(client)

        expect(Object.keys(reader).sort()).toEqual([
            'readCompletions',
            'readLedgerEnd',
        ])
        // Nothing that could submit, prepare or sign leaks through the port.
        for (const forbidden of [
            'postWithRetry',
            'post',
            'patch',
            'patchWithRetry',
            'signTransaction',
            'getWithRetry',
            'get',
        ]) {
            expect(
                (reader as unknown as Record<string, unknown>)[forbidden]
            ).toBeUndefined()
        }
        expect(Object.isFrozen(reader)).toBe(true)
    })

    it('rejects widening the port after construction', () => {
        const client = {
            getWithRetry: vi.fn(),
            postWithRetry: vi.fn(),
        } as unknown as LedgerClient
        const reader = completionReaderFromLedgerClient(client) as unknown as {
            submit?: unknown
        }
        expect(() => {
            'use strict'
            reader.submit = () => undefined
        }).toThrow(TypeError)
        expect(reader.submit).toBeUndefined()
    })

    it('reads the ledger end through the ledger client', async () => {
        const getWithRetry = vi.fn().mockResolvedValue({ offset: 42 })
        const client = {
            getWithRetry,
            postWithRetry: vi.fn(),
        } as unknown as LedgerClient
        await expect(
            completionReaderFromLedgerClient(client).readLedgerEnd()
        ).resolves.toEqual({ offset: 42 })
        expect(getWithRetry).toHaveBeenCalledWith(LEDGER_END_ENDPOINT)
    })

    it('reads a completion page with no-retry options, caps and the page signal', async () => {
        const postWithRetry = vi.fn().mockResolvedValue([])
        const client = {
            getWithRetry: vi.fn(),
            postWithRetry,
        } as unknown as LedgerClient
        const signal = AbortSignal.timeout(1_000)
        await completionReaderFromLedgerClient(client).readCompletions(
            { userId: USER_ID, parties: [PARTY_ID], beginExclusive: 10 },
            signal
        )
        expect(postWithRetry).toHaveBeenCalledWith(
            COMPLETIONS_ENDPOINT,
            { userId: USER_ID, parties: [PARTY_ID], beginExclusive: 10 },
            NO_RETRY_OPTIONS,
            { query: { limit: '100', stream_idle_timeout_ms: '10000' } },
            { signal }
        )
        // A single attempt, so no call that may have reached the ledger repeats.
        expect(NO_RETRY_OPTIONS).toEqual({
            retries: 1,
            delayMs: 0,
            cantonErrorKeys: [],
        })
    })

    it('keeps the deprecated-but-present completions endpoint', () => {
        // /v2/commands/command-completions exists in both pinned specs, but its
        // GetCompletionsRequest body has no userId field, so switching would
        // drop the server-side user filter this lookup relies on.
        expect(COMPLETIONS_ENDPOINT).toBe('/v2/commands/completions')
    })
})

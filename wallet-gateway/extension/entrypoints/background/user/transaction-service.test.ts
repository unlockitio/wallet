// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LedgerClient } from '@canton-network/core-ledger-client'
import {
    SigningProvider,
    type SigningDriverInterface,
} from '@canton-network/core-signing-lib'
import type {
    Store,
    Transaction,
    Wallet,
} from '@canton-network/core-wallet-store'
import type { Logger } from 'pino'
import { TransactionService } from './transaction-service.js'
import type { ExecuteParams } from './rpc-gen/typings.js'
import { UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME } from '../../../utils/unknown-execution-outcome.js'

const USER_ID = 'user-1'

const wallet: Wallet = {
    primary: true,
    status: 'allocated',
    partyId: 'party::namespace',
    hint: 'party',
    publicKey: 'wallet-public-key',
    namespace: 'namespace',
    networkId: 'network1',
    signingProviderId: SigningProvider.WALLET_KERNEL,
    userId: USER_ID,
    rights: [],
}

const signedTransaction: Transaction = {
    id: 'tx-1',
    commandId: 'cmd-1',
    status: 'signed',
    preparedTransaction: 'prepared-tx',
    preparedTransactionHash: 'tx-hash',
    origin: 'https://dapp.example',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    signedAt: new Date('2026-01-01T00:01:00.000Z'),
}

const executeParams: ExecuteParams = {
    partyId: wallet.partyId,
    transactionId: signedTransaction.id,
}

const logger = {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
} as unknown as Logger

function createStore(transaction: Transaction = signedTransaction) {
    return {
        getTransaction: vi.fn().mockResolvedValue(transaction),
        setTransactionStatus: vi.fn().mockResolvedValue(true),
        setTransactionSigned: vi.fn().mockResolvedValue(undefined),
    } as unknown as Store & {
        getTransaction: ReturnType<typeof vi.fn>
        setTransactionStatus: ReturnType<typeof vi.fn>
    }
}

function createDriver(
    signTransaction: ReturnType<typeof vi.fn>,
    signingProvider: string = SigningProvider.WALLET_KERNEL
) {
    const controller = vi.fn().mockReturnValue({ signTransaction })
    return {
        driver: {
            signingProvider,
            controller,
        } as unknown as SigningDriverInterface,
        controller,
        signTransaction,
    }
}

function createLedgerClient(result: unknown = { updateId: 'update-1' }) {
    const postWithRetry = vi.fn().mockResolvedValue(result)
    const getWithRetry = vi.fn().mockResolvedValue({ offset: 10 })
    return {
        client: { postWithRetry, getWithRetry } as unknown as LedgerClient,
        postWithRetry,
        getWithRetry,
    }
}

describe('TransactionService.execute status gate', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it.each(['pending', 'awaiting-signature', 'executed', 'failed'] as const)(
        'rejects a %s transaction without signing or submitting',
        async (status) => {
            const store = createStore()
            const { driver, signTransaction } = createDriver(vi.fn())
            const { client, postWithRetry } = createLedgerClient()
            const service = new TransactionService(store, logger, driver)

            await expect(
                service.execute(
                    USER_ID,
                    wallet,
                    { ...signedTransaction, status },
                    executeParams,
                    client
                )
            ).rejects.toThrow(
                `Cannot execute a ${status} transaction. Expected status: signed.`
            )

            expect(signTransaction).not.toHaveBeenCalled()
            expect(postWithRetry).not.toHaveBeenCalled()
            expect(store.setTransactionStatus).not.toHaveBeenCalled()
        }
    )
})

describe('TransactionService.execute signature source', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('derives the signature from the signing driver and ignores caller-supplied signature fields', async () => {
        const store = createStore()
        const { driver, controller, signTransaction } = createDriver(
            vi.fn().mockResolvedValue({
                txId: 'signing-tx-1',
                status: 'signed',
                signature: 'driver-signature',
            })
        )
        const { client, postWithRetry } = createLedgerClient()
        const service = new TransactionService(store, logger, driver)

        // An attacker-controlled runtime payload carrying extra fields: the
        // generated ExecuteParams contract does not declare them, and the
        // service must not read them.
        const attackerParams = {
            ...executeParams,
            signature: 'attacker-signature',
            signedBy: 'attacker-namespace',
        } as ExecuteParams

        await service.execute(
            USER_ID,
            wallet,
            signedTransaction,
            attackerParams,
            client
        )

        expect(controller).toHaveBeenCalledWith(USER_ID)
        expect(signTransaction).toHaveBeenCalledWith({
            tx: signedTransaction.preparedTransaction,
            txHash: signedTransaction.preparedTransactionHash,
            keyIdentifier: { publicKey: wallet.publicKey },
        })

        expect(postWithRetry).toHaveBeenCalledTimes(1)
        const submitCall = postWithRetry.mock.calls[0]
        expect(submitCall).toBeDefined()
        const body = submitCall?.[1]
        const partySignature = body?.partySignatures?.signatures?.[0]
        const submitted = partySignature?.signatures?.[0]

        expect(submitted?.signature).toBe('driver-signature')
        expect(submitted?.signedBy).toBe(wallet.namespace)
        expect(submitted?.signature).not.toBe('attacker-signature')
        expect(submitted?.signedBy).not.toBe('attacker-namespace')
        expect(partySignature?.party).toBe(wallet.partyId)

        expect(store.setTransactionStatus).toHaveBeenCalledWith(
            signedTransaction.id,
            'executed',
            { payload: { updateId: 'update-1' } },
            { expectedStatus: 'signed' }
        )
    })
})

describe('TransactionService.execute fail-closed paths', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('refuses an externally signed transaction instead of submitting an unverified signature', async () => {
        const store = createStore()
        const { driver, signTransaction } = createDriver(vi.fn())
        const { client, postWithRetry } = createLedgerClient()
        const service = new TransactionService(store, logger, driver)

        await expect(
            service.execute(
                USER_ID,
                wallet,
                { ...signedTransaction, externalTxId: 'external-tx-1' },
                executeParams,
                client
            )
        ).rejects.toThrow(
            'Cannot execute an externally signed transaction: the extension cannot retrieve external signing results.'
        )

        expect(signTransaction).not.toHaveBeenCalled()
        expect(postWithRetry).not.toHaveBeenCalled()
        expect(store.setTransactionStatus).not.toHaveBeenCalled()
    })

    it.each([
        SigningProvider.PARTICIPANT,
        SigningProvider.FIREBLOCKS,
        'totally-unknown-provider',
    ])('refuses signing provider %s', async (signingProviderId) => {
        const store = createStore()
        const { driver, signTransaction } = createDriver(vi.fn())
        const { client, postWithRetry } = createLedgerClient()
        const service = new TransactionService(store, logger, driver)

        await expect(
            service.execute(
                USER_ID,
                { ...wallet, signingProviderId },
                signedTransaction,
                executeParams,
                client
            )
        ).rejects.toThrow(`Unsupported signing provider: ${signingProviderId}`)

        expect(signTransaction).not.toHaveBeenCalled()
        expect(postWithRetry).not.toHaveBeenCalled()
        expect(store.setTransactionStatus).not.toHaveBeenCalled()
    })

    it('does not submit or mark executed when the driver returns an rpc error', async () => {
        const store = createStore()
        const { driver } = createDriver(
            vi.fn().mockResolvedValue({
                error: 'signing_failed',
                error_description: 'key unavailable',
            })
        )
        const { client, postWithRetry } = createLedgerClient()
        const service = new TransactionService(store, logger, driver)

        await expect(
            service.execute(
                USER_ID,
                wallet,
                signedTransaction,
                executeParams,
                client
            )
        ).rejects.toThrow('Error from signing driver: key unavailable')

        expect(postWithRetry).not.toHaveBeenCalled()
        expect(store.setTransactionStatus).not.toHaveBeenCalled()
    })

    it('does not submit or mark executed when the driver returns no signature', async () => {
        const store = createStore()
        const { driver } = createDriver(
            vi.fn().mockResolvedValue({
                txId: 'signing-tx-1',
                status: 'pending',
            })
        )
        const { client, postWithRetry } = createLedgerClient()
        const service = new TransactionService(store, logger, driver)

        await expect(
            service.execute(
                USER_ID,
                wallet,
                signedTransaction,
                executeParams,
                client
            )
        ).rejects.toThrow('Wallet kernel did not return a signature')

        expect(postWithRetry).not.toHaveBeenCalled()
        expect(store.setTransactionStatus).not.toHaveBeenCalled()
    })
})

describe('TransactionService.execute completion recovery', () => {
    function setup() {
        const store = createStore()
        const { driver, signTransaction } = createDriver(
            vi.fn().mockResolvedValue({ signature: 'driver-signature' })
        )
        const ledger = createLedgerClient()
        const service = new TransactionService(store, logger, driver)
        const execute = () =>
            service.execute(
                USER_ID,
                wallet,
                signedTransaction,
                executeParams,
                ledger.client
            )
        return { store, signTransaction, ...ledger, execute }
    }

    function completion(overrides: Record<string, unknown> = {}) {
        return {
            completionResponse: {
                Completion: {
                    value: {
                        userId: USER_ID,
                        actAs: [wallet.partyId],
                        commandId: signedTransaction.commandId,
                        status: { code: 0 },
                        updateId: 'real-update',
                        offset: 22,
                        ...overrides,
                    },
                },
            },
        }
    }

    it('persists the offset before any submission', async () => {
        const s = setup()
        await s.execute()
        expect(s.store.setTransactionStatus).toHaveBeenCalledWith(
            'tx-1',
            'signed',
            { preSubmitOffset: 10 },
            { expectedStatus: 'signed' }
        )
        expect(
            s.store.setTransactionStatus.mock.invocationCallOrder[0]
        ).toBeLessThan(s.postWithRetry.mock.invocationCallOrder[0]!)
    })

    it('never submits when the ledger end cannot be captured', async () => {
        const s = setup()
        s.getWithRetry.mockRejectedValueOnce(
            new Error('ledger end unavailable')
        )
        await expect(s.execute()).rejects.toThrow('ledger end unavailable')
        expect(s.postWithRetry).not.toHaveBeenCalled()
        expect(s.store.setTransactionStatus).not.toHaveBeenCalled()
    })

    it('never submits when the offset write loses the CAS', async () => {
        const s = setup()
        s.store.setTransactionStatus.mockResolvedValueOnce(false)
        await expect(s.execute()).rejects.toThrow(
            'Execution status conflict for transaction tx-1'
        )
        expect(s.postWithRetry).not.toHaveBeenCalled()
    })

    it('never submits when the offset write itself fails', async () => {
        const s = setup()
        s.store.setTransactionStatus.mockRejectedValueOnce(
            new Error('store unavailable')
        )
        await expect(s.execute()).rejects.toThrow('store unavailable')
        expect(s.postWithRetry).not.toHaveBeenCalled()
    })

    it('keeps the earliest offset on a repeated execute', async () => {
        const stored: Transaction = { ...signedTransaction, preSubmitOffset: 3 }
        const store = createStore(stored)
        const { driver } = createDriver(
            vi.fn().mockResolvedValue({ signature: 'driver-signature' })
        )
        const ledger = createLedgerClient()
        const service = new TransactionService(store, logger, driver)
        await service.execute(
            USER_ID,
            wallet,
            stored,
            executeParams,
            ledger.client
        )
        expect(store.setTransactionStatus).toHaveBeenCalledWith(
            'tx-1',
            'signed',
            { preSubmitOffset: 3 },
            { expectedStatus: 'signed' }
        )
        // The later ledger end must not replace the earlier offset.
        expect(ledger.getWithRetry).not.toHaveBeenCalled()
    })

    it('recovers acceptance after a raw 503 without resubmitting or resigning', async () => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce('503 pekko request timeout')
            .mockResolvedValueOnce([completion()])
        await expect(s.execute()).resolves.toEqual({
            updateId: 'real-update',
            completionOffset: 22,
        })
        expect(s.getWithRetry).toHaveBeenCalledWith('/v2/state/ledger-end')
        expect(s.postWithRetry.mock.calls[1]?.[1]).toEqual({
            userId: USER_ID,
            parties: [wallet.partyId],
            beginExclusive: 10,
        })
        expect(s.postWithRetry.mock.calls[1]?.[4].signal).toBeInstanceOf(
            AbortSignal
        )
        expect(
            s.postWithRetry.mock.calls.filter(
                ([path]) => path === '/v2/interactive-submission/executeAndWait'
            )
        ).toHaveLength(1)
        expect(s.signTransaction).toHaveBeenCalledTimes(1)
        expect(s.store.setTransactionStatus).toHaveBeenCalledWith(
            'tx-1',
            'executed',
            { payload: { updateId: 'real-update', completionOffset: 22 } },
            { expectedStatus: 'signed' }
        )
    })

    it('finds a completion already recorded between capture and the submit error', async () => {
        const s = setup()
        const recorded = [completion()]
        s.postWithRetry
            .mockImplementationOnce(async () => {
                throw new Error('timeout after acceptance')
            })
            .mockResolvedValueOnce(recorded)
        await expect(s.execute()).resolves.toEqual({
            updateId: 'real-update',
            completionOffset: 22,
        })
        expect(s.postWithRetry.mock.calls[1]?.[1].beginExclusive).toBe(10)
        expect(s.getWithRetry.mock.invocationCallOrder[0]).toBeLessThan(
            s.postWithRetry.mock.invocationCallOrder[0]!
        )
    })

    it('persists a real matched rejection as failed', async () => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce(new Error('503'))
            .mockResolvedValueOnce([
                completion({
                    status: { code: 7, message: 'permission denied' },
                    updateId: undefined,
                }),
            ])
        await expect(s.execute()).rejects.toThrow('permission denied')
        expect(s.store.setTransactionStatus).toHaveBeenCalledWith(
            'tx-1',
            'failed',
            { failureReason: 'permission denied' },
            { expectedStatus: 'signed' }
        )
    })

    it('does not give a definite rejection the unknown-outcome name', async () => {
        // A real failure must not borrow the unknown-outcome signal, or the
        // UI would soften it into "signed, outcome not confirmed yet".
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce(new Error('503'))
            .mockResolvedValueOnce([
                completion({
                    status: { code: 7, message: 'permission denied' },
                    updateId: undefined,
                }),
            ])
        const error = await s.execute().then(
            () => {
                throw new Error('execute resolved unexpectedly')
            },
            (rejection: unknown) => rejection
        )

        expect(error).toBeInstanceOf(Error)
        expect((error as Error).name).toBe('LedgerExecutionRejectedError')
        expect((error as Error).name).not.toBe(
            UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME
        )
        expect((error as Error).message).not.toContain(
            'Execution outcome unknown'
        )
    })

    it.each([
        { userId: 'other-user' },
        { actAs: ['other-party'] },
        {
            commandId: 'other-command',
            submissionId: signedTransaction.commandId,
        },
        { status: undefined },
        { updateId: '' },
    ])(
        'does not attribute an unrelated or incomplete completion %j',
        async (other) => {
            const s = setup()
            s.postWithRetry
                .mockRejectedValueOnce('503')
                .mockResolvedValue([completion(other)])
            await expect(s.execute()).rejects.toThrow(
                'Execution outcome unknown for command cmd-1'
            )
            expect(
                s.store.setTransactionStatus
            ).toHaveBeenCalledExactlyOnceWith(
                'tx-1',
                'signed',
                { preSubmitOffset: 10 },
                { expectedStatus: 'signed' }
            )
            expect(s.postWithRetry.mock.calls.length).toBeLessThanOrEqual(17)
            expect(s.postWithRetry.mock.calls[1]?.[4].signal.aborted).toBe(true)
        },
        20_000
    )

    it('advances past unrelated completions to find the command on a later page', async () => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce('503')
            .mockResolvedValueOnce([
                completion({ commandId: 'other-command', offset: 21 }),
            ])
            .mockResolvedValueOnce([completion()])
        await expect(s.execute()).resolves.toEqual({
            updateId: 'real-update',
            completionOffset: 22,
        })
        expect(s.postWithRetry.mock.calls[2]?.[1].beginExclusive).toBe(21)
    })

    it('paces empty completion pages so the cap cannot exhaust instantly', async () => {
        vi.useFakeTimers()
        try {
            const s = setup()
            s.postWithRetry.mockRejectedValueOnce('503').mockResolvedValue([])
            const pending = s.execute()
            const assertion = expect(pending).rejects.toThrow(
                'Execution outcome unknown for command cmd-1'
            )
            await vi.advanceTimersByTimeAsync(1_000)
            // One page read, then waiting: no burn-through inside a second.
            expect(s.postWithRetry).toHaveBeenCalledTimes(2)
            await vi.advanceTimersByTimeAsync(120_000)
            await assertion
            expect(s.postWithRetry.mock.calls[1]?.[4].signal.aborted).toBe(true)
            expect(
                s.store.setTransactionStatus
            ).toHaveBeenCalledExactlyOnceWith(
                'tx-1',
                'signed',
                { preSubmitOffset: 10 },
                { expectedStatus: 'signed' }
            )
        } finally {
            vi.useRealTimers()
        }
    })

    it('retries a failed completion page and recovers the real outcome', async () => {
        vi.useFakeTimers()
        try {
            const s = setup()
            s.postWithRetry
                .mockRejectedValueOnce('503 pekko request timeout')
                .mockRejectedValueOnce(
                    'The server was not able to produce a timely response'
                )
                .mockResolvedValueOnce([completion()])
            const pending = s.execute()
            const assertion = expect(pending).resolves.toEqual({
                updateId: 'real-update',
                completionOffset: 22,
            })
            await vi.advanceTimersByTimeAsync(10_000)
            await assertion
            // Submit once; the failed page is retried at the same offset.
            expect(
                s.postWithRetry.mock.calls.filter(
                    ([path]) =>
                        path === '/v2/interactive-submission/executeAndWait'
                )
            ).toHaveLength(1)
            expect(s.signTransaction).toHaveBeenCalledTimes(1)
            expect(s.postWithRetry.mock.calls[1]?.[1].beginExclusive).toBe(10)
            expect(s.postWithRetry.mock.calls[2]?.[1].beginExclusive).toBe(10)
            expect(s.store.setTransactionStatus).toHaveBeenCalledWith(
                'tx-1',
                'executed',
                { payload: { updateId: 'real-update', completionOffset: 22 } },
                { expectedStatus: 'signed' }
            )
        } finally {
            vi.useRealTimers()
        }
    })

    it('stays signed and unknown when every completion page keeps failing', async () => {
        vi.useFakeTimers()
        try {
            const s = setup()
            s.postWithRetry.mockRejectedValue('503 service unavailable')
            const pending = s.execute()
            // The name, not only the message: it is what the UI branches on
            // after the background/UI boundary rebuilds the error, so a throw
            // site that lost the dedicated class must fail here.
            const assertion = expect(pending).rejects.toMatchObject({
                name: UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME,
                message: 'Execution outcome unknown for command cmd-1',
            })
            await vi.advanceTimersByTimeAsync(120_000)
            await assertion
            const pages = s.postWithRetry.mock.calls.filter(
                ([path]) => path === '/v2/commands/completions'
            )
            expect(pages.length).toBeGreaterThan(1)
            expect(pages.length).toBeLessThanOrEqual(16)
            expect(s.postWithRetry.mock.calls[1]?.[4].signal.aborted).toBe(true)
            expect(
                s.store.setTransactionStatus
            ).toHaveBeenCalledExactlyOnceWith(
                'tx-1',
                'signed',
                { preSubmitOffset: 10 },
                { expectedStatus: 'signed' }
            )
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
            const s = setup()
            s.postWithRetry
                .mockRejectedValueOnce('503')
                .mockImplementationOnce(
                    async (...args) =>
                        new Promise((_resolve, reject) => {
                            const pageSignal = args[4].signal as AbortSignal
                            pageSignal.addEventListener(
                                'abort',
                                () => reject(pageSignal.reason),
                                { once: true }
                            )
                        })
                )
                .mockResolvedValueOnce([completion()])
            const pending = s.execute()
            const assertion = expect(pending).resolves.toEqual({
                updateId: 'real-update',
                completionOffset: 22,
            })
            await vi.advanceTimersByTimeAsync(0)
            // The hung page hits its own cap; the lookup continues.
            pages[0]?.abort(new Error('page timeout'))
            await vi.advanceTimersByTimeAsync(10_000)
            await assertion
            expect(timeout).toHaveBeenCalledWith(60_000)
            expect(timeout).toHaveBeenCalledWith(25_000)
            expect(
                s.postWithRetry.mock.calls.filter(
                    ([path]) => path === '/v2/commands/completions'
                ).length
            ).toBe(2)
        } finally {
            timeout.mockRestore()
            vi.useRealTimers()
        }
    })

    it('ends promptly when the deadline fires during the retry delay', async () => {
        vi.useFakeTimers()
        const { deadline, timeout } = withTimeoutControllers()
        try {
            const s = setup()
            s.postWithRetry.mockRejectedValue('503')
            const pending = s.execute()
            const assertion = expect(pending).rejects.toThrow(
                'Execution outcome unknown for command cmd-1'
            )
            await vi.advanceTimersByTimeAsync(0)
            const callsBefore = s.postWithRetry.mock.calls.length
            // Abort mid-delay: the wait ends at once, with no further read.
            deadline.abort(new Error('deadline'))
            await assertion
            expect(s.postWithRetry.mock.calls.length).toBe(callsBefore)
            expect(
                s.store.setTransactionStatus
            ).toHaveBeenCalledExactlyOnceWith(
                'tx-1',
                'signed',
                { preSubmitOffset: 10 },
                { expectedStatus: 'signed' }
            )
        } finally {
            timeout.mockRestore()
            vi.useRealTimers()
        }
    })

    it('caps completion reads when pages keep arriving, leaving signed', async () => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce('503')
            .mockResolvedValue([completion({ commandId: 'other-command' })])
        await expect(s.execute()).rejects.toMatchObject({
            name: UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME,
            message: 'Execution outcome unknown for command cmd-1',
        })
        expect(s.postWithRetry).toHaveBeenCalledTimes(17)
        expect(s.postWithRetry.mock.calls[1]?.[4].signal.aborted).toBe(true)
        expect(s.store.setTransactionStatus).toHaveBeenCalledExactlyOnceWith(
            'tx-1',
            'signed',
            { preSubmitOffset: 10 },
            { expectedStatus: 'signed' }
        )
    })

    it('submits once with explicit no-retry options', async () => {
        const s = setup()
        await s.execute()
        expect(s.postWithRetry.mock.calls[0]?.[0]).toBe(
            '/v2/interactive-submission/executeAndWait'
        )
        expect(s.postWithRetry.mock.calls[0]?.[2]).toEqual({
            retries: 1,
            delayMs: 0,
            cantonErrorKeys: [],
        })
    })

    it.each([
        'SUBMISSION_ALREADY_IN_FLIGHT',
        'SEQUENCER_REQUEST_FAILED',
        'LOCAL_VERDICT_TIMEOUT',
    ])('reconciles a %s error without a second submission', async (key) => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce(new Error(`${key}(1,abc): rejected`))
            .mockResolvedValueOnce([completion()])
        await expect(s.execute()).resolves.toEqual({
            updateId: 'real-update',
            completionOffset: 22,
        })
        expect(
            s.postWithRetry.mock.calls.filter(
                ([path]) => path === '/v2/interactive-submission/executeAndWait'
            )
        ).toHaveLength(1)
        expect(s.signTransaction).toHaveBeenCalledTimes(1)
    })

    it('reports a conflict when the rejection CAS is lost', async () => {
        const s = setup()
        s.postWithRetry.mockRejectedValueOnce('503').mockResolvedValueOnce([
            completion({
                status: { code: 7, message: 'permission denied' },
                updateId: undefined,
            }),
        ])
        s.store.setTransactionStatus
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false)
        await expect(s.execute()).rejects.toThrow(
            'Execution status conflict for transaction tx-1'
        )
    })

    it('surfaces a store failure while persisting a rejection', async () => {
        const s = setup()
        s.postWithRetry.mockRejectedValueOnce('503').mockResolvedValueOnce([
            completion({
                status: { code: 7, message: 'permission denied' },
                updateId: undefined,
            }),
        ])
        s.store.setTransactionStatus
            .mockResolvedValueOnce(true)
            .mockRejectedValueOnce(new Error('store unavailable'))
        await expect(s.execute()).rejects.toThrow('store unavailable')
        expect(s.store.setTransactionStatus).toHaveBeenCalledTimes(2)
    })

    it('cancels a pending completion request at the genuine deadline', async () => {
        const s = setup()
        const deadline = new AbortController()
        const timeout = vi
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValue(deadline.signal)
        try {
            s.postWithRetry
                .mockRejectedValueOnce('503')
                .mockImplementationOnce(async (...args) => {
                    const signal = args[4].signal as AbortSignal
                    return new Promise((_resolve, reject) => {
                        signal.addEventListener(
                            'abort',
                            () => reject(signal.reason),
                            { once: true }
                        )
                        deadline.abort(new Error('deadline'))
                    })
                })
            await expect(s.execute()).rejects.toThrow(
                'Execution outcome unknown for command cmd-1'
            )
            expect(timeout).toHaveBeenCalledWith(60_000)
            expect(s.postWithRetry.mock.calls[1]?.[4].signal.aborted).toBe(true)
            expect(s.postWithRetry).toHaveBeenCalledTimes(2)
            expect(
                s.store.setTransactionStatus
            ).toHaveBeenCalledExactlyOnceWith(
                'tx-1',
                'signed',
                { preSubmitOffset: 10 },
                { expectedStatus: 'signed' }
            )
        } finally {
            timeout.mockRestore()
        }
    })

    it('does not submit when ledger-end capture fails', async () => {
        const s = setup()
        s.getWithRetry.mockRejectedValueOnce(new Error('ledger unavailable'))
        await expect(s.execute()).rejects.toThrow('ledger unavailable')
        expect(s.postWithRetry).not.toHaveBeenCalled()
    })

    it.each([undefined, -1, NaN])(
        'does not submit with invalid ledger offset %s',
        async (offset) => {
            const s = setup()
            s.getWithRetry.mockResolvedValueOnce({ offset })
            await expect(s.execute()).rejects.toThrow(
                'Cannot capture ledger end'
            )
            expect(s.postWithRetry).not.toHaveBeenCalled()
        }
    )

    it('treats a lost executed CAS as idempotent when already executed', async () => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce('503')
            .mockResolvedValueOnce([completion()])
        s.store.setTransactionStatus
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false)
        s.store.getTransaction.mockResolvedValueOnce({
            ...signedTransaction,
            status: 'executed',
        })
        await expect(s.execute()).resolves.toEqual({
            updateId: 'real-update',
            completionOffset: 22,
        })
    })

    it('reports a specific conflict for a lost CAS in another state', async () => {
        const s = setup()
        s.postWithRetry
            .mockRejectedValueOnce('503')
            .mockResolvedValueOnce([completion()])
        s.store.setTransactionStatus
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false)
        s.store.getTransaction.mockResolvedValueOnce({
            ...signedTransaction,
            status: 'failed',
        })
        await expect(s.execute()).rejects.toThrow(
            'Execution status conflict for transaction tx-1'
        )
    })
})

describe('TransactionService.execute sequential re-execution', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    /**
     * Drives the real store transition: the first execute persists 'executed'
     * via setTransactionStatus, and the caller reloads from that same store
     * before the second attempt. This covers sequential re-execution only; it
     * makes no claim about concurrent callers, which would require a
     * compare-and-set in the store and is tracked as separate debt.
     */
    it('rejects a reloaded transaction after the first execute persisted executed, without a second submission', async () => {
        const stored: Transaction = { ...signedTransaction }
        const statefulStore = {
            getTransaction: vi.fn(async () => stored),
            setTransactionStatus: vi.fn(
                async (
                    _id: string,
                    status: Transaction['status'],
                    patch?: { payload?: unknown }
                ) => {
                    stored.status = status
                    if (patch && 'payload' in patch) {
                        stored.payload = patch.payload
                    }
                    return true
                }
            ),
            setTransactionSigned: vi.fn().mockResolvedValue(undefined),
        }
        const store = statefulStore as unknown as Store & typeof statefulStore

        const { driver } = createDriver(
            vi.fn().mockResolvedValue({
                txId: 'signing-tx-1',
                status: 'signed',
                signature: 'driver-signature',
            })
        )
        const { client, postWithRetry } = createLedgerClient()
        const service = new TransactionService(store, logger, driver)

        const first = await store.getTransaction(signedTransaction.id)
        await service.execute(
            USER_ID,
            wallet,
            first as Transaction,
            executeParams,
            client
        )

        expect(postWithRetry).toHaveBeenCalledTimes(1)
        expect(store.setTransactionStatus).toHaveBeenCalledWith(
            signedTransaction.id,
            'executed',
            { payload: { updateId: 'update-1' } },
            { expectedStatus: 'signed' }
        )
        // The store itself now reports the executed status.
        expect(stored.status).toBe('executed')

        const reloaded = await store.getTransaction(signedTransaction.id)
        await expect(
            service.execute(
                USER_ID,
                wallet,
                reloaded as Transaction,
                executeParams,
                client
            )
        ).rejects.toThrow(
            'Cannot execute a executed transaction. Expected status: signed.'
        )

        expect(postWithRetry).toHaveBeenCalledTimes(1)
    })
})

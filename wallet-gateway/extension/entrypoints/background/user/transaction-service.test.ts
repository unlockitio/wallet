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
        setTransactionStatus: vi.fn().mockResolvedValue(undefined),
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
    return {
        client: { postWithRetry } as unknown as LedgerClient,
        postWithRetry,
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
            { payload: { updateId: 'update-1' } }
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
            { payload: { updateId: 'update-1' } }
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

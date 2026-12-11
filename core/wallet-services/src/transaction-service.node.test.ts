// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pino } from 'pino'
import { sink } from 'pino-test'
import type { Logger } from 'pino'
import type { LedgerClient } from '@canton-network/core-ledger-client'
import type { AuthContext } from '@canton-network/core-wallet-auth'
import type {
    Network,
    Store,
    Transaction,
    Wallet,
} from '@canton-network/core-wallet-store'
import {
    SigningProvider,
    type SigningDriverInterface,
} from '@canton-network/core-signing-lib'
import type { Notifier } from './types.js'
import { TransactionService } from './transaction-service.js'

const authContext: AuthContext = {
    userId: 'user-1',
    accessToken: 'access-token-1',
}

const authContextWithEmail: AuthContext = {
    ...authContext,
    email: 'user@example.com',
}

const wallet: Wallet = {
    primary: true,
    partyId: 'party::namespace',
    status: 'allocated',
    hint: 'party',
    signingProviderId: SigningProvider.WALLET_KERNEL,
    publicKey: 'wallet-public-key',
    namespace: 'namespace',
    userId: 'user-1',
    networkId: 'network1',
    rights: [],
}

const pendingTransaction: Transaction = {
    id: 'tx-1',
    commandId: 'cmd-1',
    status: 'pending',
    preparedTransaction: 'prepared-tx',
    preparedTransactionHash: 'tx-hash',
    origin: 'https://dapp.example',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
}

const awaitingTransaction: Transaction = {
    ...pendingTransaction,
    status: 'awaiting-signature',
    externalTxId: 'external-tx-1',
}

const signedWithExternal: Transaction = {
    ...pendingTransaction,
    status: 'signed',
    externalTxId: 'external-tx-1',
    signedAt: new Date('2026-01-01T00:00:00.000Z'),
}

const signedTransaction: Transaction = {
    ...pendingTransaction,
    status: 'signed',
    signedAt: new Date('2026-01-01T00:01:00.000Z'),
}

const executedTransaction: Transaction = {
    ...pendingTransaction,
    status: 'executed',
}

const signParams = {
    transactionId: pendingTransaction.id,
    partyId: wallet.partyId,
}

const executeParams = {
    transactionId: pendingTransaction.id,
    partyId: wallet.partyId,
}

const postWithRetry = vi.fn().mockResolvedValue({ updateId: 'ledger-update-1' })
const ledgerClient = {
    postWithRetry,
    getSynchronizerId: vi.fn(),
} as unknown as LedgerClient

const network: Network = {
    id: 'network1',
    name: 'testnet',
    synchronizerId: 'sync::fingerprint',
    description: 'Test',
    identityProviderId: 'idp1',
    ledgerApi: { baseUrl: 'http://ledger.test' },
    auth: {
        method: 'authorization_code',
        clientId: 'cid',
        scope: 'scope',
        audience: 'aud',
    },
}

function walletWithProvider(signingProviderId: SigningProvider): Wallet {
    return { ...wallet, signingProviderId }
}

/** Ledger-end read the submission path performs before posting. */
function ledgerEndReader(offset = 10) {
    return vi.fn().mockResolvedValue({ offset })
}

/** A ledger end the submission path must refuse to proceed on. */
function unusableLedgerEndReader() {
    return vi.fn().mockResolvedValue({})
}

/** One completion page entry for the command under test. */
function completion(overrides: Record<string, unknown> = {}) {
    return {
        completionResponse: {
            Completion: {
                value: {
                    userId: authContext.userId,
                    actAs: [wallet.partyId],
                    commandId: pendingTransaction.commandId,
                    status: { code: 0 },
                    updateId: 'completion-update-1',
                    offset: 22,
                    ...overrides,
                },
            },
        },
    }
}

function createDriver(options: {
    signTransaction?: ReturnType<typeof vi.fn>
    getTransaction?: ReturnType<typeof vi.fn>
}): SigningDriverInterface {
    return {
        controller: vi.fn().mockReturnValue({
            signTransaction:
                options.signTransaction ??
                vi.fn().mockResolvedValue({ signature: 'driver-signature' }),
            getTransaction:
                options.getTransaction ?? vi.fn().mockResolvedValue({}),
        }),
    } as unknown as SigningDriverInterface
}

function createStore(
    transaction: Transaction | undefined = pendingTransaction,
    ...subsequent: Array<Transaction | undefined>
): Store & {
    getTransaction: ReturnType<typeof vi.fn>
    setTransactionSigned: ReturnType<typeof vi.fn>
    setTransactionStatus: ReturnType<typeof vi.fn>
} {
    const getTransaction = vi.fn().mockResolvedValue(transaction)
    for (const tx of subsequent) {
        getTransaction.mockResolvedValueOnce(tx)
    }
    if (subsequent.length > 0) {
        getTransaction.mockReset()
        getTransaction.mockResolvedValue(subsequent[subsequent.length - 1])
        getTransaction.mockResolvedValueOnce(transaction)
        for (const tx of subsequent) {
            getTransaction.mockResolvedValueOnce(tx)
        }
    }
    return {
        getTransaction,
        setTransactionSigned: vi.fn().mockResolvedValue(true),
        setTransactionStatus: vi.fn().mockResolvedValue(true),
    } as unknown as Store & {
        getTransaction: ReturnType<typeof vi.fn>
        setTransactionSigned: ReturnType<typeof vi.fn>
        setTransactionStatus: ReturnType<typeof vi.fn>
    }
}

function createService(
    store: Store,
    drivers: Partial<Record<SigningProvider, SigningDriverInterface>>,
    notifier: Notifier,
    logger: Logger
) {
    return new TransactionService(
        store,
        logger,
        drivers,
        notifier,
        'HASHING_SCHEME_VERSION_V3'
    )
}

vi.stubGlobal('crypto', {
    randomUUID: vi.fn().mockReturnValue('internal-tx-uuid'),
})

describe('TransactionService', () => {
    let logger: Logger
    let notifier: Notifier
    let emit: ReturnType<typeof vi.fn>

    beforeEach(() => {
        logger = pino({ level: 'silent' }, sink())
        emit = vi.fn()
        notifier = { emit } as unknown as Notifier
    })

    describe('sign', () => {
        describe('participant', () => {
            it('returns a signed result and persists signed status', async () => {
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.PARTICIPANT]: createDriver({
                            signTransaction: vi.fn().mockResolvedValue({
                                status: 'signed',
                                signature: 'none',
                                signedBy: 'namespace',
                            }),
                        }),
                    },
                    notifier,
                    logger
                )
                const participantWallet = walletWithProvider(
                    SigningProvider.PARTICIPANT
                )

                const result = await service.sign(
                    authContext,
                    participantWallet,
                    signParams
                )

                expect(result).toEqual({
                    status: 'signed',
                    signature: 'none',
                    signedBy: wallet.namespace,
                    partyId: wallet.partyId,
                })
                expect(store.getTransaction).toHaveBeenCalledWith(
                    pendingTransaction.id
                )
                expect(store.setTransactionSigned).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    expect.any(Date),
                    undefined,
                    { expectedStatus: 'pending' }
                )
                expect(emit).toHaveBeenCalledWith(
                    'txChanged',
                    expect.objectContaining({
                        id: pendingTransaction.id,
                        status: 'signed',
                        payload: {
                            signature: 'none',
                            signedBy: wallet.namespace,
                            party: wallet.partyId,
                        },
                    })
                )
            })
        })

        describe('wallet-kernel', () => {
            it('signs the transaction and persists the signed state', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    signature: 'kernel-signature',
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.WALLET_KERNEL]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContext,
                    wallet,
                    signParams
                )

                expect(signTransaction).toHaveBeenCalledWith({
                    tx: pendingTransaction.preparedTransaction,
                    txHash: pendingTransaction.preparedTransactionHash,
                    keyIdentifier: { publicKey: wallet.publicKey },
                })
                expect(store.setTransactionSigned).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    expect.any(Date),
                    undefined,
                    { expectedStatus: 'pending' }
                )
                expect(emit).toHaveBeenCalledWith(
                    'txChanged',
                    expect.objectContaining({
                        id: pendingTransaction.id,
                        status: 'signed',
                        payload: {
                            signature: 'kernel-signature',
                            signedBy: wallet.namespace,
                            party: wallet.partyId,
                        },
                    })
                )
                expect(result).toEqual({
                    status: 'signed',
                    signature: 'kernel-signature',
                    signedBy: wallet.namespace,
                    partyId: wallet.partyId,
                })
            })

            it('throws when the wallet-kernel driver is missing', async () => {
                const service = createService(
                    createStore(),
                    {},
                    notifier,
                    logger
                )

                await expect(
                    service.sign(authContext, wallet, signParams)
                ).rejects.toThrow('No driver found for wallet-kernel')
            })

            it('throws when the transaction does not exist', async () => {
                const store = createStore()
                store.getTransaction.mockResolvedValue(undefined)
                const service = createService(
                    store,
                    {
                        [SigningProvider.WALLET_KERNEL]: createDriver({}),
                    },
                    notifier,
                    logger
                )

                await expect(
                    service.sign(authContext, wallet, signParams)
                ).rejects.toThrow('Transaction not found with id: tx-1')
            })

            it('throws when the driver returns an RPC error', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    error: 'access_denied',
                    error_description: 'Signing rejected',
                })
                const service = createService(
                    createStore(),
                    {
                        [SigningProvider.WALLET_KERNEL]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                await expect(
                    service.sign(authContext, wallet, signParams)
                ).rejects.toThrow('Error from signing driver: Signing rejected')
            })
        })

        describe('blockdaemon', () => {
            const blockdaemonWallet = walletWithProvider(
                SigningProvider.BLOCKDAEMON
            )

            it('throws when email is missing from auth context', async () => {
                const service = createService(
                    createStore(),
                    {
                        [SigningProvider.BLOCKDAEMON]: createDriver({}),
                    },
                    notifier,
                    logger
                )

                await expect(
                    service.sign(authContext, blockdaemonWallet, signParams)
                ).rejects.toThrow(
                    'Email is required for Blockdaemon wallet allocation'
                )
            })

            it('starts signing when there is no external transaction id yet', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'pending',
                    txId: 'external-tx-1',
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.BLOCKDAEMON]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContextWithEmail,
                    blockdaemonWallet,
                    signParams
                )

                expect(signTransaction).toHaveBeenCalledWith(
                    expect.objectContaining({
                        tx: pendingTransaction.preparedTransaction,
                        internalTxId: expect.any(String),
                    })
                )
                expect(store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'awaiting-signature',
                    { externalTxId: 'external-tx-1' },
                    { expectedStatus: 'pending' }
                )
                expect(result).toEqual({
                    status: 'pending',
                    externalTxId: 'external-tx-1',
                    partyId: wallet.partyId,
                })
            })

            it('polls the provider and persists signed status', async () => {
                const getTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    txId: 'external-tx-1',
                    signature: 'bd-signature',
                })
                const store = createStore(awaitingTransaction)
                const service = createService(
                    store,
                    {
                        [SigningProvider.BLOCKDAEMON]: createDriver({
                            getTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.refreshTransaction(
                    authContextWithEmail,
                    blockdaemonWallet,
                    pendingTransaction.id
                )

                expect(getTransaction).toHaveBeenCalledWith({
                    userId: authContextWithEmail.email,
                    txId: 'external-tx-1',
                })

                expect(store.setTransactionSigned).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    expect.any(Date),
                    'external-tx-1',
                    { expectedStatus: 'awaiting-signature' }
                )
                expect(result).toMatchObject({
                    status: 'signed',
                    externalTxId: 'external-tx-1',
                })
            })
        })

        describe('fireblocks', () => {
            it('returns a base64 signature when signing completes', async () => {
                const signature = Buffer.from('fireblocks-signature').toString(
                    'base64'
                )
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    txId: 'fb-tx-1',
                    signature,
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.FIREBLOCKS]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContext,
                    walletWithProvider(SigningProvider.FIREBLOCKS),
                    signParams
                )

                expect(signTransaction).toHaveBeenCalledWith(
                    expect.objectContaining({
                        userId: authContext.userId,
                        txHash: 'tx-hash',
                    })
                )
                expect(result).toMatchObject({
                    status: 'signed',
                    signature,
                    externalTxId: 'fb-tx-1',
                })
            })
        })

        describe('dfns', () => {
            it('returns the driver signature when signing completes', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    txId: 'dfns-tx-1',
                    signature: 'dfns-signature',
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.DFNS]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContext,
                    walletWithProvider(SigningProvider.DFNS),
                    signParams
                )

                expect(result).toEqual({
                    status: 'signed',
                    signature: 'dfns-signature',
                    signedBy: wallet.namespace,
                    partyId: wallet.partyId,
                    externalTxId: 'dfns-tx-1',
                })
            })
        })

        describe('securosys', () => {
            it('starts signing and persists the TSB request id when signing is pending', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'pending',
                    txId: 'tsb-request-1',
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.SECUROSYS]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContext,
                    walletWithProvider(SigningProvider.SECUROSYS),
                    signParams
                )

                expect(signTransaction).toHaveBeenCalledWith({
                    tx: pendingTransaction.preparedTransaction,
                    txHash: pendingTransaction.preparedTransactionHash,
                    keyIdentifier: {
                        id: wallet.publicKey,
                        publicKey: wallet.publicKey,
                    },
                })
                expect(store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'awaiting-signature',
                    { externalTxId: 'tsb-request-1' },
                    { expectedStatus: 'pending' }
                )
                expect(result).toEqual({
                    status: 'pending',
                    externalTxId: 'tsb-request-1',
                    partyId: wallet.partyId,
                })
            })
        })

        describe('bitgo', () => {
            it('returns the driver signature when signing completes', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    txId: 'bitgo-tx-1',
                    signature: 'bitgo-signature',
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContext,
                    walletWithProvider(SigningProvider.BITGO),
                    signParams
                )

                expect(result).toEqual({
                    status: 'signed',
                    signature: 'bitgo-signature',
                    signedBy: wallet.namespace,
                    partyId: wallet.partyId,
                    externalTxId: 'bitgo-tx-1',
                })
            })

            it('returns pending status when signing is in progress', async () => {
                const signTransaction = vi.fn().mockResolvedValue({
                    status: 'pending',
                    txId: 'bitgo-tx-1',
                })
                const store = createStore()
                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            signTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.sign(
                    authContext,
                    walletWithProvider(SigningProvider.BITGO),
                    signParams
                )

                expect(result).toEqual({
                    status: 'pending',
                    externalTxId: 'bitgo-tx-1',
                    partyId: wallet.partyId,
                })
                expect(store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'awaiting-signature',
                    { externalTxId: 'bitgo-tx-1' },
                    { expectedStatus: 'pending' }
                )
            })

            it('polls getTransaction when externalTxId is already set', async () => {
                const getTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    txId: 'bitgo-tx-1',
                    signature: 'bitgo-signature',
                })
                const store = createStore({
                    ...awaitingTransaction,
                    externalTxId: 'bitgo-tx-1',
                })
                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            getTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.refreshTransaction(
                    authContext,
                    walletWithProvider(SigningProvider.BITGO),
                    'bitgo-tx-1'
                )

                expect(getTransaction).toHaveBeenCalledWith(
                    expect.objectContaining({ txId: 'bitgo-tx-1' })
                )

                expect(result).toEqual({
                    status: 'signed',
                    externalTxId: 'bitgo-tx-1',
                })
            })

            it('throws when BitGo signing driver is not available', async () => {
                const service = createService(
                    createStore(),
                    {},
                    notifier,
                    logger
                )
                await expect(
                    service.sign(
                        authContext,
                        walletWithProvider(SigningProvider.BITGO),
                        signParams
                    )
                ).rejects.toThrow('No driver found for bitgo')
            })

            it('does not emit when concurrent polling service already moved the transaction on', async () => {
                const getTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    txId: 'external-tx-id',
                    signature: 'sig',
                })

                const store = createStore(
                    awaitingTransaction,
                    executedTransaction
                )
                store.setTransactionSigned.mockResolvedValue(false)

                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            getTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const result = await service.refreshTransaction(
                    authContext,
                    walletWithProvider(SigningProvider.BITGO),
                    pendingTransaction.id
                )

                expect(result).toEqual({ status: 'executed' })
                expect(emit).not.toHaveBeenCalled()
            })

            it('records failed with a failureReason when the ledger really rejected the submission', async () => {
                const getTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    signature: 'sig',
                })

                // The submit call fails, and the ledger's own completion says
                // the command was rejected: that is a definite failure.
                const postWithRetry = vi
                    .fn()
                    .mockRejectedValueOnce(
                        new Error('INVALID_ARGUMENT: bad signature')
                    )
                    .mockResolvedValueOnce([
                        completion({
                            status: {
                                code: 3,
                                message: 'INVALID_ARGUMENT: bad signature',
                            },
                            updateId: undefined,
                        }),
                    ])
                const store = createStore(signedWithExternal)

                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            getTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                await expect(
                    service.execute(
                        authContext.userId,
                        walletWithProvider(SigningProvider.BITGO),
                        signedWithExternal,
                        executeParams,
                        {
                            postWithRetry,
                            getWithRetry: ledgerEndReader(),
                        } as unknown as LedgerClient,
                        authContext,
                        network
                    )
                ).rejects.toThrow(/INVALID_ARGUMENT/)

                expect(store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'failed',
                    { failureReason: 'INVALID_ARGUMENT: bad signature' },
                    { expectedStatus: 'signed' }
                )
            })
        })

        it.each([
            {
                name: 'participant',
                provider: SigningProvider.PARTICIPANT,
                auth: authContext,
            },
            {
                name: 'wallet-kernel',
                provider: SigningProvider.WALLET_KERNEL,
                auth: authContext,
            },
            {
                name: 'blockdaemon',
                provider: SigningProvider.BLOCKDAEMON,
                auth: authContextWithEmail,
            },
            {
                name: 'fireblocks',
                provider: SigningProvider.FIREBLOCKS,
                auth: authContext,
            },
            {
                name: 'dfns',
                provider: SigningProvider.DFNS,
                auth: authContext,
            },
            {
                name: 'securosys',
                provider: SigningProvider.SECUROSYS,
                auth: authContext,
            },
            {
                name: 'bitgo',
                provider: SigningProvider.BITGO,
                auth: authContext,
            },
        ])(
            'rejects signing an already executed transaction for $name',
            async ({ provider, auth }) => {
                const store = createStore(executedTransaction)
                const service = createService(
                    store,
                    {
                        [provider]: createDriver({}),
                    },
                    notifier,
                    logger
                )
                const providerWallet = walletWithProvider(provider)

                await expect(
                    service.sign(auth, providerWallet, signParams)
                ).rejects.toThrow('Cannot sign an already executed transaction')
                expect(store.setTransactionSigned).not.toHaveBeenCalled()
                expect(store.setTransactionStatus).not.toHaveBeenCalled()
            }
        )
    })

    describe('execute', () => {
        it.each([
            'pending',
            'failed',
            'executed',
            'awaiting-signature',
        ] as const)(
            'throws when execute is called for a %s transaction',
            async (status) => {
                const service = createService(
                    createStore(),
                    {},
                    notifier,
                    logger
                )

                const transaction = {
                    ...pendingTransaction,
                    status,
                }

                await expect(
                    service.execute(
                        authContext.userId,
                        wallet,
                        transaction,
                        executeParams,
                        ledgerClient,
                        authContext
                    )
                ).rejects.toThrow(
                    `Cannot execute a ${status} transaction. Expected status: signed.`
                )
            }
        )

        describe('participant', () => {
            it('submits the prepared transaction to the ledger', async () => {
                const participantWallet = walletWithProvider(
                    SigningProvider.PARTICIPANT
                )
                const transaction = {
                    ...signedTransaction,
                    payload: {
                        commandId: pendingTransaction.commandId,
                        commands: [],
                    },
                }
                const store = createStore(transaction)
                const service = createService(store, {}, notifier, logger)

                const result = await service.execute(
                    authContext.userId,
                    participantWallet,
                    transaction,
                    executeParams,
                    ledgerClient,
                    authContext,
                    network
                )

                expect(postWithRetry).toHaveBeenCalledWith(
                    '/v2/commands/submit-and-wait',
                    expect.objectContaining({
                        commandId: pendingTransaction.commandId,
                        userId: authContext.userId,
                        synchronizerId: network.synchronizerId,
                    })
                )
                expect(store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'executed',
                    { payload: { updateId: 'ledger-update-1' } }
                )
                expect(result).toEqual({ updateId: 'ledger-update-1' })
            })

            /**
             * The participant path re-prepares the command from
             * `transaction.payload`, which is the dApp's original params. Those
             * params may carry no command id, or a different one, so the
             * stored `commandId` has to be forced in: otherwise
             * `ledgerPrepareParams` mints a fresh id, the ledger submits under
             * an id nothing else knows, and no completion can be matched back
             * to the transaction.
             */
            function participantSetup(payload: Record<string, unknown>) {
                const transaction = { ...signedTransaction, payload }
                const store = createStore(transaction)
                const service = createService(store, {}, notifier, logger)
                const submit = vi
                    .fn()
                    .mockResolvedValue({ updateId: 'ledger-update-1' })
                const execute = () =>
                    service.execute(
                        authContext.userId,
                        walletWithProvider(SigningProvider.PARTICIPANT),
                        transaction,
                        executeParams,
                        {
                            postWithRetry: submit,
                            getSynchronizerId: vi.fn(),
                        } as unknown as LedgerClient,
                        authContext,
                        network
                    )
                return { execute, submit }
            }

            it('submits under the stored commandId when the payload carries none', async () => {
                const { execute, submit } = participantSetup({ commands: [] })

                await execute()

                expect(submit).toHaveBeenCalledWith(
                    '/v2/commands/submit-and-wait',
                    expect.objectContaining({
                        commandId: signedTransaction.commandId,
                    })
                )
                // Pinned explicitly: a generated id would be some other
                // string, and `objectContaining` alone would not say which.
                expect(submit.mock.calls[0]?.[1].commandId).toBe('cmd-1')
            })

            it('lets the stored commandId win over a different one in the payload', async () => {
                const { execute, submit } = participantSetup({
                    commandId: 'other',
                    commands: [],
                })

                await execute()

                expect(submit.mock.calls[0]?.[1].commandId).toBe(
                    signedTransaction.commandId
                )
                expect(submit.mock.calls[0]?.[1].commandId).not.toBe('other')
            })
        })

        describe('external signing providers', () => {
            it.each([
                SigningProvider.WALLET_KERNEL,
                SigningProvider.BLOCKDAEMON,
                SigningProvider.FIREBLOCKS,
                SigningProvider.DFNS,
                SigningProvider.SECUROSYS,
            ])(
                'executes with the provided signature for %s',
                async (signingProviderId) => {
                    const getTransaction = vi.fn().mockResolvedValue({
                        status: 'signed',
                        signature: 'sig',
                    })

                    const store = createStore(signedWithExternal)

                    const service = createService(
                        store,
                        {
                            [signingProviderId]: createDriver({
                                getTransaction,
                            }),
                        },
                        notifier,
                        logger
                    )

                    const postWithRetry = vi
                        .fn()
                        .mockResolvedValue({ updateId: 'external-update-1' })

                    const providerAuthContext =
                        signingProviderId === SigningProvider.BLOCKDAEMON
                            ? authContextWithEmail
                            : authContext

                    let wkSignedTx = undefined
                    if (signingProviderId === SigningProvider.WALLET_KERNEL) {
                        wkSignedTx = { ...signedWithExternal }
                        delete wkSignedTx.externalTxId
                    }

                    const getWithRetry = ledgerEndReader()

                    const result = await service.execute(
                        providerAuthContext.userId,
                        walletWithProvider(signingProviderId),
                        wkSignedTx || signedWithExternal,
                        executeParams,
                        {
                            postWithRetry,
                            getWithRetry,
                        } as unknown as LedgerClient,
                        providerAuthContext,
                        network
                    )

                    // Ledger end is captured before the submission, so a
                    // failed submit can still be reconciled.
                    expect(getWithRetry).toHaveBeenCalledWith(
                        '/v2/state/ledger-end'
                    )
                    expect(
                        getWithRetry.mock.invocationCallOrder[0]
                    ).toBeLessThan(postWithRetry.mock.invocationCallOrder[0]!)

                    expect(postWithRetry).toHaveBeenCalledWith(
                        '/v2/interactive-submission/executeAndWait',
                        expect.objectContaining({
                            userId: authContext.userId,

                            preparedTransaction:
                                pendingTransaction.preparedTransaction,
                            submissionId: pendingTransaction.commandId,
                            partySignatures: expect.objectContaining({
                                signatures: [
                                    expect.objectContaining({
                                        party: wallet.partyId,
                                    }),
                                ],
                            }),
                        }),
                        // One attempt only: retrying SUBMISSION_ALREADY_IN_FLIGHT
                        // would resubmit an already-signed payload.
                        {
                            retries: 1,
                            delayMs: 0,
                            cantonErrorKeys: [],
                        }
                    )
                    expect(store.setTransactionStatus).toHaveBeenCalledWith(
                        pendingTransaction.id,
                        'executed',
                        { payload: { updateId: 'external-update-1' } },
                        { expectedStatus: 'signed' }
                    )
                    expect(result).toEqual({ updateId: 'external-update-1' })
                }
            )

            it('throws an error if email is not provided in auth context for blockdaemon', async () => {
                const signingProviderId = SigningProvider.BLOCKDAEMON
                const getTransaction = vi.fn().mockResolvedValue({
                    status: 'signed',
                    signature: 'sig',
                })

                const store = createStore(signedWithExternal)

                const service = createService(
                    store,
                    {
                        [signingProviderId]: createDriver({
                            getTransaction,
                        }),
                    },
                    notifier,
                    logger
                )

                const postWithRetry = vi
                    .fn()
                    .mockResolvedValue({ updateId: 'external-update-1' })

                await expect(
                    service.execute(
                        authContext.userId,
                        walletWithProvider(signingProviderId),
                        signedWithExternal,
                        executeParams,
                        {
                            postWithRetry,
                            getWithRetry: ledgerEndReader(),
                        } as unknown as LedgerClient,
                        authContext,
                        network
                    )
                ).rejects.toThrow(
                    'Invalid auth context (missing email) for SigningProvider BlockDaemon'
                )
            })
        })

        describe('completion reconciliation after a failed submission', () => {
            function setup(
                postWithRetry: ReturnType<typeof vi.fn>,
                getWithRetry = ledgerEndReader()
            ) {
                const store = createStore(signedWithExternal)
                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            getTransaction: vi.fn().mockResolvedValue({
                                status: 'signed',
                                signature: 'sig',
                            }),
                        }),
                    },
                    notifier,
                    logger
                )
                const execute = () =>
                    service.execute(
                        authContext.userId,
                        walletWithProvider(SigningProvider.BITGO),
                        signedWithExternal,
                        executeParams,
                        {
                            postWithRetry,
                            getWithRetry,
                        } as unknown as LedgerClient,
                        authContext,
                        network
                    )
                return { store, execute, postWithRetry, getWithRetry }
            }

            function submissionCalls(postWithRetry: ReturnType<typeof vi.fn>) {
                return postWithRetry.mock.calls.filter(
                    ([path]) =>
                        path === '/v2/interactive-submission/executeAndWait'
                )
            }

            it('records executed when a thrown 503 hid an accepted command', async () => {
                const s = setup(
                    vi
                        .fn()
                        .mockRejectedValueOnce('503 pekko request timeout')
                        .mockResolvedValueOnce([completion()])
                )

                await expect(s.execute()).resolves.toEqual({
                    updateId: 'completion-update-1',
                    completionOffset: 22,
                })
                expect(s.store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'executed',
                    {
                        payload: {
                            updateId: 'completion-update-1',
                            completionOffset: 22,
                        },
                    },
                    { expectedStatus: 'signed' }
                )
                expect(s.store.setTransactionStatus).not.toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'failed',
                    expect.anything(),
                    expect.anything()
                )
                expect(emit).toHaveBeenCalledWith(
                    'txChanged',
                    expect.objectContaining({ status: 'executed' })
                )
            })

            it('does not submit a second time while reconciling', async () => {
                const s = setup(
                    vi
                        .fn()
                        .mockRejectedValueOnce('503 pekko request timeout')
                        .mockResolvedValueOnce([completion()])
                )

                await s.execute()

                expect(submissionCalls(s.postWithRetry)).toHaveLength(1)
                expect(
                    s.postWithRetry.mock.calls.filter(
                        ([path]) => path === '/v2/commands/completions'
                    )
                ).toHaveLength(1)
            })

            it('records failed for a definite rejection found in the completions', async () => {
                const s = setup(
                    vi
                        .fn()
                        .mockRejectedValueOnce(new Error('503'))
                        .mockResolvedValueOnce([
                            completion({
                                status: {
                                    code: 7,
                                    message: 'permission denied',
                                },
                                updateId: undefined,
                            }),
                        ])
                )

                const error = await s.execute().then(
                    () => {
                        throw new Error('execute resolved unexpectedly')
                    },
                    (rejection: unknown) => rejection
                )

                expect((error as Error).name).toBe(
                    'LedgerExecutionRejectedError'
                )
                expect((error as Error).message).toContain('permission denied')
                expect(s.store.setTransactionStatus).toHaveBeenCalledWith(
                    pendingTransaction.id,
                    'failed',
                    { failureReason: 'permission denied' },
                    { expectedStatus: 'signed' }
                )
                expect(emit).toHaveBeenCalledWith(
                    'txChanged',
                    expect.objectContaining({ status: 'failed' })
                )
            })

            it('does not submit at all when the ledger-end capture fails', async () => {
                const s = setup(
                    vi.fn().mockResolvedValue({ updateId: 'never' }),
                    vi.fn().mockRejectedValue(new Error('503 ledger end'))
                )

                await expect(s.execute()).rejects.toThrow('503 ledger end')
                expect(s.postWithRetry).not.toHaveBeenCalled()
                expect(s.store.setTransactionStatus).not.toHaveBeenCalled()
            })

            it('does not submit when the ledger end is unusable', async () => {
                const s = setup(
                    vi.fn().mockResolvedValue({ updateId: 'never' }),
                    unusableLedgerEndReader()
                )

                await expect(s.execute()).rejects.toThrow(
                    'Cannot capture ledger end before execution'
                )
                expect(s.postWithRetry).not.toHaveBeenCalled()
                expect(s.store.setTransactionStatus).not.toHaveBeenCalled()
            })

            it('leaves the transaction signed and throws an unknown-outcome error when inconclusive', async () => {
                vi.useFakeTimers()
                try {
                    const s = setup(
                        vi
                            .fn()
                            .mockRejectedValueOnce('503')
                            .mockRejectedValue('503 service unavailable')
                    )

                    const pending = s.execute()
                    const assertion = expect(pending).rejects.toMatchObject({
                        name: 'UnknownExecutionOutcomeError',
                        message: 'Execution outcome unknown for command cmd-1',
                    })
                    await vi.advanceTimersByTimeAsync(120_000)
                    await assertion

                    // Still signed: neither executed nor failed was written.
                    expect(s.store.setTransactionStatus).not.toHaveBeenCalled()
                    expect(emit).not.toHaveBeenCalled()
                    expect(submissionCalls(s.postWithRetry)).toHaveLength(1)
                } finally {
                    vi.useRealTimers()
                }
            }, 20_000)

            it('returns the result without emitting when the executed CAS loses to a concurrent executed write', async () => {
                // Another writer already recorded the same outcome, so this
                // is not a conflict: report success and leave the event to
                // whoever actually made the transition.
                const store = createStore(executedTransaction)
                store.setTransactionStatus.mockResolvedValue(false)
                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            getTransaction: vi.fn().mockResolvedValue({
                                status: 'signed',
                                signature: 'sig',
                            }),
                        }),
                    },
                    notifier,
                    logger
                )

                await expect(
                    service.execute(
                        authContext.userId,
                        walletWithProvider(SigningProvider.BITGO),
                        signedWithExternal,
                        executeParams,
                        {
                            postWithRetry: vi.fn().mockResolvedValue({
                                updateId: 'external-update-1',
                                completionOffset: 5,
                            }),
                            getWithRetry: ledgerEndReader(),
                        } as unknown as LedgerClient,
                        authContext,
                        network
                    )
                ).resolves.toEqual({
                    updateId: 'external-update-1',
                    completionOffset: 5,
                })

                expect(emit).not.toHaveBeenCalled()
            })

            it('throws a status conflict when the executed CAS loses and the transaction moved elsewhere', async () => {
                // Not executed, and not ours to overwrite: the caller must
                // see that the transition did not happen.
                const store = createStore({
                    ...signedWithExternal,
                    status: 'failed',
                })
                store.setTransactionStatus.mockResolvedValue(false)
                const service = createService(
                    store,
                    {
                        [SigningProvider.BITGO]: createDriver({
                            getTransaction: vi.fn().mockResolvedValue({
                                status: 'signed',
                                signature: 'sig',
                            }),
                        }),
                    },
                    notifier,
                    logger
                )

                await expect(
                    service.execute(
                        authContext.userId,
                        walletWithProvider(SigningProvider.BITGO),
                        signedWithExternal,
                        executeParams,
                        {
                            postWithRetry: vi.fn().mockResolvedValue({
                                updateId: 'external-update-1',
                                completionOffset: 5,
                            }),
                            getWithRetry: ledgerEndReader(),
                        } as unknown as LedgerClient,
                        authContext,
                        network
                    )
                ).rejects.toThrow(
                    `Execution status conflict for transaction ${pendingTransaction.id}`
                )

                expect(emit).not.toHaveBeenCalled()
            })

            it('keeps a definite rejection definite when the failed CAS loses', async () => {
                // A matched non-zero completion is a real rejection. A
                // persistence conflict must not soften it into "unknown", or
                // a consumer would show it as still pending.
                const s = setup(
                    vi
                        .fn()
                        .mockRejectedValueOnce('503')
                        .mockResolvedValueOnce([
                            completion({
                                status: {
                                    code: 7,
                                    message: 'permission denied',
                                },
                                updateId: undefined,
                            }),
                        ])
                )
                s.store.setTransactionStatus.mockResolvedValue(false)

                const error = await s.execute().then(
                    () => {
                        throw new Error('execute resolved unexpectedly')
                    },
                    (rejection: unknown) => rejection
                )

                expect((error as Error).name).toBe(
                    'LedgerExecutionRejectedError'
                )
                expect((error as Error).name).not.toBe(
                    'UnknownExecutionOutcomeError'
                )
                expect((error as Error).message).toContain(
                    `Execution status conflict for transaction ${pendingTransaction.id}`
                )
                expect(emit).not.toHaveBeenCalled()
            })

            it('does not attribute another command\u2019s completion to this one', async () => {
                vi.useFakeTimers()
                try {
                    const s = setup(
                        vi
                            .fn()
                            .mockRejectedValueOnce('503')
                            .mockResolvedValue([
                                completion({ commandId: 'other-command' }),
                            ])
                    )

                    const pending = s.execute()
                    const assertion = expect(pending).rejects.toMatchObject({
                        name: 'UnknownExecutionOutcomeError',
                    })
                    await vi.advanceTimersByTimeAsync(120_000)
                    await assertion
                    expect(s.store.setTransactionStatus).not.toHaveBeenCalled()
                } finally {
                    vi.useRealTimers()
                }
            }, 20_000)
        })

        describe('signAndExecute', () => {
            const participantWallet = walletWithProvider(
                SigningProvider.PARTICIPANT
            )

            it('signs and executes when signing completes synchronously', async () => {
                const service = createService(
                    createStore(),
                    {},
                    notifier,
                    logger
                )
                const executeSpy = vi
                    .spyOn(service, 'execute')
                    .mockResolvedValue({ commandId: 'cmd-1' })
                vi.spyOn(service, 'sign').mockResolvedValue({
                    status: 'signed',
                    signature: 'sig',
                    signedBy: 'namespace',
                    partyId: participantWallet.partyId,
                })

                const result = await service.signAndExecute(
                    authContext,
                    network,
                    participantWallet,
                    pendingTransaction
                )

                expect(result).toEqual({ commandId: 'cmd-1' })
                expect(executeSpy).toHaveBeenCalled()
            })

            it('returns pending sign result without executing', async () => {
                const service = createService(
                    createStore(),
                    {},
                    notifier,
                    logger
                )
                const executeSpy = vi.spyOn(service, 'execute')
                vi.spyOn(service, 'sign').mockResolvedValue({
                    status: 'pending',
                    externalTxId: 'ext-1',
                    partyId: participantWallet.partyId,
                })

                const result = await service.signAndExecute(
                    authContext,
                    network,
                    participantWallet,
                    pendingTransaction
                )

                expect(result).toEqual({
                    status: 'pending',
                    externalTxId: 'ext-1',
                    partyId: participantWallet.partyId,
                })
                expect(executeSpy).not.toHaveBeenCalled()
            })
        })
    })
})

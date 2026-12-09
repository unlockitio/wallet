// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LedgerClient } from '@canton-network/core-ledger-client'
import {
    SigningProvider,
    type SigningDriverInterface,
} from '@canton-network/core-signing-lib'
import type { AuthContext } from '@canton-network/core-wallet-auth'
import {
    PartyLevelRight,
    type Store,
    type Wallet,
} from '@canton-network/core-wallet-store'
import { fingerprintPublicKey } from '@canton-network/core-types'
import { createExtensionWallet } from './create-wallet.js'

const authContext: AuthContext = {
    userId: 'user-1',
    accessToken: 'access-token-1',
}

// A valid Base64 Ed25519-sized key, so the real fingerprintPublicKey runs.
const PUBLIC_KEY =
    'MCowBQYDK2VwAyEAJZr1dGPDqF1xOPVKhCPZ0yCmhCxGs1lGf8v3pQ0mKzA='
const PARTY_HINT = 'party-hint'
const NETWORK_ID = 'network1'
const SYNCHRONIZER_ID = 'sync-1'
const ALLOCATED_PARTY_ID = 'party::namespace'

function createDriverMethods(
    overrides: Partial<{
        createKey: ReturnType<typeof vi.fn>
        signTransaction: ReturnType<typeof vi.fn>
    }> = {}
) {
    return {
        createKey:
            overrides.createKey ??
            vi.fn().mockResolvedValue({ publicKey: PUBLIC_KEY }),
        signTransaction:
            overrides.signTransaction ??
            vi.fn().mockResolvedValue({
                txId: 'signing-tx-1',
                status: 'signed',
                signature: 'topology-signature',
            }),
    }
}

function createSigningDriver(methods: ReturnType<typeof createDriverMethods>) {
    const controller = vi.fn().mockReturnValue(methods)
    return {
        signingDriver: {
            partyMode: 'external',
            signingProvider: SigningProvider.WALLET_KERNEL,
            controller,
        } as unknown as SigningDriverInterface,
        controller,
        methods,
    }
}

function createLedgerClient(
    overrides: Partial<{
        getSynchronizerId: ReturnType<typeof vi.fn>
        generateTopology: ReturnType<typeof vi.fn>
        allocateExternalParty: ReturnType<typeof vi.fn>
        waitForPartyAndGrantUserRights: ReturnType<typeof vi.fn>
    }> = {}
) {
    const client = {
        getSynchronizerId:
            overrides.getSynchronizerId ??
            vi.fn().mockResolvedValue(SYNCHRONIZER_ID),
        generateTopology:
            overrides.generateTopology ??
            vi.fn().mockResolvedValue({
                multiHash: 'multi-hash-1',
                topologyTransactions: ['topology-tx-1', 'topology-tx-2'],
            }),
        allocateExternalParty:
            overrides.allocateExternalParty ??
            vi.fn().mockResolvedValue({ partyId: ALLOCATED_PARTY_ID }),
        waitForPartyAndGrantUserRights:
            overrides.waitForPartyAndGrantUserRights ??
            vi.fn().mockResolvedValue(undefined),
    }
    return { ledgerClient: client as unknown as LedgerClient, client }
}

/** A minimal in-test Store seam that records what was persisted. */
function createStore() {
    const wallets: Wallet[] = []
    const addWallet = vi.fn(async (wallet: Wallet) => {
        wallets.push(wallet)
    })
    return { store: { addWallet } as unknown as Store, addWallet, wallets }
}

function createSubject(
    options: {
        driverMethods?: ReturnType<typeof createDriverMethods>
        ledgerOverrides?: Parameters<typeof createLedgerClient>[0]
        synchronizerId?: string
        primary?: boolean
    } = {}
) {
    const driver = createSigningDriver(
        options.driverMethods ?? createDriverMethods()
    )
    const ledger = createLedgerClient(options.ledgerOverrides)
    const store = createStore()

    const run = () =>
        createExtensionWallet({
            authContext,
            ledgerClient: ledger.ledgerClient,
            networkId: NETWORK_ID,
            partyHint: PARTY_HINT,
            primary: options.primary ?? true,
            signingDriver: driver.signingDriver,
            store: store.store,
            ...(options.synchronizerId !== undefined && {
                synchronizerId: options.synchronizerId,
            }),
        })

    return { run, driver, ledger, store }
}

describe('createExtensionWallet success path', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('persists a wallet carrying the authenticated userId', async () => {
        const { run, store } = createSubject()

        const wallet = await run()

        expect(wallet.userId).toBe(authContext.userId)
        expect(store.addWallet).toHaveBeenCalledTimes(1)
        expect(store.wallets[0]?.userId).toBe(authContext.userId)
    })

    it('derives the namespace from the public key and reuses it as signedBy', async () => {
        const expectedNamespace = await fingerprintPublicKey(PUBLIC_KEY)
        const { run, ledger } = createSubject()

        const wallet = await run()

        expect(wallet.namespace).toBe(expectedNamespace)

        const allocateCall = ledger.client.allocateExternalParty.mock.calls[0]
        expect(allocateCall).toBeDefined()
        const multiHashSignatures = allocateCall?.[2]
        expect(multiHashSignatures?.[0]?.signedBy).toBe(expectedNamespace)
        expect(multiHashSignatures?.[0]?.signature).toBe('topology-signature')
        expect(multiHashSignatures?.[0]?.format).toBe('SIGNATURE_FORMAT_CONCAT')
    })

    it('records the wallet-kernel provider, public key, status and rights', async () => {
        const { run } = createSubject({ primary: false })

        const wallet = await run()

        expect(wallet.signingProviderId).toBe(SigningProvider.WALLET_KERNEL)
        expect(wallet.publicKey).toBe(PUBLIC_KEY)
        expect(wallet.status).toBe('allocated')
        expect(wallet.primary).toBe(false)
        expect(wallet.networkId).toBe(NETWORK_ID)
        expect(wallet.hint).toBe(PARTY_HINT)
        expect(wallet.partyId).toBe(ALLOCATED_PARTY_ID)
        expect(wallet.rights).toEqual([PartyLevelRight.CanActAs])
    })

    it('signs the topology multi-hash with the created key', async () => {
        const { run, driver } = createSubject()

        await run()

        expect(driver.controller).toHaveBeenCalledWith(authContext.userId)
        expect(driver.methods.createKey).toHaveBeenCalledWith({
            name: PARTY_HINT,
        })
        expect(driver.methods.signTransaction).toHaveBeenCalledWith({
            tx: '',
            txHash: 'multi-hash-1',
            keyIdentifier: { publicKey: PUBLIC_KEY },
        })
    })

    it('grants user rights for the allocated party', async () => {
        const { run, ledger } = createSubject()

        await run()

        expect(
            ledger.client.waitForPartyAndGrantUserRights
        ).toHaveBeenCalledWith(authContext.userId, ALLOCATED_PARTY_ID)
    })

    it('uses the supplied synchronizerId without querying the ledger', async () => {
        const { run, ledger } = createSubject({ synchronizerId: 'explicit-1' })

        await run()

        expect(ledger.client.getSynchronizerId).not.toHaveBeenCalled()
        expect(ledger.client.generateTopology).toHaveBeenCalledWith(
            'explicit-1',
            PUBLIC_KEY,
            PARTY_HINT
        )
    })

    it('resolves the synchronizerId from the ledger when none is supplied', async () => {
        const { run, ledger } = createSubject()

        await run()

        expect(ledger.client.getSynchronizerId).toHaveBeenCalledTimes(1)
        expect(ledger.client.generateTopology).toHaveBeenCalledWith(
            SYNCHRONIZER_ID,
            PUBLIC_KEY,
            PARTY_HINT
        )
    })
})

describe('createExtensionWallet failure paths', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('fails without allocating when the driver cannot create a key', async () => {
        const { run, ledger, store } = createSubject({
            driverMethods: createDriverMethods({
                createKey: vi.fn().mockResolvedValue({
                    error: 'create_failed',
                    error_description: 'vault locked',
                }),
            }),
        })

        await expect(run()).rejects.toThrow(
            'Signing driver failed to create key: vault locked'
        )
        expect(ledger.client.allocateExternalParty).not.toHaveBeenCalled()
        expect(store.addWallet).not.toHaveBeenCalled()
    })

    it('fails when the driver returns no public key', async () => {
        const { run, store } = createSubject({
            driverMethods: createDriverMethods({
                createKey: vi.fn().mockResolvedValue({}),
            }),
        })

        await expect(run()).rejects.toThrow(
            'Signing driver returned no public key'
        )
        expect(store.addWallet).not.toHaveBeenCalled()
    })

    it('fails when the ledger returns no topology hash', async () => {
        const { run, ledger, store } = createSubject({
            ledgerOverrides: {
                generateTopology: vi.fn().mockResolvedValue({
                    topologyTransactions: ['topology-tx-1'],
                }),
            },
        })

        await expect(run()).rejects.toThrow('Ledger returned no topology hash')
        expect(ledger.client.allocateExternalParty).not.toHaveBeenCalled()
        expect(store.addWallet).not.toHaveBeenCalled()
    })

    it('fails when the ledger returns no topology transactions', async () => {
        const { run, store } = createSubject({
            ledgerOverrides: {
                generateTopology: vi.fn().mockResolvedValue({
                    multiHash: 'multi-hash-1',
                    topologyTransactions: [],
                }),
            },
        })

        await expect(run()).rejects.toThrow(
            'Ledger returned no topology transactions'
        )
        expect(store.addWallet).not.toHaveBeenCalled()
    })

    it('fails without allocating when topology signing reports an rpc error', async () => {
        const { run, ledger, store } = createSubject({
            driverMethods: createDriverMethods({
                signTransaction: vi.fn().mockResolvedValue({
                    error: 'signing_failed',
                    error_description: 'key unavailable',
                }),
            }),
        })

        await expect(run()).rejects.toThrow(
            'Signing driver failed to sign topology transaction: key unavailable'
        )
        expect(ledger.client.allocateExternalParty).not.toHaveBeenCalled()
        expect(store.addWallet).not.toHaveBeenCalled()
    })

    it('fails without allocating when topology signing returns no signature', async () => {
        const { run, ledger, store } = createSubject({
            driverMethods: createDriverMethods({
                signTransaction: vi.fn().mockResolvedValue({
                    txId: 'signing-tx-1',
                    status: 'pending',
                }),
            }),
        })

        await expect(run()).rejects.toThrow(
            'Signing driver returned no signature'
        )
        expect(ledger.client.allocateExternalParty).not.toHaveBeenCalled()
        expect(store.addWallet).not.toHaveBeenCalled()
    })
})

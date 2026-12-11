// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthContext } from '@canton-network/core-wallet-auth'
import type {
    Network,
    Store,
    Transaction,
} from '@canton-network/core-wallet-store'
import {
    SigningProvider,
    type SigningDriverInterface,
} from '@canton-network/core-signing-lib'

// The background modules use WXT auto-imports, so `logger` and `pinoLogger`
// are free identifiers resolved as globals at runtime. The node test project
// has no auto-import transform, so they are supplied here before the module
// under test is imported.
const pino = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
}
Object.assign(globalThis, { logger: pino, pinoLogger: pino })

const loadAuthContext = vi.fn()
vi.mock('../auth-service.js', () => ({
    AuthService: { loadAuthContext: () => loadAuthContext() },
}))

// Only the read-only completion port matters here; a real LedgerClient would
// try to reach the network.
const readCompletions = vi.fn()
vi.mock('@canton-network/core-ledger-client', async (importOriginal) => {
    const actual =
        await importOriginal<
            typeof import('@canton-network/core-ledger-client')
        >()
    return {
        ...actual,
        LedgerClient: class {},
        completionReaderFromLedgerClient: () => ({
            readLedgerEnd: vi.fn(async () => ({ offset: 30 })),
            readCompletions,
        }),
    }
})

const { userController } = await import('./controller.js')

const USER_ID = 'user-1'
const PARTY = 'party-acting::ns'
const OTHER_PARTY = 'party-other::ns'

const context: AuthContext = { userId: USER_ID, accessToken: 'token-1' }

const network = {
    id: 'network1',
    ledgerApi: { baseUrl: 'http://ledger.local' },
} as unknown as Network

function signedTransaction(overrides: Partial<Transaction> = {}): Transaction {
    return {
        id: 'tx-1',
        commandId: 'cmd-1',
        status: 'signed',
        preparedTransaction: 'prepared',
        preparedTransactionHash: 'hash',
        origin: null,
        payload: { actAs: [PARTY] },
        preSubmitOffset: 5,
        ...overrides,
    }
}

function createStore(transaction?: Transaction) {
    // The check path returns persisted truth after writing, so the seam has to
    // actually persist, like the real stores do.
    let current = transaction
    const store = {
        getTransaction: vi.fn(async () => current),
        setTransactionStatus: vi.fn(
            async (
                _id: string,
                status: Transaction['status'],
                updates?: Partial<Transaction>
            ) => {
                if (!current) return false
                current = { ...current, ...updates, status }
                return true
            }
        ),
        getSession: vi.fn(async () => ({ id: 'session-1' })),
        getCurrentNetwork: vi.fn(async () => network),
        getWallets: vi.fn(async () => [
            { partyId: PARTY, primary: false },
            { partyId: OTHER_PARTY, primary: true },
        ]),
        getPrimaryWallet: vi.fn(async () => ({ partyId: OTHER_PARTY })),
    }
    return store as unknown as Store & typeof store
}

function controllerFor(store: Store) {
    const signingDriver = {
        signingProvider: SigningProvider.WALLET_KERNEL,
        controller: vi.fn(),
    } as unknown as SigningDriverInterface
    return userController(async () => store, signingDriver)
}

/** Calls the built controller method and normalises thrown errors. */
async function call(
    store: Store,
    params: { transactionId: string; partyId?: string }
): Promise<{ result?: unknown; error?: { message: string } }> {
    try {
        return {
            result: await controllerFor(store).getTransactionStatus(
                params as never
            ),
        }
    } catch (error) {
        return {
            error: {
                message: error instanceof Error ? error.message : String(error),
            },
        }
    }
}

function completion(overrides: Record<string, unknown> = {}) {
    return {
        completionResponse: {
            Completion: {
                value: {
                    userId: USER_ID,
                    actAs: [PARTY],
                    commandId: 'cmd-1',
                    status: { code: 0 },
                    updateId: 'update-1',
                    offset: 22,
                    ...overrides,
                },
            },
        },
    }
}

describe('extension getTransactionStatus controller', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        loadAuthContext.mockResolvedValue(context)
        readCompletions.mockResolvedValue([completion()])
    })

    it('reads completions for the transaction acting party, not the primary wallet', async () => {
        const store = createStore(signedTransaction())
        const response = await call(store, { transactionId: 'tx-1' })

        expect(response.result).toEqual({ status: 'executed' })
        expect(readCompletions.mock.calls[0]?.[0]).toEqual({
            userId: USER_ID,
            parties: [PARTY],
            beginExclusive: 5,
        })
    })

    it('ignores a params party that contradicts the transaction', async () => {
        const store = createStore(signedTransaction())
        await call(store, { transactionId: 'tx-1', partyId: OTHER_PARTY })

        expect(readCompletions.mock.calls[0]?.[0]).toMatchObject({
            parties: [PARTY],
        })
    })

    it('falls back to the params party when the payload names none', async () => {
        const store = createStore(signedTransaction({ payload: undefined }))
        // A completion for the fallback party keeps the lookup bounded; the
        // party it asked for is what this test checks.
        readCompletions.mockResolvedValue([
            completion({ actAs: [OTHER_PARTY] }),
        ])
        await call(store, { transactionId: 'tx-1', partyId: OTHER_PARTY })

        expect(readCompletions.mock.calls[0]?.[0]).toMatchObject({
            parties: [OTHER_PARTY],
        })
    })

    it('rejects a party that is not a wallet of this user', async () => {
        const store = createStore(
            signedTransaction({ payload: { actAs: ['party-foreign::ns'] } })
        )
        const response = await call(store, { transactionId: 'tx-1' })

        expect(response.error?.message).toContain(
            'Requested wallet not found for user'
        )
        expect(readCompletions).not.toHaveBeenCalled()
    })

    it("reports another user's transaction as not found", async () => {
        // The store is user-scoped, so a foreign id simply has no transaction.
        const store = createStore(undefined)
        const response = await call(store, {
            transactionId: 'tx-of-someone-else',
        })

        expect(response.error?.message).toContain('No transaction found')
        expect(readCompletions).not.toHaveBeenCalled()
    })

    it('requires an authenticated session', async () => {
        loadAuthContext.mockResolvedValue(undefined)
        const store = createStore(signedTransaction())
        const response = await call(store, { transactionId: 'tx-1' })

        expect(response.error).toBeDefined()
        expect(readCompletions).not.toHaveBeenCalled()
    })

    it('requires an active stored session', async () => {
        const store = createStore(signedTransaction())
        store.getSession = vi.fn(async () => undefined) as never
        const response = await call(store, { transactionId: 'tx-1' })

        expect(response.error?.message).toContain('No active session found')
        expect(readCompletions).not.toHaveBeenCalled()
    })

    it('gives the check path wording when no offset was saved', async () => {
        const store = createStore(signedTransaction({ preSubmitOffset: null }))
        const response = await call(store, { transactionId: 'tx-1' })

        expect(response.error?.message).toContain('No submission was attempted')
        expect(readCompletions).not.toHaveBeenCalled()
    })
})

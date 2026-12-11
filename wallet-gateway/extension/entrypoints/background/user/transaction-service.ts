// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { LedgerClient, Types } from '@canton-network/core-ledger-client'
import {
    isRpcError,
    SigningProvider,
    type SigningDriverInterface,
} from '@canton-network/core-signing-lib'
import type { AuthContext } from '@canton-network/core-wallet-auth'
import type {
    Store,
    Transaction,
    Wallet,
} from '@canton-network/core-wallet-store'
import type { Logger } from 'pino'
import type {
    ExecuteParams,
    ExecuteResult,
    SignParams,
    SignResultSigned,
} from './rpc-gen/typings.js'
// Relative, not the `@/` alias: the vitest config declares no alias, so the
// unit tests for this file could not resolve an aliased import.
import { UnknownExecutionOutcomeError } from '../../../utils/unknown-execution-outcome.js'

/**
 * A single attempt, so no call that may already have reached the ledger is
 * repeated: `retries: 1` is one attempt in `retryable`, and an empty
 * `cantonErrorKeys` list is only consulted when another attempt remains.
 */
const NO_RETRY_OPTIONS = {
    retries: 1,
    delayMs: 0,
    cantonErrorKeys: [],
}

/** Pause between empty completion pages, so the deadline bounds the lookup. */
const COMPLETION_POLL_DELAY_MS = 5_000

/**
 * Cap for one completions page. The server's own idle timeout is 10s, and a
 * 503 was observed taking 20.6s, which alone consumed a third of the budget.
 * 25s leaves room for that slow-but-answering case while still guaranteeing at
 * least two attempts inside the deadline when a page hangs outright.
 */
const COMPLETION_PAGE_TIMEOUT_MS = 25_000

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason)
            return
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        function onAbort() {
            clearTimeout(timer)
            reject(signal.reason)
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

export class TransactionService {
    constructor(
        private store: Store,
        private logger: Logger,
        private signingDriver: SigningDriverInterface
    ) {}

    public async sign(
        authContext: AuthContext,
        wallet: Wallet,
        signParams: SignParams
    ): Promise<SignResultSigned> {
        if (
            wallet.signingProviderId !== SigningProvider.WALLET_KERNEL ||
            this.signingDriver.signingProvider !== SigningProvider.WALLET_KERNEL
        ) {
            throw new Error(
                `Unsupported signing provider: ${wallet.signingProviderId}`
            )
        }

        return this.signWithWalletKernel(authContext.userId, wallet, signParams)
    }

    public async execute(
        userId: string,
        wallet: Wallet,
        transaction: Transaction,
        executeParams: ExecuteParams,
        ledgerClient: LedgerClient
    ): Promise<ExecuteResult> {
        if (transaction.status !== 'signed') {
            throw new Error(
                `Cannot execute a ${transaction.status} transaction. Expected status: signed.`
            )
        }

        if (wallet.signingProviderId !== SigningProvider.WALLET_KERNEL) {
            throw new Error(
                `Unsupported signing provider: ${wallet.signingProviderId}`
            )
        }

        return this.executeWithExternal(
            userId,
            executeParams,
            wallet,
            transaction,
            ledgerClient
        )
    }

    private async loadPreparedTransactionForSigning(
        transactionId: Transaction['id']
    ): Promise<Transaction> {
        const existingTx = await this.store.getTransaction(transactionId)

        if (!existingTx) {
            throw new Error(`Transaction not found with id: ${transactionId}`)
        }

        if (existingTx.status !== 'pending') {
            throw new Error(
                `Cannot sign an already ${existingTx.status} transaction`
            )
        }

        return existingTx
    }

    private async signWithWalletKernel(
        userId: string,
        wallet: Wallet,
        signParams: SignParams
    ): Promise<SignResultSigned> {
        const driver = this.signingDriver.controller(userId)
        const tx = await this.loadPreparedTransactionForSigning(
            signParams.transactionId
        )
        const signingResult = await driver.signTransaction({
            tx: tx.preparedTransaction,
            txHash: tx.preparedTransactionHash,
            keyIdentifier: {
                publicKey: wallet.publicKey,
            },
        })

        if (isRpcError(signingResult)) {
            throw new Error(
                `Error from signing driver: ${signingResult.error_description}`
            )
        }

        if (!signingResult.signature) {
            throw new Error(
                `Failed to sign transaction: ${JSON.stringify(signingResult.signature)}`
            )
        }

        const now = new Date()
        await this.store.setTransactionSigned(tx.id, now)

        this.logger.info(
            { transactionId: tx.id },
            'Transaction signed with wallet kernel'
        )

        return {
            status: 'signed',
            signature: signingResult.signature,
            signedBy: wallet.namespace,
            partyId: wallet.partyId,
        }
    }

    /**
     * Derives the signature used for execution from state the background owns,
     * never from caller-supplied parameters: the closed `execute` contract
     * accepts only `partyId` and `transactionId`.
     */
    private async resolveExecutionSignature(
        userId: string,
        wallet: Wallet,
        transaction: Transaction
    ): Promise<{ signature: string; signedBy: string }> {
        if (transaction.externalTxId) {
            throw new Error(
                'Cannot execute an externally signed transaction: the extension cannot retrieve external signing results.'
            )
        }

        if (wallet.signingProviderId !== SigningProvider.WALLET_KERNEL) {
            throw new Error(
                `Unsupported signing provider: ${wallet.signingProviderId}`
            )
        }

        const driver = this.signingDriver.controller(userId)
        const signingResult = await driver.signTransaction({
            tx: transaction.preparedTransaction,
            txHash: transaction.preparedTransactionHash,
            keyIdentifier: { publicKey: wallet.publicKey },
        })

        if (isRpcError(signingResult)) {
            throw new Error(
                `Error from signing driver: ${signingResult.error_description}`
            )
        }

        if (!signingResult.signature) {
            throw new Error('Wallet kernel did not return a signature')
        }

        return {
            signature: signingResult.signature,
            signedBy: wallet.namespace,
        }
    }

    private async executeWithExternal(
        userId: string,
        executeParams: ExecuteParams,
        wallet: Wallet,
        transaction: Transaction,
        ledgerClient: LedgerClient
    ): Promise<ExecuteResult> {
        const { partyId } = executeParams
        const { commandId } = transaction

        const { signature, signedBy } = await this.resolveExecutionSignature(
            userId,
            wallet,
            transaction
        )

        // Capture before submission: acceptance may precede the HTTP error.
        const { offset } = await ledgerClient.getWithRetry(
            '/v2/state/ledger-end'
        )
        if (
            offset === undefined ||
            !Number.isSafeInteger(offset) ||
            offset < 0
        ) {
            throw new Error('Cannot capture ledger end before execution')
        }

        let result: ExecuteResult
        try {
            // One attempt only: the default retry keys (for example
            // SUBMISSION_ALREADY_IN_FLIGHT) would resubmit this signed payload
            // before reconciliation can establish the real outcome.
            result = await ledgerClient.postWithRetry(
                '/v2/interactive-submission/executeAndWait',
                {
                    userId,
                    preparedTransaction: transaction.preparedTransaction,
                    hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
                    submissionId: commandId,
                    deduplicationPeriod: {
                        Empty: {},
                    },
                    partySignatures: {
                        signatures: [
                            {
                                party: partyId,
                                signatures: [
                                    {
                                        signature,
                                        signedBy,
                                        format: 'SIGNATURE_FORMAT_CONCAT',
                                        signingAlgorithmSpec:
                                            'SIGNING_ALGORITHM_SPEC_ED25519',
                                    },
                                ],
                            },
                        ],
                    },
                } as Types['JsExecuteSubmissionAndWaitRequest'],
                NO_RETRY_OPTIONS
            )
        } catch (error: unknown) {
            // HTTP/transport errors, including raw strings, cannot establish failure.
            this.logger.warn(
                {
                    commandId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
                'Submission outcome unknown; checking ledger completions'
            )
            result = await this.reconcileExecution(
                ledgerClient,
                userId,
                partyId,
                transaction,
                offset
            )
        }

        this.logger.info(
            { transactionId: transaction.id },
            'Externally signed transaction executed'
        )

        const updated = await this.store.setTransactionStatus(
            transaction.id,
            'executed',
            { payload: result },
            { expectedStatus: 'signed' }
        )
        if (!updated) {
            const current = await this.store.getTransaction(transaction.id)
            if (current?.status !== 'executed') {
                throw new Error(
                    `Execution status conflict for transaction ${transaction.id}`
                )
            }
        }

        return result
    }

    private async reconcileExecution(
        ledgerClient: LedgerClient,
        userId: string,
        partyId: string,
        transaction: Transaction,
        beginExclusive: number
    ): Promise<ExecuteResult> {
        // Observed acceptance was ~11.5s after the HTTP timeout, so 60s leaves
        // roughly five times that margin while keeping the caller's wait short.
        // The iteration cap only limits work; the deadline bounds the wait.
        const controller = new AbortController()
        const signal = AbortSignal.any([
            AbortSignal.timeout(60_000),
            controller.signal,
        ])
        // A definite outcome, including a failure to persist one, must never be
        // reported as unknown, so it escapes the inconclusive handler below.
        let definiteOutcome = false
        try {
            for (let attempt = 0; attempt < 16; attempt++) {
                signal.throwIfAborted()
                let sawCompletion = false
                let responses
                // One page's own cap, so a hung read cannot eat the deadline.
                const pageSignal = AbortSignal.any([
                    signal,
                    AbortSignal.timeout(COMPLETION_PAGE_TIMEOUT_MS),
                ])
                try {
                    responses = await ledgerClient.postWithRetry(
                        '/v2/commands/completions',
                        { userId, parties: [partyId], beginExclusive },
                        NO_RETRY_OPTIONS,
                        {
                            query: {
                                limit: '100',
                                stream_idle_timeout_ms: '10000',
                            },
                        },
                        { signal: pageSignal }
                    )
                } catch (pageError: unknown) {
                    // A failed read (503, timeout, raw string) says nothing
                    // about the submission, so retry the same offset until the
                    // deadline or the cap. Only the deadline or the caller ends
                    // the loop, and that is rethrown by throwIfAborted below.
                    signal.throwIfAborted()
                    this.logger.warn(
                        {
                            commandId: transaction.commandId,
                            attempt: attempt + 1,
                            error:
                                pageError instanceof Error
                                    ? pageError.message
                                    : String(pageError),
                        },
                        'Completion page read failed; retrying'
                    )
                    await abortableDelay(COMPLETION_POLL_DELAY_MS, signal)
                    continue
                }
                signal.throwIfAborted()
                for (const response of responses) {
                    const wrapped = response.completionResponse
                    if (!wrapped || !('Completion' in wrapped)) continue
                    const completion = wrapped.Completion.value
                    sawCompletion = true
                    if (Number.isSafeInteger(completion.offset)) {
                        beginExclusive = Math.max(
                            beginExclusive,
                            completion.offset
                        )
                    }
                    if (
                        completion.userId !== userId ||
                        !completion.actAs.includes(partyId) ||
                        completion.commandId !== transaction.commandId
                    )
                        continue
                    const code = completion.status?.code
                    if (code !== undefined && code !== 0) {
                        const failureReason =
                            completion.status?.message ||
                            `Ledger rejected command ${transaction.commandId} (code ${code})`
                        definiteOutcome = true
                        const updated = await this.store.setTransactionStatus(
                            transaction.id,
                            'failed',
                            { failureReason },
                            { expectedStatus: 'signed' }
                        )
                        // A matched non-zero status is a definite rejection, so
                        // persistence problems must not be reported as unknown.
                        if (!updated) {
                            throw new LedgerExecutionRejectedError(
                                `Execution status conflict for transaction ${transaction.id}`
                            )
                        }
                        throw new LedgerExecutionRejectedError(failureReason)
                    }
                    if (code === 0 && completion.updateId) {
                        return {
                            updateId: completion.updateId,
                            completionOffset: completion.offset,
                        }
                    }
                }
                // Nothing arrived: wait before re-reading, cancellable by the
                // deadline, so the cap cannot burn through instant replies.
                if (!sawCompletion) {
                    await abortableDelay(COMPLETION_POLL_DELAY_MS, signal)
                }
            }
        } catch (error: unknown) {
            if (definiteOutcome) throw error
            // Keep the cause: the message is the only clue to why the lookup
            // ended. Ledger errors carry no wallet secrets or key material.
            this.logger.warn(
                {
                    commandId: transaction.commandId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
                'Completion lookup inconclusive'
            )
        } finally {
            // Cancel on iteration exhaustion as well as on the genuine deadline.
            controller.abort()
        }
        throw new UnknownExecutionOutcomeError(transaction.commandId)
    }
}

/** A definite ledger outcome or persistence conflict, never an unknown one. */
class LedgerExecutionRejectedError extends Error {
    public override readonly name = 'LedgerExecutionRejectedError'
}

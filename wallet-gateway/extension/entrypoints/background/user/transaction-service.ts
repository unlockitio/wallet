// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
    captureLedgerEnd,
    completionReaderFromLedgerClient,
    resolveExecutionOutcome,
    LedgerExecutionRejectedError,
    NO_RETRY_OPTIONS,
    type LedgerClient,
    type LedgerCompletionReader,
    type Types,
} from '@canton-network/core-ledger-client'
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
        // The reader is the only ledger access the lookup gets, and it cannot
        // submit or sign.
        const completionReader = completionReaderFromLedgerClient(ledgerClient)
        // A repeated execute of the same signed transaction keeps the earliest
        // offset: a later ledger end could start the lookup after the first
        // submission's completion and hide an acceptance that already happened.
        const offset =
            transaction.preSubmitOffset ??
            (await captureLedgerEnd(completionReader))
        const persisted = await this.store.setTransactionStatus(
            transaction.id,
            'signed',
            { preSubmitOffset: offset },
            { expectedStatus: 'signed' }
        )
        if (!persisted) {
            throw new Error(
                `Execution status conflict for transaction ${transaction.id}`
            )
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
                completionReader,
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

    /**
     * Establishes the real outcome through the shared read-only lookup and
     * persists what the ledger actually said.
     *
     * The lookup itself lives in `@canton-network/core-ledger-client` and is
     * given only the completion reader, so it can neither resubmit the signed
     * payload nor re-sign it. Deciding what to store, and never downgrading a
     * definite outcome to unknown, stays here with the store.
     */
    private async reconcileExecution(
        completionReader: LedgerCompletionReader,
        userId: string,
        partyId: string,
        transaction: Transaction,
        beginExclusive: number
    ): Promise<ExecuteResult> {
        const outcome = await resolveExecutionOutcome(
            completionReader,
            {
                userId,
                partyId,
                commandId: transaction.commandId,
                beginExclusive,
            },
            this.logger
        )

        if (outcome.kind === 'executed') {
            return {
                updateId: outcome.updateId,
                completionOffset: outcome.completionOffset,
            }
        }

        if (outcome.kind === 'rejected') {
            const updated = await this.store.setTransactionStatus(
                transaction.id,
                'failed',
                { failureReason: outcome.failureReason },
                { expectedStatus: 'signed' }
            )
            // A matched non-zero status is a definite rejection, so
            // persistence problems must not be reported as unknown.
            if (!updated) {
                throw new LedgerExecutionRejectedError(
                    `Execution status conflict for transaction ${transaction.id}`
                )
            }
            throw new LedgerExecutionRejectedError(outcome.failureReason)
        }

        throw new UnknownExecutionOutcomeError(transaction.commandId)
    }
}

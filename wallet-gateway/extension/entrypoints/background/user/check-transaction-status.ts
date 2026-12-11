// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
    resolveExecutionOutcome,
    type LedgerCompletionReader,
} from '@canton-network/core-ledger-client'
import type { Store, Transaction } from '@canton-network/core-wallet-store'
import type { Logger } from 'pino'
import type { GetTransactionStatusResult } from './rpc-gen/typings.js'

/** No signing or submission capability crosses this boundary. */
export async function checkTransactionStatus(
    store: Pick<Store, 'getTransaction' | 'setTransactionStatus'>,
    reader: LedgerCompletionReader,
    userId: string,
    partyId: string,
    transactionId: string,
    logger: Logger
): Promise<GetTransactionStatusResult> {
    const transaction = await store.getTransaction(transactionId)
    if (!transaction) throw new Error('No transaction found')
    const result = (tx: Transaction): GetTransactionStatusResult => ({
        status: tx.status,
        ...(tx.failureReason && { failureReason: tx.failureReason }),
    })
    if (transaction.status !== 'signed') return result(transaction)
    if (transaction.preSubmitOffset == null) {
        throw new Error(
            "Can't determine automatically: this transaction has no saved pre-submit ledger offset. No submission was attempted."
        )
    }
    const outcome = await resolveExecutionOutcome(
        reader,
        {
            userId,
            partyId,
            commandId: transaction.commandId,
            beginExclusive: transaction.preSubmitOffset,
        },
        logger
    )
    if (outcome.kind !== 'inconclusive') {
        await store.setTransactionStatus(
            transaction.id,
            outcome.kind === 'executed' ? 'executed' : 'failed',
            outcome.kind === 'executed'
                ? {
                      payload: {
                          updateId: outcome.updateId,
                          completionOffset: outcome.completionOffset,
                      },
                  }
                : { failureReason: outcome.failureReason },
            { expectedStatus: 'signed' }
        )
    }
    // Always return persisted truth, including the winner of a concurrent CAS.
    const current = await store.getTransaction(transaction.id)
    if (!current) throw new Error('Transaction disappeared during status check')
    return result(current)
}

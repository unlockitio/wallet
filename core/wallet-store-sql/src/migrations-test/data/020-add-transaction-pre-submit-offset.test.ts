// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, test } from 'vitest'
import { sql } from 'kysely'
import {
    forEachDialect,
    migrateUpToBefore,
    migrateUpThrough,
    migrateDownThrough,
    hasColumn,
} from '../helpers'
import { insertIdp, insertNetwork } from '../seeds/001-init'
import { insertTransaction } from '../seeds/016-add-failure-reason-and-awaiting-signature'

forEachDialect('migration 020 - pre-submit lookup offset', ({ getDb }) => {
    test('adds nullable offset, preserves old rows, and reverses down', async () => {
        const db = getDb()
        await migrateUpToBefore(db, 20)
        await insertIdp(db, { id: 'idp1' })
        await insertNetwork(db, { id: 'net1', idpId: 'idp1' })
        await insertTransaction(db, {
            commandId: 'cmd',
            userId: 'user',
            networkId: 'net1',
            status: 'signed',
        })
        await migrateUpThrough(db, 20)
        expect(await hasColumn(db, 'transactions', 'pre_submit_offset')).toBe(
            true
        )
        const before =
            await sql`SELECT pre_submit_offset FROM transactions`.execute(db)
        expect(before.rows).toEqual([{ preSubmitOffset: null }])
        await sql`UPDATE transactions SET pre_submit_offset = 42`.execute(db)
        const after =
            await sql`SELECT pre_submit_offset FROM transactions`.execute(db)
        expect(
            Number(
                (after.rows[0] as { preSubmitOffset: unknown }).preSubmitOffset
            )
        ).toBe(42)
        await migrateDownThrough(db, 20)
        expect(await hasColumn(db, 'transactions', 'pre_submit_offset')).toBe(
            false
        )
        const rows = await sql`SELECT status FROM transactions`.execute(db)
        expect(rows.rows).toEqual([{ status: 'signed' }])
    })
})

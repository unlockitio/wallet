// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { fixture, elementUpdated } from '@open-wc/testing-helpers'
import { html } from 'lit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import './copy-button.js'
import './transaction-detail.js'
import {
    TransactionApproveEvent,
    TransactionDeleteEvent,
} from './transaction-detail.js'

describe('wg-transaction-detail', () => {
    afterEach(() => {
        document.body.innerHTML = ''
    })

    it('toggles decoded JSON visibility', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-1"
                .parsed=${{ jsonString: '{"a":1}' }}
            ></wg-transaction-detail>`
        )

        expect(el.shadowRoot?.querySelector('.decoded-box')).toBeNull()

        el.shadowRoot!.querySelector<HTMLButtonElement>('.toggle-btn')!.click()
        await elementUpdated(el)

        expect(el.shadowRoot?.querySelector('.decoded-box')?.textContent).toBe(
            '{"a":1}'
        )
    })

    it('emits delete event for pending transactions', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-pending"
                status="pending"
            ></wg-transaction-detail>`
        )

        const deleteListener = vi.fn()
        el.addEventListener('transaction-delete', deleteListener)

        const rejectButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Reject'))!

        rejectButton.click()

        expect(deleteListener).toHaveBeenCalledOnce()
        expect(deleteListener.mock.calls[0][0]).toBeInstanceOf(
            TransactionDeleteEvent
        )
        expect(
            (deleteListener.mock.calls[0][0] as TransactionDeleteEvent)
                .commandId
        ).toBe('cmd-pending')
    })

    it('emits approve event for pending transactions', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-pending"
                status="pending"
            ></wg-transaction-detail>`
        )

        const approveListener = vi.fn()
        el.addEventListener('transaction-approve', approveListener)

        const approveButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Approve'))!

        approveButton.click()

        expect(approveListener).toHaveBeenCalledOnce()
        expect(approveListener.mock.calls[0][0]).toBeInstanceOf(
            TransactionApproveEvent
        )
        expect(
            (approveListener.mock.calls[0][0] as TransactionApproveEvent)
                .commandId
        ).toBe('cmd-pending')
    })

    // Regression guard for the external-signing provider flow: on the remote
    // gateway a 'signed' transaction is executed by the user pressing Approve,
    // which dispatches transaction-approve and triggers handleExecute. The
    // shared component must keep offering that action.
    it('keeps the approve action available for signed transactions', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-signed"
                status="signed"
            ></wg-transaction-detail>`
        )

        const approveButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Approve'))

        expect(approveButton).toBeDefined()
        expect(approveButton!.disabled).toBe(false)
    })

    it('emits approve event for signed transactions so they can be executed', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-signed"
                status="signed"
            ></wg-transaction-detail>`
        )

        const approveListener = vi.fn()
        el.addEventListener('transaction-approve', approveListener)

        const approveButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Approve'))!

        approveButton.click()

        expect(approveListener).toHaveBeenCalledOnce()
        expect(
            (approveListener.mock.calls[0][0] as TransactionApproveEvent)
                .commandId
        ).toBe('cmd-signed')
    })

    // Consumer contract: the extension signs and executes in one action, so it
    // binds disabled for a signed transaction instead of changing the shared
    // component, which the remote gateway still needs for provider execution.
    it('disables the signed approve action when the consumer disables it', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-signed"
                status="signed"
                .disabled=${true}
            ></wg-transaction-detail>`
        )

        const approveButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Approve'))!

        expect(approveButton).toBeDefined()
        expect(approveButton.disabled).toBe(true)
    })

    it('does not emit approve for a signed transaction the consumer disabled', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-signed"
                status="signed"
                .disabled=${true}
            ></wg-transaction-detail>`
        )

        const approveListener = vi.fn()
        el.addEventListener('transaction-approve', approveListener)

        const approveButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Approve'))!

        approveButton.click()

        expect(approveListener).not.toHaveBeenCalled()
    })

    it('keeps a pending transaction fully actionable when the consumer does not disable it', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-pending"
                status="pending"
                .disabled=${false}
            ></wg-transaction-detail>`
        )

        const buttons = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        )
        const approveButton = buttons.find((button) =>
            button.textContent?.includes('Approve')
        )!
        const rejectButton = buttons.find((button) =>
            button.textContent?.includes('Reject')
        )!

        expect(approveButton.disabled).toBe(false)
        expect(rejectButton.disabled).toBe(false)
    })

    it('offers no reject action for signed transactions', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-signed"
                status="signed"
            ></wg-transaction-detail>`
        )

        const rejectButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')
        ).find((button) => button.textContent?.includes('Reject'))

        expect(rejectButton).toBeUndefined()
    })

    it('renders a failure reason only when one is present', async () => {
        const withReason = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-failed"
                status="failed"
                failureReason="Insufficient funds"
            ></wg-transaction-detail>`
        )

        expect(
            withReason.shadowRoot?.querySelector('.failure-reason')?.textContent
        ).toContain('Insufficient funds')

        const withoutReason = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-failed"
                status="failed"
            ></wg-transaction-detail>`
        )

        expect(
            withoutReason.shadowRoot?.querySelector('.failure-reason')
        ).toBeNull()
    })

    it('renders a failure reason as plain text', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                commandId="cmd-failed"
                status="failed"
                failureReason="<img src=x onerror=alert(1)>"
            ></wg-transaction-detail>`
        )

        const alert = el.shadowRoot!.querySelector('.failure-reason')!

        expect(alert.querySelector('img')).toBeNull()
        expect(alert.textContent).toContain('<img src=x onerror=alert(1)>')
    })

    it('hides action buttons for executed transactions', async () => {
        const el = await fixture(
            html`<wg-transaction-detail
                status="executed"
                commandId="cmd-done"
            ></wg-transaction-detail>`
        )

        expect(el.shadowRoot?.querySelector('.actions')).toBeNull()
    })
})

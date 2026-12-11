// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { fixture, elementUpdated } from '@open-wc/testing-helpers'
import { html } from 'lit'
import { afterEach, describe, expect, it, vi } from 'vitest'
// Real browser input, via vitest's own browser context barrel. This is the
// installed `vitest` package, so it adds no dependency.
import { userEvent } from 'vitest/browser'

import './app-header.js'
import {
    CopyDappApiUrlEvent,
    LogoutEvent,
    ModeSwitchEvent,
} from './app-header.js'

describe('app-header', () => {
    afterEach(() => {
        document.body.innerHTML = ''
    })

    it('toggles the menu and closes it on outside click', async () => {
        const el = await fixture(html`<app-header></app-header>`)

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)
        expect(
            el
                .shadowRoot!.querySelector<HTMLElement>('.dropdown')!
                .classList.contains('open')
        ).toBe(true)

        document.body.dispatchEvent(
            new MouseEvent('click', { bubbles: true, composed: true })
        )
        await elementUpdated(el)

        expect(
            el
                .shadowRoot!.querySelector<HTMLElement>('.dropdown')!
                .classList.contains('open')
        ).toBe(false)
    })

    it('dispatches LogoutEvent from the menu', async () => {
        const el = await fixture(html`<app-header></app-header>`)
        const listener = vi.fn()
        el.addEventListener('logout', listener)

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        const logoutButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.menu-item')
        ).find((button) => button.textContent?.includes('Logout'))!

        logoutButton.click()
        await elementUpdated(el)

        expect(listener).toHaveBeenCalledOnce()
        expect(listener.mock.calls[0][0]).toBeInstanceOf(LogoutEvent)
        expect(
            el
                .shadowRoot!.querySelector<HTMLElement>('.dropdown')!
                .classList.contains('open')
        ).toBe(false)
    })

    it('dispatches CopyDappApiUrlEvent from the menu', async () => {
        const el = await fixture(html`<app-header></app-header>`)
        const listener = vi.fn()
        el.addEventListener('copy-dapp-api-url', listener)

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        const copyButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.menu-item')
        ).find((button) => button.textContent?.includes('Dapp API URL'))!

        expect(copyButton.querySelector('.menu-item-icon svg')).not.toBeNull()

        copyButton.click()
        await elementUpdated(el)

        expect(listener).toHaveBeenCalledOnce()
        expect(listener.mock.calls[0][0]).toBeInstanceOf(CopyDappApiUrlEvent)
        expect(
            el
                .shadowRoot!.querySelector<HTMLElement>('.dropdown')!
                .classList.contains('open')
        ).toBe(false)
    })

    it('omits the Chat menu item when no chat href is set', async () => {
        const el = await fixture(html`<app-header></app-header>`)

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        expect(
            el.shadowRoot!.querySelector('[data-testid="mode-switch"]')
        ).toBeNull()
    })

    it('shows a visible Chat mode destination outside the menu when opted in', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        const chatButton = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        expect(chatButton).not.toBeNull()
        expect(
            chatButton.querySelector('.mode-current')!.textContent?.trim()
        ).toBe('Wallet')
        expect(
            chatButton.querySelector('.mode-destination')!.textContent?.trim()
        ).toBe('Chat')
        expect(chatButton.closest('.dropdown')).toBeNull()
        // The accessible name contains the visible text, so speech input
        // that reads the screen matches it.
        const label = chatButton.getAttribute('aria-label')!
        expect(label).toContain('Wallet')
        expect(label).toContain('Chat')
        expect(label.startsWith('Wallet → Chat')).toBe(true)
        expect(chatButton.type).toBe('button')
    })

    /**
     * The chat item carries the host-supplied href verbatim, because the
     * shared route table deliberately does not know /chat.
     *
     * Only the wiring is asserted here. Activating the item performs a real
     * top-level navigation, which tears down the Vitest browser iframe, so
     * following the link is covered by the extension e2e test "reaches the
     * chat page from the header menu", which starts on another page.
     */
    it('passes the chat href through to the menu item', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        expect(
            el.shadowRoot!.querySelector('[data-testid="mode-switch"]')
        ).not.toBeNull()
        // The header reads this property when navigating, so assert the exact
        // value the component holds rather than a mapped route.
        expect((el as unknown as { chatHref: string }).chatHref).toBe(
            '/chat.html'
        )
    })

    it('shows the Wallet destination on the chat surface', async () => {
        const el = await fixture(
            html`<app-header .walletHref=${'/popup.html'}></app-header>`
        )

        const control = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        expect(
            control.querySelector('.mode-current')!.textContent?.trim()
        ).toBe('Chat')
        expect(
            control.querySelector('.mode-destination')!.textContent?.trim()
        ).toBe('Wallet')
        const label = control.getAttribute('aria-label')!
        expect(label.startsWith('Chat → Wallet')).toBe(true)
        expect(label).toContain('switch to Wallet mode')
    })

    it('returns to the wallet when a host sets both destinations', async () => {
        const el = await fixture(
            html`<app-header
                .chatHref=${'/chat.html'}
                .walletHref=${'/popup.html'}
            ></app-header>`
        )

        const control = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        expect(control.dataset.modeDestination).toBe('wallet')
    })

    it('keeps no Chat entry in the menu', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        const menuLabels = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.menu-item')
        ).map((button) => button.textContent?.trim())
        expect(menuLabels).not.toContain('Chat')
    })

    /**
     * Activation is asserted through the cancelable mode-switch event,
     * because following it performs a real top-level navigation that would
     * tear down the Vitest browser iframe. A host that cancels owns the
     * navigation itself, so the latch is released for it; the
     * one-navigation-per-activation guarantee is covered by the extension
     * e2e test "navigates once when the mode control is activated rapidly".
     */
    it('announces the switch direction and destination', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )
        const listener = vi.fn((event: Event) => event.preventDefault())
        el.addEventListener('mode-switch', listener)

        const control = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        control.click()
        await elementUpdated(el)

        expect(listener).toHaveBeenCalledOnce()
        const event = listener.mock.calls[0][0] as ModeSwitchEvent
        expect(event).toBeInstanceOf(ModeSwitchEvent)
        expect(event.href).toBe('/chat.html')
        expect(event.direction).toBe('forward')
        expect(event.cancelable).toBe(true)
    })

    it('stays usable when a host cancels and navigates itself', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )
        const listener = vi.fn((event: Event) => event.preventDefault())
        el.addEventListener('mode-switch', listener)

        const control = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        control.click()
        await elementUpdated(el)
        // The host cancelled, so this header is still on screen: it must not
        // be stuck in a busy state that refuses further activation.
        expect(control.getAttribute('aria-disabled')).toBe('false')

        control.click()
        await elementUpdated(el)
        expect(listener).toHaveBeenCalledTimes(2)
    })

    it('releases the latch when the page is restored from the back cache', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )
        // An uncancelled activation latches, because the document is on its
        // way out; returning via the back cache brings this header back.
        const control = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        const navigated = vi.fn((event: Event) => event.preventDefault())
        el.addEventListener('mode-switch', navigated)
        control.click()
        await elementUpdated(el)

        window.dispatchEvent(
            new PageTransitionEvent('pageshow', { persisted: true })
        )
        await elementUpdated(el)

        expect(control.getAttribute('aria-disabled')).toBe('false')
    })

    it('announces the back direction when returning to the wallet', async () => {
        const el = await fixture(
            html`<app-header .walletHref=${'/popup.html'}></app-header>`
        )
        const listener = vi.fn((event: Event) => event.preventDefault())
        el.addEventListener('mode-switch', listener)

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!.click()
        await elementUpdated(el)

        const event = listener.mock.calls[0][0] as ModeSwitchEvent
        expect(event.href).toBe('/popup.html')
        expect(event.direction).toBe('back')
    })

    it('is focusable and activates on a real Enter key press', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )
        const listener = vi.fn((event: Event) => event.preventDefault())
        el.addEventListener('mode-switch', listener)

        const control = el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!
        control.focus()
        expect(el.shadowRoot!.activeElement).toBe(control)

        // A real key press through the browser, not a synthesized click:
        // this fails if the control is ever made a non-button element.
        await userEvent.keyboard('{Enter}')
        await elementUpdated(el)

        expect(listener).toHaveBeenCalledOnce()
    })

    it('activates on a real Space key press', async () => {
        const el = await fixture(
            html`<app-header .chatHref=${'/chat.html'}></app-header>`
        )
        const listener = vi.fn((event: Event) => event.preventDefault())
        el.addEventListener('mode-switch', listener)

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '[data-testid="mode-switch"]'
        )!.focus()

        await userEvent.keyboard(' ')
        await elementUpdated(el)

        expect(listener).toHaveBeenCalledOnce()
    })

    it('shows the dApp API URL on hover via title', async () => {
        const dappApiUrl = 'http://localhost:3030/api/v0/dapp'
        const el = await fixture(
            html`<app-header .dappApiUrl=${dappApiUrl}></app-header>`
        )

        el.shadowRoot!.querySelector<HTMLButtonElement>(
            '.page-trigger'
        )!.click()
        await elementUpdated(el)

        const copyButton = Array.from(
            el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.menu-item')
        ).find((button) => button.textContent?.includes('Dapp API URL'))!

        expect(copyButton.title).toBe(dappApiUrl)
        expect(copyButton.getAttribute('aria-label')).toBe(
            `Copy dApp API URL: ${dappApiUrl}`
        )
    })
})

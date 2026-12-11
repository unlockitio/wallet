// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { css, html, nothing } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { BaseElement } from '../internal/base-element'
import { toRelPath } from '../routing'
import { menuIcon, clipboardIcon } from '../icons'
import cantonLogo from '../../images/logos/canton-logo.png'

export class LogoutEvent extends Event {
    constructor() {
        super('logout', { bubbles: true, composed: true })
    }
}

export class CopyDappApiUrlEvent extends Event {
    constructor() {
        super('copy-dapp-api-url', { bubbles: true, composed: true })
    }
}

/**
 * Announced just before the header navigates between the wallet and chat
 * modes. The visible animation is a native cross-document view transition
 * owned by the destination documents' own CSS, so a host needs this only to
 * observe the switch, or to cancel it with preventDefault() and navigate
 * itself. A host that does nothing gets a plain, immediate navigation.
 */
export class ModeSwitchEvent extends Event {
    constructor(
        readonly href: string,
        readonly direction: 'forward' | 'back'
    ) {
        super('mode-switch', {
            bubbles: true,
            composed: true,
            cancelable: true,
        })
    }
}

@customElement('app-header')
export class AppHeader extends BaseElement {
    @property({ type: String }) iconSrc: string = 'images/icon.png'
    @property({ type: String }) networkName: string = 'No network connected'
    @property({ type: Boolean }) networkConnected = false
    @property({ type: String }) dappApiUrl: string = ''
    /**
     * Target for the visible Chat mode control. The control is only rendered
     * when a host sets this, so surfaces without a chat page (the remote web
     * UI) show no mode control. The host supplies the href because only it
     * knows how its own routes map to pages.
     */
    @property({ type: String }) chatHref: string = ''
    /**
     * Target for the visible Wallet mode control, set by the chat page so the
     * same control navigates back. A host that sets both gets the wallet
     * destination, because the chat surface is the one that returns.
     */
    @property({ type: String }) walletHref: string = ''

    @state() private menuOpen = false
    /** Latched on the first activation, so rapid clicks navigate once. */
    @state() private switching = false
    @state() private darkMode = localStorage.getItem('theme') === 'dark'

    static styles = [
        BaseElement.styles,
        css`
            :host {
                display: block;
                width: 100%;
                background: var(--wg-surface);
                border-bottom: 1px solid var(--wg-border);
                position: sticky;
                top: 0;
                z-index: 1000;
                color: var(--wg-text);
            }

            header {
                position: relative;
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
                align-items: center;
                gap: 0.5rem;
                padding: 0.4rem 0.65rem;
                min-height: 40px;
            }

            .brand {
                justify-self: start;
                border: none;
                background: transparent;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                padding: 0;
                flex: 0 0 auto;
            }

            .brand img {
                width: 24px;
                height: 24px;
                object-fit: contain;
                display: block;
            }

            .network-pill {
                justify-self: center;
                min-width: 0;
                width: auto;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 0.45rem;
                padding: 0.26rem 0.55rem;
                line-height: 1;
                max-width: min(52vw, 420px);
            }

            .status-dot {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                flex: 0 0 auto;
                align-self: center;
            }

            .status-dot.online {
                background: var(--wg-success);
                box-shadow: 0 0 0 1.5px rgba(var(--wg-success-rgb), 0.18);
            }

            .status-dot.offline {
                background: var(--wg-text-secondary);
                opacity: 0.7;
            }

            .network-name {
                display: inline-flex;
                align-items: center;
                font-size: var(--wg-font-size-sm);
                font-weight: var(--wg-font-weight-medium);
                color: var(--wg-text);
                line-height: 1;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                max-width: min(36vw, 280px);
            }

            .header-end {
                justify-self: end;
                display: inline-flex;
                align-items: center;
                gap: 0.25rem;
                min-width: 0;
            }

            /*
             * The mode control is a primary header action, not a menu entry:
             * it names the current mode and the destination so the label alone
             * says where activating it goes.
             */
            .mode-switch {
                display: inline-flex;
                align-items: center;
                gap: 0.3rem;
                border: 1px solid var(--wg-border);
                border-radius: 999px;
                background: var(--wg-surface);
                color: var(--wg-text);
                padding: 0.22rem 0.5rem;
                font-size: var(--wg-font-size-sm);
                font-weight: var(--wg-font-weight-semibold);
                line-height: 1;
                cursor: pointer;
                max-width: 150px;
            }

            .mode-switch:hover {
                background: rgba(var(--wg-accent-rgb), 0.1);
            }

            .mode-switch:focus-visible {
                outline: 2px solid var(--wg-accent);
                outline-offset: 1px;
            }

            .mode-current {
                color: var(--wg-text-secondary);
                font-weight: var(--wg-font-weight-medium);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }

            .mode-arrow {
                color: var(--wg-text-secondary);
                flex: 0 0 auto;
            }

            .mode-destination {
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }

            /* Compact popup widths keep the destination, drop the origin. */
            @media (max-width: 360px) {
                .mode-current,
                .mode-arrow {
                    display: none;
                }
            }

            .menu-wrap {
                position: relative;
            }

            .page-trigger {
                border: none;
                background: var(--wg-surface);
                color: var(--wg-text);
                padding: 0.3rem 0.55rem;
                display: inline-flex;
                align-items: center;
                gap: 0.3rem;
                font-size: var(--wg-font-size-sm);
                font-weight: var(--wg-font-weight-semibold);
                cursor: pointer;
                min-width: 0;
                max-width: 180px;
            }

            .page-trigger-icon {
                display: inline-flex;
                transition: transform 0.2s ease;
            }

            .page-trigger-icon.open {
                transform: rotate(180deg);
            }

            .dropdown {
                position: absolute;
                top: calc(100% + 8px);
                right: 0;
                min-width: 220px;
                max-width: min(92vw, 280px);
                background: var(--menu-bg, var(--wg-surface));
                border: 1px solid var(--wg-border);
                border-radius: var(--wg-radius-lg);
                box-shadow: var(--wg-shadow-md);
                padding: var(--wg-space-2);
                opacity: 0;
                transform: translateY(-4px);
                pointer-events: none;
                transition:
                    opacity 0.15s ease,
                    transform 0.15s ease;
            }

            .dropdown.open {
                opacity: 1;
                transform: translateY(0);
                pointer-events: auto;
            }

            .menu-item {
                width: 100%;
                text-align: left;
                border: none;
                border-radius: var(--wg-radius-md);
                background: transparent;
                color: var(--wg-text);
                font-size: var(--wg-font-size-sm);
                padding: 0.5rem 0.6rem;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: var(--wg-space-3);
            }

            .menu-item-with-icon {
                justify-content: space-between;
                gap: var(--wg-space-2);
            }

            .menu-item-icon {
                display: inline-flex;
                align-items: center;
                flex-shrink: 0;
            }

            .menu-item:hover {
                background: rgba(var(--wg-accent-rgb), 0.1);
            }

            .menu-divider {
                height: 1px;
                background: var(--wg-border);
                margin: var(--wg-space-2) 0;
            }
        `,
    ]

    connectedCallback() {
        super.connectedCallback()
        this.updateThemeAttribute()
        document.addEventListener('click', this.handleOutsideClick)
        window.addEventListener('pageshow', this.handlePageShow)
    }

    disconnectedCallback() {
        document.removeEventListener('click', this.handleOutsideClick)
        window.removeEventListener('pageshow', this.handlePageShow)
        super.disconnectedCallback()
    }

    private handleOutsideClick = (event: MouseEvent) => {
        if (!this.menuOpen) return

        const path = event.composedPath()
        if (!path.includes(this)) {
            this.menuOpen = false
        }
    }

    private updateThemeAttribute() {
        if (this.darkMode) {
            this.setAttribute('theme', 'dark')
        } else {
            this.removeAttribute('theme')
        }
    }

    private toggleMenu(event: Event) {
        event.stopPropagation()
        this.menuOpen = !this.menuOpen
    }

    private navigateTo(route: string) {
        this.menuOpen = false
        window.location.href = toRelPath(route)
    }

    /**
     * The mode this header is showing, and where activating the control goes.
     * A host sets exactly one href per surface: the wallet pages set chatHref,
     * the chat page sets walletHref. Returning to the wallet wins when a host
     * sets both, because only the chat surface returns.
     */
    private get modeTarget(): {
        current: string
        destination: string
        href: string
        direction: 'forward' | 'back'
    } | null {
        if (this.walletHref) {
            return {
                current: 'Chat',
                destination: 'Wallet',
                href: this.walletHref,
                direction: 'back',
            }
        }
        if (this.chatHref) {
            return {
                current: 'Wallet',
                destination: 'Chat',
                href: this.chatHref,
                direction: 'forward',
            }
        }
        return null
    }

    /**
     * Navigate to an href the host already resolved, bypassing the shared
     * route mapping, because the chat page is extension-only.
     *
     * Repeated activation must not navigate twice, so the first activation
     * latches. A host may cancel the event and navigate itself.
     */
    private switchMode(target: {
        href: string
        direction: 'forward' | 'back'
    }) {
        if (this.switching) return
        this.switching = true
        this.menuOpen = false

        const event = new ModeSwitchEvent(target.href, target.direction)
        const proceed = this.dispatchEvent(event)
        if (proceed) {
            window.location.href = target.href
            return
        }

        // A host that cancels owns the navigation, so this header may still
        // be here afterwards: release the latch so the control keeps working.
        this.switching = false
    }

    /**
     * Release the latch when this document is restored from the back/forward
     * cache. The page was never replaced, so without this the control would
     * stay latched after a back navigation and refuse to switch again.
     */
    private handlePageShow = (event: PageTransitionEvent) => {
        if (event.persisted) {
            this.switching = false
        }
    }

    private logout() {
        this.menuOpen = false
        this.dispatchEvent(new LogoutEvent())
    }

    private copyDappApiUrl() {
        this.menuOpen = false
        this.dispatchEvent(new CopyDappApiUrlEvent())
    }

    render() {
        return html`
            <header>
                <button
                    class="brand"
                    type="button"
                    aria-label="Go to home"
                    @click=${() => this.navigateTo('/')}
                >
                    <img src=${cantonLogo} alt="Canton logo" />
                </button>

                <div
                    class="network-pill"
                    title=${this.networkName}
                    data-testid="network-status-${this.networkConnected ? 'connected' : 'disconnected'}"
                >
                    <span
                        class="status-dot ${
                            this.networkConnected ? 'online' : 'offline'
                        }"
                    ></span>
                    <span class="network-name">${this.networkName}</span>
                </div>

                <div class="header-end">
                    ${this.renderModeSwitch()}
                    <div class="menu-wrap">
                        <button
                            class="page-trigger"
                            type="button"
                            aria-haspopup="menu"
                            aria-expanded=${this.menuOpen}
                            @click=${this.toggleMenu}
                        >
                            <span
                                class="page-trigger-icon ${
                                    this.menuOpen ? 'open' : ''
                                }"
                            >
                                ${menuIcon}
                            </span>
                        </button>

                        <div class="dropdown ${this.menuOpen ? 'open' : ''}">
                            <button
                                type="button"
                                class="menu-item"
                                @click=${() => this.navigateTo('/parties/')}
                            >
                                <span>Parties</span>
                            </button>
                            <button
                                type="button"
                                class="menu-item"
                                @click=${() => this.navigateTo('/activities/')}
                            >
                                <span>Activities</span>
                            </button>
                            <button
                                type="button"
                                class="menu-item"
                                @click=${() => this.navigateTo('/networks/')}
                            >
                                <span>Networks</span>
                            </button>
                            <button
                                type="button"
                                class="menu-item"
                                @click=${() => this.navigateTo('/api-keys/')}
                            >
                                <span>API Keys</span>
                            </button>
                            <button
                                type="button"
                                class="menu-item"
                                @click=${() =>
                                    this.navigateTo('/identity-providers/')}
                            >
                                <span>Identity Providers</span>
                            </button>
                            <button
                                type="button"
                                class="menu-item menu-item-with-icon"
                                title=${this.dappApiUrl || 'Copy dApp API URL'}
                                aria-label=${
                                    this.dappApiUrl
                                        ? `Copy dApp API URL: ${this.dappApiUrl}`
                                        : 'Copy dApp API URL'
                                }
                                @click=${this.copyDappApiUrl}
                            >
                                <span>Dapp API URL</span>
                                <span class="menu-item-icon" aria-hidden="true"
                                    >${clipboardIcon}</span
                                >
                            </button>

                            <div class="menu-divider"></div>

                            <button
                                type="button"
                                class="menu-item"
                                @click=${this.logout}
                            >
                                <span>Logout</span>
                            </button>
                        </div>
                    </div>
                </div>
            </header>
        `
    }

    /**
     * The visible mode control. Both the current mode and the destination are
     * named, so the label says where activating it goes; the accessible name
     * carries the same pair when the compact layout hides the origin.
     */
    private renderModeSwitch() {
        const target = this.modeTarget
        if (!target) return nothing

        // The accessible name starts with the visible text, so speech input
        // that says what is on screen still matches it (label in name).
        const label = `${target.current} → ${target.destination}, switch to ${target.destination} mode`

        return html`<button
            type="button"
            class="mode-switch"
            data-testid="mode-switch"
            data-mode-destination=${target.destination.toLowerCase()}
            aria-label=${label}
            title=${label}
            aria-disabled=${this.switching ? 'true' : 'false'}
            @click=${() => this.switchMode(target)}
        >
            <span class="mode-current">${target.current}</span>
            <span class="mode-arrow" aria-hidden="true">→</span>
            <span class="mode-destination">${target.destination}</span>
        </button>`
    }
}

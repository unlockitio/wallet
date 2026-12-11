// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Action panels resize between documents, aborting native view transitions.
 * Only those panels use this bounded exit/entry fallback; tabs stay native.
 * Storage contains a short-lived, consume-once presentation hint, never a
 * preference, conversation or credential.
 */
// Reduced motion has one answer for both the native path and this fallback.
import { prefersReducedMotion as reducedMotion } from './mode-transition'

const KEY = 'wallet:popup-mode-arrival'
const MAX_AGE = 2000
export const EXIT_MS = 100
export type Direction = 'forward' | 'back'

interface ExtensionWindow extends Window {
    chrome?: {
        extension?: { getViews?: (filter: { type: 'popup' }) => Window[] }
    }
}

export function isActionPopup(): boolean {
    try {
        return (
            (window as ExtensionWindow).chrome?.extension
                ?.getViews?.({ type: 'popup' })
                .includes(window) === true
        )
    } catch {
        return false
    }
}

export function preparePopupMode(): void {
    if (!isActionPopup()) return
    document.documentElement.dataset.actionPopup = 'true'
    // Opt the real action panel out entirely, not merely its root snapshot:
    // Chrome otherwise still starts a transition and rejects it on resize.
    //
    // This is self-contained: it injects its own opt-out and does not rely on
    // any document's `@view-transition` opt-in being present or absent. It is
    // still required for the documents that do opt in (Chat, Parties, Create
    // Party), because they also render inside the action panel.
    const style = document.createElement('style')
    style.textContent = '@view-transition { navigation: none; }'
    document.head.appendChild(style)
}

/** Resolve and validate against the current origin before storing metadata. */
export function rememberPopupArrival(
    href: string,
    direction: Direction,
    now = Date.now()
): void {
    try {
        const target = new URL(href, window.location.href)
        const current = new URL(window.location.href)
        if (
            target.protocol !== current.protocol ||
            target.host !== current.host
        )
            return
        sessionStorage.setItem(
            KEY,
            JSON.stringify({ path: target.pathname, direction, at: now })
        )
    } catch {
        // Storage is best effort; navigation never depends on it.
    }
}

export function consumePopupArrival(now = Date.now()): Direction | null {
    try {
        const raw = sessionStorage.getItem(KEY)
        sessionStorage.removeItem(KEY)
        if (!raw) return null
        const hint: unknown = JSON.parse(raw)
        if (!hint || typeof hint !== 'object') return null
        const data = hint as Record<string, unknown>
        if (data.path !== window.location.pathname) return null
        if (data.direction !== 'forward' && data.direction !== 'back')
            return null
        if (typeof data.at !== 'number' || !Number.isFinite(data.at))
            return null
        const age = now - data.at
        if (age < 0 || age > MAX_AGE) return null
        return data.direction
    } catch {
        return null
    }
}

/**
 * Latch belongs to the host. A timer guarantees navigation even when an
 * animation event never fires. Reduced motion navigates synchronously.
 */
export function leavePopupMode(
    href: string,
    direction: Direction,
    navigate: (href: string) => void
): void {
    rememberPopupArrival(href, direction)
    if (reducedMotion()) {
        navigate(href)
        return
    }
    document.documentElement.dataset.modeExit = direction
    window.setTimeout(() => navigate(href), EXIT_MS)
}

/** Returns deliberate-arrival evidence independently of motion preference. */
export function enterPopupMode(): boolean {
    const direction = consumePopupArrival()
    if (!direction) return false
    if (!reducedMotion()) {
        document.documentElement.dataset.modeEntry = direction
    }
    return true
}

preparePopupMode()

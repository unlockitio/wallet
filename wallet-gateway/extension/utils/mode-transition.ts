// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Arrival handling for the wallet/chat mode switch.
 *
 * In tabs, the animation is a native cross-document view transition declared
 * in CSS by the wallet documents that participate: Chat, Parties and Create
 * Party. Action panels use popup-mode-transition.ts instead, because their
 * resizing aborts native snapshots. The browser captures the outgoing page,
 * so the old view visibly leaves while the new one arrives; no script drives
 * the animation and nothing is stored between the two documents.
 *
 * Direction is declared in CSS: each document carries `data-mode` on its
 * <html> element, and the arriving document styles both the outgoing and the
 * incoming snapshot.
 *
 * The mode switch is the wallet/chat boundary, and only that boundary. Those
 * documents opt in as a group, so the browser would also transition a
 * wallet-to-wallet navigation such as Parties to Create Party. This module
 * compares the previous document's mode with this one and, when they match,
 * skips the animation and reports "not a switch", so an ordinary wallet
 * navigation neither slides nor steals focus.
 *
 * What it answers for the arriving page is therefore: was this arrival a
 * deliberate crossing of the wallet/chat boundary? The answer drives focus,
 * and nothing else.
 *
 * Detection is deliberately independent of whether anything animated: under
 * reduced motion the CSS removes the movement but the transition still
 * happens, so focus still moves.
 */

/** The transition observed for this document, if any. */
let observedArrival: boolean | null = null

/** True once the answer has been handed out, so focus moves at most once. */
let arrivalConsumed = false

interface ViewTransitionLike {
    skipTransition?: () => void
}

interface PageRevealEventLike extends Event {
    viewTransition?: ViewTransitionLike | null
}

interface DocumentWithTransition extends Document {
    activeViewTransition?: ViewTransitionLike | null
}

/** The two modes a document can belong to, as declared by `data-mode`. */
export type DocumentMode = 'wallet' | 'chat'

/**
 * The mode of a URL, decided by the document it addresses.
 *
 * Only the chat document is chat mode; every other participating document is
 * wallet mode. An unparsable URL yields null, which is treated as "unknown"
 * and never as a same-mode match.
 */
export function modeOfUrl(url: string | null | undefined): DocumentMode | null {
    if (!url) return null
    try {
        const { pathname } = new URL(url)
        return pathname.endsWith('/chat.html') ? 'chat' : 'wallet'
    } catch {
        return null
    }
}

/** This document's own mode, from the `data-mode` attribute the HTML sets. */
function currentDocumentMode(): DocumentMode | null {
    try {
        const declared = document.documentElement?.dataset?.mode
        return declared === 'chat' || declared === 'wallet' ? declared : null
    } catch {
        return null
    }
}

/**
 * The mode of the document this navigation came from, or null when it cannot
 * be determined. Null keeps the default behaviour rather than suppressing it.
 */
function previousDocumentMode(): DocumentMode | null {
    try {
        const activation = (
            window as Window & {
                navigation?: { activation?: { from?: { url?: string | null } } }
            }
        ).navigation?.activation
        return modeOfUrl(activation?.from?.url)
    } catch {
        return null
    }
}

/**
 * True when this navigation stayed inside one mode, such as Parties to
 * Create Party. Unknown origins are not treated as same-mode, so a genuine
 * switch is never suppressed by missing information.
 */
export function isSameModeNavigation(): boolean {
    const from = previousDocumentMode()
    if (from === null) return false
    const to = currentDocumentMode()
    if (to === null) return false
    return from === to
}

/**
 * Start listening for this document's reveal.
 *
 * Called at module import time, which runs before the browser's first
 * rendering opportunity, so the event is not missed. A browser without
 * cross-document view transitions never fires it, and `modeArrival()` then
 * falls back to the live transition and finally to "not a switch".
 */
function observeArrival(): void {
    // This module is loaded from a deferred module script, which can run
    // after `pagereveal` has already fired, so take a snapshot first: the
    // transition is still active at this point in the document's life.
    if (hasActiveTransition()) {
        if (isSameModeNavigation()) {
            // Too late to prevent it starting, but not too late to drop the
            // animation and the focus move.
            skipActiveTransition()
            observedArrival = false
        } else {
            observedArrival = true
        }
    }

    try {
        window.addEventListener(
            'pagereveal',
            (event: Event) => {
                const reveal = event as PageRevealEventLike
                const transition = reveal.viewTransition
                if (transition == null) return

                if (isSameModeNavigation()) {
                    // A wallet-to-wallet navigation: no slide, no focus move.
                    try {
                        transition.skipTransition?.()
                    } catch {
                        // Skipping is presentation only; ignore failures.
                    }
                    observedArrival = false
                    return
                }

                observedArrival = true
            },
            { once: true }
        )
    } catch {
        // No window, or listeners unavailable: fall back when asked.
    }
}

/** Drop the animation of a transition that already started. */
function skipActiveTransition(): void {
    try {
        ;(
            document as DocumentWithTransition
        ).activeViewTransition?.skipTransition?.()
    } catch {
        // Presentation only.
    }
}

observeArrival()

/**
 * How this document was reached. A deliberate switch is an ordinary
 * navigation; a reload or a back/forward restore is not, and must not move
 * focus even though the browser may still run a transition for it.
 */
function isFreshNavigation(): boolean {
    try {
        const [entry] = performance.getEntriesByType('navigation')
        const type = (entry as PerformanceNavigationTiming | undefined)?.type
        return type === undefined || type === 'navigate'
    } catch {
        return true
    }
}

/** True when a cross-document transition is still running right now. */
function hasActiveTransition(): boolean {
    try {
        return (document as DocumentWithTransition).activeViewTransition != null
    } catch {
        return false
    }
}

/**
 * Whether this document was entered by a deliberate mode switch.
 *
 * Reports the reveal event when it was seen, and otherwise whether a
 * transition is active, which covers a listener that was registered late. A
 * direct visit, a reload and a browser without the feature all report false.
 */
export function arrivedByModeSwitch(): boolean {
    const transitioned =
        observedArrival !== null ? observedArrival : hasActiveTransition()
    // A reload or a back/forward restore can also transition, but it is not
    // a deliberate switch, so it must not take focus.
    return transitioned && isFreshNavigation()
}

/**
 * Answer once per document, so a later re-render does not move focus again.
 */
export function consumeModeArrival(): boolean {
    if (arrivalConsumed) return false
    arrivalConsumed = true
    return arrivedByModeSwitch()
}

/** True when the user asked for reduced motion, and false on an unknown answer. */
export function prefersReducedMotion(): boolean {
    try {
        return (
            window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ===
            true
        )
    } catch {
        return false
    }
}

/**
 * Move keyboard focus to the arriving page's heading.
 *
 * Returns the element that received focus, or null when there was nothing to
 * focus. The heading is made programmatically focusable only if it is not
 * already, and it is never added to the tab order.
 */
export function focusModeHeading(
    heading: HTMLElement | null
): HTMLElement | null {
    if (!heading) return null
    if (!heading.hasAttribute('tabindex')) {
        heading.setAttribute('tabindex', '-1')
    }
    heading.focus()
    return heading
}

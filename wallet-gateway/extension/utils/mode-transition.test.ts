// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeWindow {
    matchMedia?: (query: string) => { matches: boolean }
    location?: { pathname: string }
    navigation?: { activation?: { from?: { url?: string | null } | null } }
    addEventListener: (
        type: string,
        listener: (event: Event) => void,
        options?: unknown
    ) => void
}

/** Listeners registered by the module under test, by event type. */
let listeners: Map<string, (event: Event) => void>

/**
 * Report a navigation type, keeping the real performance object otherwise:
 * the test runner needs performance.now().
 */
function stubNavigationType(type: string | 'throw') {
    vi.spyOn(performance, 'getEntriesByType').mockImplementation(() => {
        if (type === 'throw') throw new Error('unavailable')
        return [{ type } as unknown as PerformanceEntry]
    })
}

function installWindow(overrides: Partial<FakeWindow> = {}) {
    listeners = new Map()
    const fake: FakeWindow = {
        matchMedia: () => ({ matches: false }),
        location: { pathname: '/chat.html' },
        addEventListener: (type, listener) => {
            listeners.set(type, listener)
        },
        ...overrides,
    }
    vi.stubGlobal('window', fake)
    // By default this document is chat mode, so a wallet origin is a genuine
    // mode switch. Tests that need a same-mode navigation override the pair.
    vi.stubGlobal('document', {
        documentElement: { dataset: { mode: 'chat' } },
    })
    // Default: an ordinary navigation, which is what a switch is. The rest
    // of the real performance object stays, because the test runner uses it.
    stubNavigationType('navigate')
}

/**
 * Describe where this navigation came from and which document it landed on,
 * mirroring navigation.activation.from and the document's data-mode.
 */
function installModePair(
    fromUrl: string | null,
    toMode: 'wallet' | 'chat' | undefined,
    documentExtras: Record<string, unknown> = {}
) {
    installWindow({
        navigation: { activation: { from: fromUrl ? { url: fromUrl } : null } },
    })
    vi.stubGlobal('document', {
        documentElement: { dataset: toMode ? { mode: toMode } : {} },
        ...documentExtras,
    })
}

/** Fresh module instance, so import-time registration is observable. */
async function loadModule() {
    vi.resetModules()
    return import('./mode-transition')
}

/** Fire the document reveal the browser would fire, with or without a transition. */
function fireReveal(transition: unknown) {
    const listener = listeners.get('pagereveal')
    if (!listener) throw new Error('module did not listen for pagereveal')
    listener({ viewTransition: transition } as unknown as Event)
}

describe('mode boundary detection', () => {
    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
        vi.resetModules()
    })

    it('classifies a URL by the document it addresses', async () => {
        installWindow()
        const mod = await loadModule()

        expect(mod.modeOfUrl('chrome-extension://abc/chat.html')).toBe('chat')
        expect(mod.modeOfUrl('chrome-extension://abc/parties.html')).toBe(
            'wallet'
        )
        expect(mod.modeOfUrl('chrome-extension://abc/parties-add.html')).toBe(
            'wallet'
        )
        expect(mod.modeOfUrl('chrome-extension://abc/popup.html')).toBe(
            'wallet'
        )
        // Unknown origin must not be mistaken for a same-mode match.
        expect(mod.modeOfUrl(null)).toBeNull()
        expect(mod.modeOfUrl('not a url')).toBeNull()
    })

    it('treats parties to parties-add as the same mode', async () => {
        installModePair('chrome-extension://abc/parties.html', 'wallet')
        const mod = await loadModule()

        expect(mod.isSameModeNavigation()).toBe(true)
    })

    it('treats parties to chat as a mode switch', async () => {
        installModePair('chrome-extension://abc/parties.html', 'chat')
        const mod = await loadModule()

        expect(mod.isSameModeNavigation()).toBe(false)
    })

    it('treats chat to parties as a mode switch', async () => {
        installModePair('chrome-extension://abc/chat.html', 'wallet')
        const mod = await loadModule()

        expect(mod.isSameModeNavigation()).toBe(false)
    })

    it('does not claim same mode when the origin or target is unknown', async () => {
        installModePair(null, 'wallet')
        const noOrigin = await loadModule()
        expect(noOrigin.isSameModeNavigation()).toBe(false)

        installModePair('chrome-extension://abc/parties.html', undefined)
        const noTarget = await loadModule()
        expect(noTarget.isSameModeNavigation()).toBe(false)
    })

    it('skips the animation and reports no switch within one mode', async () => {
        installModePair('chrome-extension://abc/parties.html', 'wallet')
        const mod = await loadModule()
        const skipTransition = vi.fn()

        fireReveal({ skipTransition })

        // The slide is dropped and focus must not move for parties→parties-add.
        expect(skipTransition).toHaveBeenCalledOnce()
        expect(mod.arrivedByModeSwitch()).toBe(false)
        expect(mod.consumeModeArrival()).toBe(false)
    })

    it('keeps the animation and the focus move across the boundary', async () => {
        installModePair('chrome-extension://abc/parties.html', 'chat')
        const mod = await loadModule()
        const skipTransition = vi.fn()

        fireReveal({ skipTransition })

        expect(skipTransition).not.toHaveBeenCalled()
        expect(mod.arrivedByModeSwitch()).toBe(true)
        expect(mod.consumeModeArrival()).toBe(true)
    })

    it('skips a same-mode transition already running at import time', async () => {
        const skipTransition = vi.fn()
        installModePair('chrome-extension://abc/parties.html', 'wallet', {
            activeViewTransition: { skipTransition },
        })

        const mod = await loadModule()

        expect(skipTransition).toHaveBeenCalledOnce()
        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('still reports a switch when skipTransition throws', async () => {
        installModePair('chrome-extension://abc/parties.html', 'wallet')
        const mod = await loadModule()

        fireReveal({
            skipTransition: () => {
                throw new Error('unsupported')
            },
        })

        // Skipping is presentation only: the classification must still hold.
        expect(mod.arrivedByModeSwitch()).toBe(false)
    })
})

describe('mode arrival detection', () => {
    beforeEach(() => {
        installWindow()
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
        vi.resetModules()
    })

    it('listens for the document reveal at import time', async () => {
        installWindow()
        await loadModule()

        // Registering later than the first rendering opportunity would miss
        // the event, so the listener must exist on import.
        expect(listeners.has('pagereveal')).toBe(true)
    })

    it('reports a deliberate switch when the reveal carries a transition', async () => {
        const mod = await loadModule()
        fireReveal({ finished: Promise.resolve() })

        expect(mod.arrivedByModeSwitch()).toBe(true)
    })

    it('reports a direct entry when the reveal carries no transition', async () => {
        const mod = await loadModule()
        fireReveal(null)

        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('reports a direct entry when no reveal happens at all', async () => {
        const mod = await loadModule()

        // A browser without cross-document view transitions, or a plain visit.
        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('falls back to the active transition when the reveal was missed', async () => {
        vi.stubGlobal('document', { activeViewTransition: {} })
        const mod = await loadModule()

        expect(mod.arrivedByModeSwitch()).toBe(true)
    })

    it('treats a throwing document as a direct entry', async () => {
        vi.stubGlobal('document', {
            get activeViewTransition(): unknown {
                throw new Error('blocked')
            },
        })
        const mod = await loadModule()

        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('survives a window without listener support', async () => {
        installWindow({
            addEventListener: () => {
                throw new Error('unavailable')
            },
        })

        const mod = await loadModule()
        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('reports a reload as not a deliberate switch', async () => {
        // A reload between the two opted-in documents still transitions, but
        // focus must stay where the user left it.
        stubNavigationType('reload')
        const mod = await loadModule()
        fireReveal({ finished: Promise.resolve() })

        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('reports a back/forward restore as not a deliberate switch', async () => {
        stubNavigationType('back_forward')
        const mod = await loadModule()
        fireReveal({ finished: Promise.resolve() })

        expect(mod.arrivedByModeSwitch()).toBe(false)
    })

    it('treats unavailable navigation timing as an ordinary navigation', async () => {
        stubNavigationType('throw')
        const mod = await loadModule()
        fireReveal({ finished: Promise.resolve() })

        expect(mod.arrivedByModeSwitch()).toBe(true)
    })

    it('detects a transition that already started before this module ran', async () => {
        // The module is loaded from a deferred script, so pagereveal may
        // have fired already; the active transition is the evidence.
        vi.stubGlobal('document', { activeViewTransition: {} })
        const mod = await loadModule()

        expect(mod.arrivedByModeSwitch()).toBe(true)
    })

    it('answers only once, so focus does not move on a later render', async () => {
        const mod = await loadModule()
        fireReveal({ finished: Promise.resolve() })

        expect(mod.consumeModeArrival()).toBe(true)
        expect(mod.consumeModeArrival()).toBe(false)
        expect(mod.consumeModeArrival()).toBe(false)
    })

    it('detects the switch independently of the motion preference', async () => {
        // Reduced motion removes the animation in CSS, but the transition
        // still happens, so focus must still move.
        installWindow({ matchMedia: () => ({ matches: true }) })
        const mod = await loadModule()
        fireReveal({ finished: Promise.resolve() })

        expect(mod.prefersReducedMotion()).toBe(true)
        expect(mod.consumeModeArrival()).toBe(true)
    })

    it('treats an unavailable motion query as no preference', async () => {
        installWindow({ matchMedia: undefined })
        const mod = await loadModule()

        expect(mod.prefersReducedMotion()).toBe(false)
    })

    it('treats a throwing motion query as no preference', async () => {
        installWindow({
            matchMedia: () => {
                throw new Error('blocked')
            },
        })
        const mod = await loadModule()

        expect(mod.prefersReducedMotion()).toBe(false)
    })
})

describe('mode heading focus', () => {
    beforeEach(() => {
        installWindow()
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.resetModules()
    })

    /** Minimal focusable stand-in for the node environment. */
    function fakeHeading(attributes: Record<string, string> = {}) {
        const attrs = new Map(Object.entries(attributes))
        let focused = false
        return {
            hasAttribute: (name: string) => attrs.has(name),
            setAttribute: (name: string, value: string) => {
                attrs.set(name, value)
            },
            getAttribute: (name: string) => attrs.get(name) ?? null,
            focus: () => {
                focused = true
            },
            get wasFocused() {
                return focused
            },
        } as unknown as HTMLElement & { wasFocused: boolean }
    }

    it('focuses the heading and makes it programmatically focusable', async () => {
        const mod = await loadModule()
        const heading = fakeHeading()

        expect(mod.focusModeHeading(heading)).toBe(heading)
        expect(heading.wasFocused).toBe(true)
        // -1 keeps it out of the tab order while allowing focus().
        expect(heading.getAttribute('tabindex')).toBe('-1')
    })

    it('keeps an existing tabindex untouched', async () => {
        const mod = await loadModule()
        const heading = fakeHeading({ tabindex: '0' })

        mod.focusModeHeading(heading)
        expect(heading.getAttribute('tabindex')).toBe('0')
    })

    it('does nothing when there is no heading', async () => {
        const mod = await loadModule()

        expect(mod.focusModeHeading(null)).toBeNull()
    })
})

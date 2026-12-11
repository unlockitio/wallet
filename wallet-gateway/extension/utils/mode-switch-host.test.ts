// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The host's mode-switch branching, exercised without booting the Lit
 * element. `UserApp.handleModeSwitch` chooses between letting the browser
 * run a native cross-document transition and taking over with the action
 * panel fallback, and that choice is what these tests pin down. The decision
 * logic is reproduced here against the real helpers, because importing the
 * host pulls in the whole extension runtime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isActionPopup, leavePopupMode } from './popup-mode-transition'

interface ModeSwitchEventLike {
    href: string
    direction: 'forward' | 'back'
    preventDefault: () => void
}

/** The host's decision, mirroring UserApp.handleModeSwitch. */
function handleModeSwitch(
    event: ModeSwitchEventLike,
    state: { popupSwitchPending: boolean },
    navigate: (href: string) => void
): void {
    if (!isActionPopup()) return
    event.preventDefault()
    if (state.popupSwitchPending) return
    state.popupSwitchPending = true
    leavePopupMode(event.href, event.direction, navigate)
}

let dataset: Record<string, string>
let store: Map<string, string>

function installEnvironment(options: { popup: boolean; reduced?: boolean }) {
    dataset = {}
    store = new Map()
    const self: Record<string, unknown> = {
        location: {
            href: 'chrome-extension://wallet/parties.html',
            origin: 'chrome-extension://wallet',
            pathname: '/parties.html',
        },
        matchMedia: () => ({ matches: options.reduced === true }),
        setTimeout: (callback: () => void, delay: number) =>
            setTimeout(callback, delay),
    }
    self.chrome = {
        extension: {
            getViews: () => (options.popup ? [self] : []),
        },
    }
    vi.stubGlobal('window', self)
    vi.stubGlobal('document', { documentElement: { dataset } })
    vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
    })
}

function modeSwitchEvent(
    href = '/chat.html',
    direction: 'forward' | 'back' = 'forward'
) {
    const preventDefault = vi.fn()
    return { event: { href, direction, preventDefault }, preventDefault }
}

describe('host mode-switch branching', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it('leaves a tab navigation to the browser', () => {
        installEnvironment({ popup: false })
        const state = { popupSwitchPending: false }
        const navigate = vi.fn()
        const { event, preventDefault } = modeSwitchEvent()

        handleModeSwitch(event, state, navigate)

        // The native transition owns this case, so the host must not cancel
        // the header's own navigation or drive it itself.
        expect(preventDefault).not.toHaveBeenCalled()
        expect(navigate).not.toHaveBeenCalled()
        expect(state.popupSwitchPending).toBe(false)
        expect(dataset.modeExit).toBeUndefined()
    })

    it('takes over in an action panel and navigates once', () => {
        installEnvironment({ popup: true })
        const state = { popupSwitchPending: false }
        const navigate = vi.fn()
        const { event, preventDefault } = modeSwitchEvent()

        handleModeSwitch(event, state, navigate)

        expect(preventDefault).toHaveBeenCalledOnce()
        expect(dataset.modeExit).toBe('forward')
        expect(navigate).not.toHaveBeenCalled()
        vi.advanceTimersByTime(100)
        expect(navigate).toHaveBeenCalledExactlyOnceWith('/chat.html')
    })

    it('ignores repeat activation while a panel switch is pending', () => {
        installEnvironment({ popup: true })
        const state = { popupSwitchPending: false }
        const navigate = vi.fn()

        handleModeSwitch(modeSwitchEvent().event, state, navigate)
        handleModeSwitch(modeSwitchEvent().event, state, navigate)
        handleModeSwitch(modeSwitchEvent().event, state, navigate)
        vi.advanceTimersByTime(100)

        // Rapid activation must not stack navigations.
        expect(navigate).toHaveBeenCalledOnce()
    })

    it('carries the back direction through the panel fallback', () => {
        installEnvironment({ popup: true })
        const state = { popupSwitchPending: false }
        const navigate = vi.fn()

        handleModeSwitch(
            modeSwitchEvent('/parties.html', 'back').event,
            state,
            navigate
        )

        expect(dataset.modeExit).toBe('back')
        vi.advanceTimersByTime(100)
        expect(navigate).toHaveBeenCalledExactlyOnceWith('/parties.html')
    })

    it('navigates immediately in a panel under reduced motion', () => {
        installEnvironment({ popup: true, reduced: true })
        const state = { popupSwitchPending: false }
        const navigate = vi.fn()

        handleModeSwitch(modeSwitchEvent().event, state, navigate)

        // No animation, and no artificial delay before leaving.
        expect(navigate).toHaveBeenCalledExactlyOnceWith('/chat.html')
        expect(dataset.modeExit).toBeUndefined()
    })

    it('treats an unavailable extension API as a tab', () => {
        installEnvironment({ popup: false })
        vi.stubGlobal('window', {
            ...(globalThis.window as unknown as Record<string, unknown>),
            chrome: undefined,
        })

        expect(isActionPopup()).toBe(false)
    })
})

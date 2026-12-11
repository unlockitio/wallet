// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    consumePopupArrival,
    enterPopupMode,
    EXIT_MS,
    isActionPopup,
    leavePopupMode,
    rememberPopupArrival,
} from './popup-mode-transition'

let store: Map<string, string>
let dataset: Record<string, string>
let reduced = false

beforeEach(() => {
    store = new Map()
    dataset = {}
    reduced = false
    const fake = {
        location: {
            href: 'chrome-extension://wallet/chat.html',
            origin: 'chrome-extension://wallet',
            pathname: '/chat.html',
        },
        matchMedia: () => ({ matches: reduced }),
        setTimeout: (callback: () => void, delay: number) =>
            setTimeout(callback, delay),
    }
    vi.stubGlobal('window', fake)
    vi.stubGlobal('document', { documentElement: { dataset } })
    vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
    })
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe('popup transition fallback', () => {
    it('does not classify a tab as an action panel', () => {
        expect(isActionPopup()).toBe(false)
    })

    it('rejects cross-origin metadata without writing storage', () => {
        rememberPopupArrival('https://elsewhere.invalid/chat.html', 'forward')
        expect(store.size).toBe(0)
    })

    it('recognizes the actual popup view', () => {
        Object.assign(window, {
            chrome: { extension: { getViews: () => [window] } },
        })
        expect(isActionPopup()).toBe(true)
    })

    it('consumes fresh metadata once', () => {
        rememberPopupArrival('/chat.html', 'forward', 1000)
        expect(consumePopupArrival(1100)).toBe('forward')
        expect(consumePopupArrival(1101)).toBeNull()
    })

    it('rejects stale, future and malformed hints and deletes them', () => {
        for (const raw of [
            'bad json',
            'null',
            '{}',
            JSON.stringify({
                path: '/chat.html',
                direction: 'sideways',
                at: 1000,
            }),
            JSON.stringify({
                path: '/other.html',
                direction: 'back',
                at: 1000,
            }),
            JSON.stringify({ path: '/chat.html', direction: 'back', at: 9000 }),
            JSON.stringify({ path: '/chat.html', direction: 'back', at: 0 }),
        ]) {
            store.set('wallet:popup-mode-arrival', raw)
            expect(consumePopupArrival(4000)).toBeNull()
            expect(store.size).toBe(0)
        }
    })

    it('navigates at the timer bound without animation events', () => {
        vi.useFakeTimers()
        const navigate = vi.fn()
        leavePopupMode('/chat.html', 'forward', navigate)
        expect(dataset.modeExit).toBe('forward')
        expect(navigate).not.toHaveBeenCalled()
        vi.advanceTimersByTime(EXIT_MS)
        expect(navigate).toHaveBeenCalledExactlyOnceWith('/chat.html')
    })

    it('navigates immediately with reduced motion and retains focus evidence', () => {
        reduced = true
        const navigate = vi.fn()
        leavePopupMode('/chat.html', 'forward', navigate)
        expect(navigate).toHaveBeenCalledExactlyOnceWith('/chat.html')
        expect(dataset.modeExit).toBeUndefined()
        expect(enterPopupMode()).toBe(true)
        expect(dataset.modeEntry).toBeUndefined()
        expect(enterPopupMode()).toBe(false)
    })

    it('survives blocked storage and still navigates', () => {
        reduced = true
        vi.stubGlobal('sessionStorage', {
            setItem: () => {
                throw new Error('blocked')
            },
            getItem: () => {
                throw new Error('blocked')
            },
        })
        const navigate = vi.fn()
        leavePopupMode('/chat.html', 'forward', navigate)
        expect(navigate).toHaveBeenCalledOnce()
        expect(consumePopupArrival()).toBeNull()
    })
})

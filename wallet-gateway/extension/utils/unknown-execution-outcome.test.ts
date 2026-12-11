// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import {
    isUnknownExecutionOutcomeError,
    UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME,
    UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX,
    UnknownExecutionOutcomeError,
} from './unknown-execution-outcome.js'

/**
 * These tests drive the real boundary the background/UI split uses: the actual
 * `@webext-core/proxy-service` build, over the actual `@webext-core/messaging`
 * build, over a `chrome.runtime` stand-in that `structuredClone`s the message
 * in both directions exactly as the browser's structured clone does.
 *
 * Only `chrome.runtime` is faked. Everything the signal has to survive — the
 * proxy's argument/return marshalling and messaging's `serializeError`/
 * `deserializeError` round trip — is the shipped library code, so the test
 * fails if an upgrade stops preserving what the signal relies on.
 */

const require = createRequire(import.meta.url)

type ProxyServiceModule = {
    createProxyService: <T>(key: string) => T
    registerService: <T>(key: string, service: T) => () => void
}

async function loadProxyService(): Promise<ProxyServiceModule> {
    return (await import(
        require.resolve('@webext-core/proxy-service')
    )) as ProxyServiceModule
}

type RuntimeListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (response: unknown) => void
) => boolean | undefined

/**
 * `chrome.runtime` stand-in. The clone in both directions is what strips class
 * identity and non-cloneable values at the real boundary, so it must stay.
 */
function installFakeRuntime(): { listeners: RuntimeListener[] } {
    const listeners: RuntimeListener[] = []
    const runtime = {
        id: 'unknown-outcome-test',
        lastError: undefined,
        onMessage: {
            addListener: (fn: RuntimeListener) => listeners.push(fn),
            removeListener: (fn: RuntimeListener) => {
                const index = listeners.indexOf(fn)
                if (index >= 0) listeners.splice(index, 1)
            },
            hasListener: (fn: RuntimeListener) => listeners.includes(fn),
        },
        sendMessage: (message: unknown, cb: (response: unknown) => void) => {
            const delivered = structuredClone(message)
            const sendResponse = (response: unknown) =>
                cb(structuredClone(response))
            for (const listener of [...listeners]) {
                if (
                    listener(
                        delivered,
                        { id: 'unknown-outcome-test' },
                        sendResponse
                    ) === true
                ) {
                    return
                }
            }
        },
    }

    const scope = globalThis as unknown as Record<string, unknown>
    scope.chrome = { runtime }
    scope.browser = { runtime }
    return { listeners }
}

function uninstallFakeRuntime(): void {
    const scope = globalThis as unknown as Record<string, unknown>
    delete scope.chrome
    delete scope.browser
}

type BackgroundService = {
    execute: () => Promise<unknown>
    failOtherwise: () => Promise<unknown>
    succeed: () => Promise<{ updateId: string }>
}

async function callAcrossBoundary(
    method: keyof BackgroundService
): Promise<{ resolved?: unknown; rejected?: unknown }> {
    installFakeRuntime()
    const { createProxyService, registerService } = await loadProxyService()
    const key = `unknown-outcome-${method}-${Math.random()}`

    const remove = registerService<BackgroundService>(key, {
        execute: async () => {
            throw new UnknownExecutionOutcomeError('cmd-1')
        },
        failOtherwise: async () => {
            throw new Error('No network session found')
        },
        succeed: async () => ({ updateId: 'update-1' }),
    })

    try {
        const client = createProxyService<BackgroundService>(key)
        try {
            return { resolved: await client[method]() }
        } catch (error) {
            return { rejected: error }
        }
    } finally {
        remove()
    }
}

afterEach(() => {
    uninstallFakeRuntime()
})

describe('unknown execution outcome signal', () => {
    it('is the one definition shared with core-ledger-client, not a copy', async () => {
        // This module re-exports the signal rather than redefining it. The
        // assertion is here so a future local redefinition, or a rename on
        // either side, fails instead of silently producing two signals that
        // drift apart.
        const core = await import('@canton-network/core-ledger-client')

        expect(UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME).toBe(
            core.UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME
        )
        expect(UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX).toBe(
            core.UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX
        )
        expect(UnknownExecutionOutcomeError).toBe(
            core.UnknownExecutionOutcomeError
        )
        // And the definite-rejection name the guard below must not treat as
        // unknown is shared too.
        expect(core.LEDGER_EXECUTION_REJECTED_ERROR_NAME).toBe(
            'LedgerExecutionRejectedError'
        )
    })

    it('keeps the message the background already used', () => {
        expect(new UnknownExecutionOutcomeError('cmd-1').message).toBe(
            'Execution outcome unknown for command cmd-1'
        )
        expect(new UnknownExecutionOutcomeError('cmd-1').name).toBe(
            UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME
        )
    })

    it('survives the real proxy-service and messaging boundary', async () => {
        const { rejected } = await callAcrossBoundary('execute')

        expect(rejected).toBeInstanceOf(Error)
        // What the boundary preserves: name, message and stack.
        expect((rejected as Error).name).toBe(
            UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME
        )
        expect((rejected as Error).message).toContain(
            UNKNOWN_EXECUTION_OUTCOME_MESSAGE_PREFIX
        )
        expect(typeof (rejected as Error).stack).toBe('string')
        expect(isUnknownExecutionOutcomeError(rejected)).toBe(true)
    })

    it('does not rely on class identity, which the boundary discards', async () => {
        const { rejected } = await callAcrossBoundary('execute')

        // The receiving context gets a rebuilt plain Error, so an
        // `instanceof UnknownExecutionOutcomeError` check would be false here.
        // This is exactly why the signal is carried by `name`.
        expect(rejected).not.toBeInstanceOf(UnknownExecutionOutcomeError)
        expect((rejected as Error).constructor.name).toBe('Error')
    })

    it('does not mark an unrelated background error as unknown', async () => {
        const { rejected } = await callAcrossBoundary('failOtherwise')

        expect((rejected as Error).message).toBe('No network session found')
        expect(isUnknownExecutionOutcomeError(rejected)).toBe(false)
    })

    it('leaves a successful execute result untouched', async () => {
        const { resolved, rejected } = await callAcrossBoundary('succeed')

        expect(rejected).toBeUndefined()
        expect(resolved).toEqual({ updateId: 'update-1' })
    })

    it('still recognises the signal when only the message is left', () => {
        // Defence in depth: unreachable on the extension's own RPC path,
        // where the name always survives. It covers a transport that re-wraps
        // an error and keeps only the message, the shape the generated clients
        // would produce as `'RPC error: ' + code + ' - ' + message`.
        const messageOnly = new Error(
            'RPC error: -32603 - Execution outcome unknown for command cmd-1'
        )

        expect(messageOnly.name).toBe('Error')
        expect(isUnknownExecutionOutcomeError(messageOnly)).toBe(true)
    })

    it('does not let the message prefix override a different explicit name', () => {
        // A definite ledger rejection must stay definite even if its text
        // happens to quote the unknown-outcome wording.
        const definite = new Error(
            'Execution outcome unknown for command cmd-1'
        )
        definite.name = 'LedgerExecutionRejectedError'

        expect(isUnknownExecutionOutcomeError(definite)).toBe(false)
    })

    it('falls back to the message only when no meaningful name is present', () => {
        const nameless = {
            message: 'Execution outcome unknown for command cmd-1',
        }
        const emptyName = {
            name: '',
            message: 'Execution outcome unknown for command cmd-1',
        }

        expect(isUnknownExecutionOutcomeError(nameless)).toBe(true)
        expect(isUnknownExecutionOutcomeError(emptyName)).toBe(true)
    })

    it('rejects values that carry no signal', () => {
        expect(isUnknownExecutionOutcomeError(null)).toBe(false)
        expect(isUnknownExecutionOutcomeError(undefined)).toBe(false)
        expect(
            isUnknownExecutionOutcomeError(
                'Execution outcome unknown for command cmd-1'
            )
        ).toBe(false)
        expect(isUnknownExecutionOutcomeError(new Error('boom'))).toBe(false)
        expect(isUnknownExecutionOutcomeError({})).toBe(false)
    })

    it('accepts a plain object carrying the serialized shape', () => {
        expect(
            isUnknownExecutionOutcomeError({
                name: UNKNOWN_EXECUTION_OUTCOME_ERROR_NAME,
                message: 'Execution outcome unknown for command cmd-1',
                stack: '',
            })
        ).toBe(true)
    })
})

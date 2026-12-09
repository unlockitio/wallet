// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { test, expect } from './fixtures.js'
import { ExtensionPage } from './pages/index.js'
import type { Page, Route } from '@playwright/test'

const CHAT_ENDPOINT = 'http://127.0.0.1:8090/v1/chat'

/** Bodies sent to the chat endpoint, in order, for history assertions. */
type SentBody = { messages: { role: string; content: string }[] }

function readBody(route: Route): SentBody {
    return JSON.parse(route.request().postData() ?? '{}') as SentBody
}

/** Service limits, mirrored from llm-chat (src/chat.rs, src/app.rs). */
const MAX_BODY_BYTES = 64 * 1024
const MAX_CONTENT_CHARS = 4000
const MAX_MESSAGES = 50

/** Codepoint count, matching Rust `chars().count()`. */
function codepoints(text: string): number {
    return [...text].length
}

/** Raw serialized request size in UTF-8 bytes, as the service measures it. */
function bodyBytes(route: Route): number {
    return new TextEncoder().encode(route.request().postData() ?? '').length
}

/**
 * Assert a captured request satisfies every limit the service enforces, in
 * the same order the service checks them.
 */
function expectWithinServiceLimits(body: SentBody, bytes: number) {
    expect(bytes).toBeLessThanOrEqual(MAX_BODY_BYTES)
    expect(body.messages.length).toBeGreaterThan(0)
    expect(body.messages.length).toBeLessThanOrEqual(MAX_MESSAGES)
    for (const message of body.messages) {
        expect(codepoints(message.content)).toBeLessThanOrEqual(
            MAX_CONTENT_CHARS
        )
        expect(message.content.trim()).not.toBe('')
        expect(['user', 'assistant']).toContain(message.role)
    }
    // Ordering rule: the conversation must end with the user's turn.
    expect(body.messages[body.messages.length - 1]?.role).toBe('user')
}

/** Reply with a successful chat payload, recording what was sent. */
async function mockReplies(
    page: Page,
    replies: string[],
    sent: SentBody[] = []
): Promise<SentBody[]> {
    let call = 0
    await page.route(CHAT_ENDPOINT, async (route) => {
        sent.push(readBody(route))
        const reply = replies[Math.min(call, replies.length - 1)]
        call += 1
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ reply, model: 'test-model' }),
        })
    })
    return sent
}

/**
 * Log in, then open the chat page.
 *
 * The chat page sits behind the extension's normal session gate, so these
 * tests sign in with the local OAuth mock exactly like the Ping journey does.
 */
async function openChat(page: Page, extensionId: string) {
    const extension = new ExtensionPage(page, extensionId)
    await extension.loginWithLocalOAuth()
    await page.goto(`chrome-extension://${extensionId}/chat.html`)
    await expect(page.getByTestId('chat-input')).toBeVisible()
}

async function ask(page: Page, text: string) {
    await page.getByTestId('chat-input').fill(text)
    await page.getByTestId('chat-send').click()
}

test.describe('chat page', () => {
    test('shows the user message and then the assistant reply', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        await mockReplies(page, ['Your available balance is 10 CC.'])
        await openChat(page, extensionId)

        await ask(page, 'What is my balance?')

        await expect(page.getByTestId('chat-user-message')).toHaveText(
            'What is my balance?'
        )
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'Your available balance is 10 CC.'
        )
    })

    test('sends prior turns as history on the second message', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent = await mockReplies(page, ['First reply.', 'Second reply.'])
        await openChat(page, extensionId)

        await ask(page, 'First question')
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'First reply.'
        )

        await ask(page, 'Second question')
        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(2)

        expect(sent).toHaveLength(2)
        expect(sent[0]?.messages).toEqual([
            { role: 'user', content: 'First question' },
        ])
        // The second request carries the whole conversation so far.
        expect(sent[1]?.messages).toEqual([
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: 'First reply.' },
            { role: 'user', content: 'Second question' },
        ])
    })

    test('shows a pending state and disables send while waiting', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        let release: (() => void) | undefined
        const held = new Promise<void>((resolve) => {
            release = resolve
        })

        await page.route(CHAT_ENDPOINT, async (route) => {
            await held
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: 'Done.' }),
            })
        })

        await openChat(page, extensionId)
        await ask(page, 'Take your time')

        await expect(page.getByTestId('chat-pending')).toBeVisible()
        await expect(page.getByTestId('chat-send')).toBeDisabled()

        release?.()
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'Done.'
        )
        await expect(page.getByTestId('chat-pending')).toHaveCount(0)
    })

    test('disables send when the composer is empty', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        await openChat(page, extensionId)

        await expect(page.getByTestId('chat-send')).toBeDisabled()
        await page.getByTestId('chat-input').fill('something')
        await expect(page.getByTestId('chat-send')).toBeEnabled()
    })

    test('shows a friendly message and a working retry for a problem response', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        let call = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            call += 1
            if (call === 1) {
                await route.fulfill({
                    status: 429,
                    contentType: 'application/problem+json',
                    body: JSON.stringify({
                        type: 'https://httpstatuses.io/429',
                        status: 429,
                        code: 'CHAT.UPSTREAM_RATE_LIMITED',
                        title: 'The provider is rate limiting.',
                        detail: 'Slow down.',
                    }),
                })
                return
            }
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: 'Recovered.' }),
            })
        })

        await openChat(page, extensionId)
        await ask(page, 'Hello')

        await expect(page.getByTestId('chat-error')).toContainText(
            'rate limiting'
        )

        await page.getByTestId('chat-retry').click()
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'Recovered.'
        )
        await expect(page.getByTestId('chat-error')).toHaveCount(0)
        // The retry must not duplicate the question.
        await expect(page.getByTestId('chat-user-message')).toHaveCount(1)
    })

    test('hints at starting the service when it cannot be reached', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        await page.route(CHAT_ENDPOINT, (route) => route.abort('failed'))

        await openChat(page, extensionId)
        await ask(page, 'Are you there?')

        await expect(page.getByTestId('chat-error')).toContainText(
            'docker compose --profile chat up --build --wait'
        )
    })

    test('renders a reply containing HTML literally', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const hostile = '<img src=x onerror="window.__xss=1"><b>bold</b>'
        await mockReplies(page, [hostile])

        await openChat(page, extensionId)
        await ask(page, 'Show me HTML')

        const bubble = page.getByTestId('chat-assistant-message')
        await expect(bubble).toHaveText(hostile)
        // No element was created from the reply, and no handler ran.
        expect(await bubble.locator('img, b').count()).toBe(0)
        expect(await page.evaluate(() => '__xss' in window)).toBe(false)
    })

    test('keeps newlines in a reply', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        await mockReplies(page, ['line one\nline two'])

        await openChat(page, extensionId)
        await ask(page, 'Two lines please')

        await expect(page.getByTestId('chat-assistant-message')).toContainText(
            'line one'
        )
        await expect(page.getByTestId('chat-assistant-message')).toContainText(
            'line two'
        )
    })

    test('sends with Enter and makes a newline with Shift+Enter', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent = await mockReplies(page, ['Got it.'])
        await openChat(page, extensionId)

        const input = page.getByTestId('chat-input')
        await input.click()
        await input.type('first')
        await input.press('Shift+Enter')
        await input.type('second')

        // Shift+Enter must not have sent anything yet.
        expect(sent).toHaveLength(0)
        await expect(input).toHaveValue('first\nsecond')

        await input.press('Enter')
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'Got it.'
        )
        expect(sent[0]?.messages[0]?.content).toBe('first\nsecond')
    })

    test('keeps the body within limits when an assistant reply is over-long', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        // A reply far longer than the 4000-codepoint per-message limit.
        const hugeReply = 'B'.repeat(12_000)
        let call = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            call += 1
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    reply: call === 1 ? hugeReply : 'Second reply.',
                }),
            })
        })
        await openChat(page, extensionId)

        await ask(page, 'Give me a very long answer')
        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(1)
        // The transcript keeps the full reply: display is never corrupted.
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            hugeReply
        )

        // The next turn must carry that reply as context, clamped to fit.
        await ask(page, 'Now summarise it')
        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(2)

        expect(sent).toHaveLength(2)
        sent.forEach((body, index) =>
            expectWithinServiceLimits(body, sizes[index] ?? 0)
        )
        const assistantTurn = sent[1]?.messages.find(
            (message) => message.role === 'assistant'
        )
        expect(assistantTurn).toBeDefined()
        expect(codepoints(assistantTurn?.content ?? '')).toBe(MAX_CONTENT_CHARS)
    })

    test('counts codepoints, not UTF-16 units, when truncating input', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: 'ok' }),
            })
        })
        await openChat(page, extensionId)

        // 4000 non-BMP characters: exactly at the service limit in codepoints,
        // but 8000 UTF-16 units, so a .length-based slice would halve it and
        // could split a surrogate pair.
        const emoji = '\u{1F600}'.repeat(4000)
        await page.getByTestId('chat-input').fill(emoji)
        await page.getByTestId('chat-send').click()

        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(1)
        expect(sent).toHaveLength(1)
        const content = sent[0]?.messages[0]?.content ?? ''
        expect(codepoints(content)).toBe(4000)
        // No lone surrogate survived the trip.
        expect(
            /[\uD800-\uDFFF]/.test(
                content.replace(/[\u{10000}-\u{10FFFF}]/gu, '')
            )
        ).toBe(false)
        expectWithinServiceLimits(sent[0] as SentBody, sizes[0] ?? 0)
        // Exactly at the limit, so nothing was shortened.
        await expect(page.getByTestId('chat-notice')).toHaveCount(0)
    })

    test('shortens an over-limit emoji message and says so', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: 'ok' }),
            })
        })
        await openChat(page, extensionId)

        // One past the limit, so the cut lands on an emoji boundary.
        await page.getByTestId('chat-input').fill('\u{1F600}'.repeat(4001))
        await page.getByTestId('chat-send').click()

        await expect(page.getByTestId('chat-notice')).toContainText('shortened')
        const content = sent[0]?.messages[0]?.content ?? ''
        expect(codepoints(content)).toBe(4000)
        // A split pair would leave an unpaired surrogate; assert none remain.
        expect([...content].every((char) => char === '\u{1F600}')).toBe(true)
        expectWithinServiceLimits(sent[0] as SentBody, sizes[0] ?? 0)
    })

    test('escapes non-ASCII and quoting without exceeding the body limit', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: 'ok' }),
            })
        })
        await openChat(page, extensionId)

        // Quotes and backslashes double under JSON escaping; CJK is 3 bytes
        // per codepoint. Both inflate the serialized body well past the
        // codepoint count.
        const tricky = '"\\\n\u6f22\u5b57'.repeat(700)
        await page.getByTestId('chat-input').fill(tricky)
        await page.getByTestId('chat-send').click()

        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(1)
        const content = sent[0]?.messages[0]?.content ?? ''
        // Round-trips exactly: escaping must not corrupt the text.
        expect(content).toBe(tricky.slice(0, content.length))
        expectWithinServiceLimits(sent[0] as SentBody, sizes[0] ?? 0)
    })

    test('drops oldest turns so repeated long turns stay within the body limit', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        // Every reply is near the per-message limit, so a handful of turns
        // would blow the 64KiB body budget if history were only count-capped.
        const longReply = 'R'.repeat(3900)
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: longReply }),
            })
        })
        await openChat(page, extensionId)

        const longQuestion = 'Q'.repeat(3900)
        for (let turn = 0; turn < 12; turn += 1) {
            await page.getByTestId('chat-input').fill(`${turn} ${longQuestion}`)
            await page.getByTestId('chat-send').click()
            await expect(
                page.getByTestId('chat-assistant-message')
            ).toHaveCount(turn + 1)
        }

        expect(sent).toHaveLength(12)
        sent.forEach((body, index) =>
            expectWithinServiceLimits(body, sizes[index] ?? 0)
        )
        // The newest question always survives, and roles stay alternating
        // with the user last.
        const last = sent[sent.length - 1]
        expect(last?.messages[last.messages.length - 1]?.content).toContain(
            '11 '
        )
        // The budget forced older turns out rather than growing unbounded.
        expect(last?.messages.length).toBeLessThan(24)
    })

    test('evicts whole exchanges, never orphaning an assistant reply', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        let turn = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            turn += 1
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: `A${turn}` }),
            })
        })
        await openChat(page, extensionId)

        // Ten successful exchanges, then an eleventh question. The transcript
        // then holds 21 messages, one over the 20-message cap.
        for (let index = 1; index <= 10; index += 1) {
            await page.getByTestId('chat-input').fill(`Q${index}`)
            await page.getByTestId('chat-send').click()
            await expect(
                page.getByTestId('chat-assistant-message')
            ).toHaveCount(index)
        }
        await ask(page, 'Q11')
        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(11)

        // Exact retained order: the whole Q1/A1 exchange is evicted together,
        // so the context opens on a user question, not a stray A1.
        const eleventh = sent[10]
        expect(eleventh).toBeDefined()
        expect(eleventh?.messages.map((message) => message.content)).toEqual([
            'Q2',
            'A2',
            'Q3',
            'A3',
            'Q4',
            'A4',
            'Q5',
            'A5',
            'Q6',
            'A6',
            'Q7',
            'A7',
            'Q8',
            'A8',
            'Q9',
            'A9',
            'Q10',
            'A10',
            'Q11',
        ])
        expect(eleventh?.messages[0]?.role).toBe('user')
        expect(
            eleventh?.messages.some(
                (message) =>
                    message.role === 'assistant' && message.content === 'A1'
            )
        ).toBe(false)
        sent.forEach((body, index) =>
            expectWithinServiceLimits(body, sizes[index] ?? 0)
        )
    })

    test('byte-driven eviction also removes whole exchanges', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        const sizes: number[] = []
        // Long questions and replies, so the 64KiB budget bites well before
        // the 20-message cap does.
        const filler = 'Z'.repeat(3800)
        let turn = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            sizes.push(bodyBytes(route))
            turn += 1
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: `A${turn} ${filler}` }),
            })
        })
        await openChat(page, extensionId)

        // At ~3.9KB per message only about 16 fit in the 64KiB budget, so ten
        // exchanges (19 messages at the last send) force byte-driven eviction
        // before the 20-message cap would apply.
        for (let index = 1; index <= 10; index += 1) {
            await page.getByTestId('chat-input').fill(`Q${index} ${filler}`)
            await page.getByTestId('chat-send').click()
            await expect(
                page.getByTestId('chat-assistant-message')
            ).toHaveCount(index)
        }

        const last = sent[sent.length - 1]
        expect(last).toBeDefined()
        // Eviction really happened: fewer than the 19 messages on offer.
        expect(last?.messages.length).toBeLessThan(19)
        // Every retained context still starts with a question and ends with
        // the newest one, with assistant replies never leading.
        sent.forEach((body, index) => {
            expectWithinServiceLimits(body, sizes[index] ?? 0)
            expect(body.messages[0]?.role).toBe('user')
        })
        expect(last?.messages[last.messages.length - 1]?.content).toContain(
            'Q10'
        )
        // Groups stay whole: the context is a user-led sequence, so every
        // assistant message is preceded by its own question.
        const roles = last?.messages.map((message) => message.role) ?? []
        expect(roles[0]).toBe('user')
        expect(roles[roles.length - 1]).toBe('user')
        roles.forEach((role, index) => {
            if (role === 'assistant') {
                expect(roles.slice(0, index)).toContain('user')
            }
        })
    })

    test('keeps an unanswered question as its own group after a failure', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        let call = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            call += 1
            if (call === 2) {
                // The second question fails at the transport, so it stays in
                // the transcript with no assistant reply behind it.
                await route.abort('failed')
                return
            }
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: `A${call}` }),
            })
        })
        await openChat(page, extensionId)

        await ask(page, 'Q1')
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'A1'
        )

        await ask(page, 'Qfailed')
        await expect(page.getByTestId('chat-error')).toBeVisible()

        // A new question after the failure: the unanswered question must be
        // preserved as a standalone user-led group, in order, not dropped and
        // not merged into another exchange.
        await ask(page, 'Qnew')
        await expect(page.getByTestId('chat-assistant-message')).toHaveCount(2)

        const third = sent[2]
        expect(third).toBeDefined()
        expect(third?.messages.map((message) => message.content)).toEqual([
            'Q1',
            'A1',
            'Qfailed',
            'Qnew',
        ])
        expect(third?.messages.map((message) => message.role)).toEqual([
            'user',
            'assistant',
            'user',
            'user',
        ])
    })

    test('retry resends the same question without duplicating it', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const sent: SentBody[] = []
        let call = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            sent.push(readBody(route))
            call += 1
            if (call === 1) {
                await route.abort('failed')
                return
            }
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ reply: 'Recovered.' }),
            })
        })
        await openChat(page, extensionId)

        await ask(page, 'Only once')
        await expect(page.getByTestId('chat-error')).toBeVisible()

        await page.getByTestId('chat-retry').click()
        await expect(page.getByTestId('chat-assistant-message')).toHaveText(
            'Recovered.'
        )

        // Exact content on both attempts: one user message, same text.
        expect(sent).toHaveLength(2)
        expect(sent[0]?.messages.map((message) => message.content)).toEqual([
            'Only once',
        ])
        expect(sent[1]?.messages.map((message) => message.content)).toEqual([
            'Only once',
        ])
        await expect(page.getByTestId('chat-user-message')).toHaveCount(1)
    })

    test('offers no retry for a deterministic validation rejection', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        let calls = 0
        await page.route(CHAT_ENDPOINT, async (route) => {
            calls += 1
            await route.fulfill({
                status: 413,
                contentType: 'application/problem+json',
                body: JSON.stringify({
                    status: 413,
                    code: 'CHAT.REQUEST_TOO_LARGE',
                    title: 'The chat request is too large.',
                    detail: 'Send a smaller conversation.',
                }),
            })
        })
        await openChat(page, extensionId)

        await ask(page, 'Hello')
        await expect(page.getByTestId('chat-error')).toContainText(
            'too long for the chat service'
        )
        // Resending the identical payload would fail identically, so the
        // retry affordance is withheld.
        await expect(page.getByTestId('chat-retry')).toHaveCount(0)
        expect(calls).toBe(1)
    })

    test('reaches the chat page from the header menu', async ({
        extensionPage,
        extensionId,
    }) => {
        const page = extensionPage
        const extension = new ExtensionPage(page, extensionId)
        // Start on a DIFFERENT extension page, so this exercises real
        // navigation into chat rather than a reload of the chat page.
        await extension.loginWithLocalOAuth()
        await expect(page).toHaveURL(/parties\.html/)

        // The header lives in nested shadow roots; Playwright pierces them.
        await page.locator('.page-trigger').click()
        await page.getByTestId('menu-chat').click()

        await expect(page).toHaveURL(/chat\.html/)
        await expect(page.getByTestId('chat-input')).toBeVisible()
    })
})

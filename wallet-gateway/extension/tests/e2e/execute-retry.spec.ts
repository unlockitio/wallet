// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Live retry path against a real Canton participant.
 *
 * What this proves: when the signed `executeAndWait` submission looks like it
 * failed (503) although the ledger accepted it, and the first completion
 * lookup also fails, the extension retries the lookup and still reports the
 * transaction as executed, without submitting a second time.
 *
 * Preconditions (the test does not start them):
 *  - The Docker canton/oauth stack is healthy:
 *    `curl -fsS http://127.0.0.1:5003/readyz` prints `readyz check passed`
 *    and `wallet-canton-1` / `wallet-oauth-1` are up.
 *  - The extension is built first (`pnpm --filter
 *    @canton-network/wallet-gateway-extension build`); the `context` fixture
 *    fails fast when `.output/chrome-mv3` is missing.
 *  - The Playwright config's own web servers (example Ping on 8080, mock
 *    OAuth2 on 8889) start automatically.
 *
 * Fault injection: `BrowserContext.route` sees service-worker requests in
 * Playwright >= 1.42 (service-worker network routing is on by default in the
 * pinned 1.63.0), which is what makes the background worker's ledger calls
 * interceptable. Handlers are registered before login and only arm just
 * before the approval, so the known service-worker attach race
 * (microsoft/playwright#39075) cannot silently skip them; the arming counters
 * are asserted so a non-attached handler fails the test instead of passing it
 * vacuously.
 */

import { expect, test } from './fixtures.js'
import { ExtensionPage, PingPage } from './pages/index.js'
import type { BrowserContext, Page } from '@playwright/test'

const EXECUTE_AND_WAIT = /\/v2\/interactive-submission\/executeAndWait/
const COMPLETIONS = /\/v2\/commands\/completions/

/**
 * Plain-text body a Pekko-fronted participant returns when it gives up on a
 * slow request: no JSON envelope, which is exactly the shape that made the
 * submission outcome unknown in production.
 */
const TIMEOUT_503_BODY =
    'The server was not able to produce a timely response to your request.\r\nPlease try again in a short while!'

type CompletionsFailureMode = 'first-only' | 'always'

type Injection = {
    /** Arms the handlers; nothing is faulted before the approval. */
    arm: () => void
    removeCompletionFault: () => void
    /** Handler hits for the signed submission, armed ones only. */
    executeAndWaitHits: () => number
    /** Submissions actually forwarded to Canton. */
    executeAndWaitForwarded: () => number
    /** Status Canton returned for the forwarded submission. */
    forwardedStatus: () => number | undefined
    /** Handler hits for the completion lookup, armed ones only. */
    completionsHits: () => number
    /** Completion lookups answered with an injected 503. */
    completionsFailed: () => number
}

/**
 * Faults the ledger traffic of the extension's background worker.
 *
 * The first armed `executeAndWait` POST is forwarded to the real participant
 * with `route.fetch()`, so the ledger genuinely executes the command, and only
 * the extension's copy of the answer is replaced with a 503. Completion
 * lookups then fail once (`first-only`) or forever (`always`). Everything else
 * continues through `route.fallback()`.
 */
async function injectLedgerFaults(
    context: BrowserContext,
    completionsFailureMode: CompletionsFailureMode
): Promise<Injection> {
    let armed = false
    let completionFaultRemoved = false
    let executeAndWaitHits = 0
    let executeAndWaitForwarded = 0
    let forwardedStatus: number | undefined
    let completionsHits = 0
    let completionsFailed = 0

    await context.route(EXECUTE_AND_WAIT, async (route) => {
        if (!armed || route.request().method() !== 'POST') {
            await route.fallback()
            return
        }
        executeAndWaitHits += 1
        if (executeAndWaitHits > 1) {
            // A resubmission is a failure of this test, not something to hide:
            // it is counted and passed through untouched.
            await route.fallback()
            return
        }
        const response = await route.fetch()
        executeAndWaitForwarded += 1
        forwardedStatus = response.status()
        await route.fulfill({
            status: 503,
            contentType: 'text/plain',
            body: TIMEOUT_503_BODY,
        })
    })

    await context.route(COMPLETIONS, async (route) => {
        if (!armed || route.request().method() !== 'POST') {
            await route.fallback()
            return
        }
        completionsHits += 1
        const fail =
            !completionFaultRemoved &&
            (completionsFailureMode === 'always' || completionsHits === 1)
        if (fail) {
            completionsFailed += 1
            await route.fulfill({
                status: 503,
                contentType: 'text/plain',
                body: TIMEOUT_503_BODY,
            })
            return
        }
        await route.fallback()
    })

    return {
        arm: () => {
            armed = true
        },
        removeCompletionFault: () => {
            completionFaultRemoved = true
        },
        executeAndWaitHits: () => executeAndWaitHits,
        executeAndWaitForwarded: () => executeAndWaitForwarded,
        forwardedStatus: () => forwardedStatus,
        completionsHits: () => completionsHits,
        completionsFailed: () => completionsFailed,
    }
}

/**
 * Same navigation as `ExtensionPage.openNextApproval`, but it also keeps the
 * approval URL so the persisted transaction can be reopened after the approval
 * page navigates away. Kept local to this spec to leave the shared page object
 * untouched.
 */
async function openNextApprovalUrl(
    page: Page,
    extensionId: string
): Promise<{ url: string; commandId: string }> {
    await page.goto(`chrome-extension://${extensionId}/popup.html`)
    await page.waitForURL(/\/approve\.html\?.*transactionId=/)
    const url = page.url()
    const commandId = new URL(url).searchParams.get('commandId')
    if (!commandId) {
        throw new Error('The approval URL did not contain a command ID')
    }
    return { url, commandId }
}

async function prepareApprovalForPing(
    extension: ExtensionPage,
    ping: PingPage,
    extensionPage: Page,
    extensionId: string
): Promise<{ partyId: string; approvalUrl: string; commandId: string }> {
    const partyHint = `extension-retry-${Date.now()}`

    await test.step('log in to the extension with local OAuth', () =>
        extension.loginWithLocalOAuth())

    const partyId =
        await test.step('create an allocated primary wallet-kernel party', () =>
            extension.createPrimaryParty(partyHint))

    await test.step('connect Ping to the installed extension', async () => {
        await ping.expectDisconnected()
        await ping.connectToExtension()
    })

    await test.step('prepare a Ping contract for approval', () =>
        ping.preparePingContract())

    const approval =
        await test.step('open the queued approval through the extension popup', () =>
            openNextApprovalUrl(extensionPage, extensionId))

    return {
        partyId,
        approvalUrl: approval.url,
        commandId: approval.commandId,
    }
}

test('retries a failed completion lookup and still records the executed Ping', async ({
    context,
    dappPage,
    extensionId,
    extensionPage,
}) => {
    // Real ledger round trip plus a 5s completion poll delay on top of the
    // normal connect/approve flow.
    test.setTimeout(240_000)

    const extension = new ExtensionPage(extensionPage, extensionId)
    const ping = new PingPage(dappPage)
    const injection = await injectLedgerFaults(context, 'first-only')

    const { partyId, approvalUrl, commandId } = await prepareApprovalForPing(
        extension,
        ping,
        extensionPage,
        extensionId
    )

    await test.step('approve while the submission answer and the first completion lookup fail', async () => {
        injection.arm()
        await extension.approvePendingPing(partyId, commandId)
    })

    await test.step('the injected faults really happened', () => {
        // Without these the whole test could pass on an unfaulted happy path.
        expect(injection.executeAndWaitHits()).toBeGreaterThanOrEqual(1)
        expect(injection.executeAndWaitForwarded()).toBe(1)
        expect(injection.forwardedStatus()).toBe(200)
        expect(injection.completionsFailed()).toBe(1)
        expect(injection.completionsHits()).toBeGreaterThanOrEqual(2)
    })

    await test.step('the signed submission reached Canton exactly once', () => {
        expect(injection.executeAndWaitHits()).toBe(1)
    })

    await test.step('the persisted transaction reads as executed', async () => {
        await extensionPage.goto(approvalUrl)
        await expect(
            extensionPage.getByRole('heading', { name: 'Activity Details' })
        ).toBeVisible()
        await expect(
            extensionPage.getByText('executed', { exact: true })
        ).toBeVisible({ timeout: 30_000 })
        await expect(
            extensionPage.getByText(
                'This transaction was signed, but whether it was executed is not confirmed yet.'
            )
        ).toHaveCount(0)
    })
})

/**
 * Sensitivity control. It keeps the same accepted submission but never lets a
 * completion lookup succeed, so the retried lookup cannot supply the outcome.
 * The wallet must then stay unconfirmed instead of claiming success, which is
 * what the success assertion above would see if the failed lookup were not
 * retried into a successful one. Cleaner than disabling the retry in
 * production code: no `core/ledger-client` edit or rebuild, and the control
 * runs in CI next to the positive case instead of being a one-off local
 * experiment.
 */
test('does not claim success when every completion lookup keeps failing', async ({
    context,
    dappPage,
    extensionId,
    extensionPage,
}) => {
    // The lookup runs to its 60s deadline before the page gives its verdict.
    test.setTimeout(300_000)

    const extension = new ExtensionPage(extensionPage, extensionId)
    const ping = new PingPage(dappPage)
    const injection = await injectLedgerFaults(context, 'always')

    const { partyId, commandId } = await prepareApprovalForPing(
        extension,
        ping,
        extensionPage,
        extensionId
    )

    await test.step('approve with every completion lookup failing', async () => {
        injection.arm()
        await expect(
            extensionPage.getByRole('heading', { name: 'Activity Details' })
        ).toBeVisible()
        await expect(
            extensionPage.getByText(commandId, { exact: true })
        ).toBeVisible()
        await expect(
            extensionPage.getByText(partyId, { exact: true })
        ).toBeVisible()
        await extensionPage.getByRole('button', { name: 'Approve' }).click()
    })

    await test.step('the outcome stays unconfirmed, with no success claimed', async () => {
        await expect(
            extensionPage.getByText(
                'This transaction was signed, but whether it was executed is not confirmed yet.'
            )
        ).toBeVisible({ timeout: 180_000 })
        await expect(
            extensionPage.getByText('Activity executed successfully')
        ).toHaveCount(0)
    })

    await test.step('the faults happened and nothing was resubmitted', () => {
        expect(injection.executeAndWaitForwarded()).toBe(1)
        expect(injection.forwardedStatus()).toBe(200)
        expect(injection.executeAndWaitHits()).toBe(1)
        // Retried to the deadline, every attempt faulted.
        expect(injection.completionsHits()).toBeGreaterThanOrEqual(2)
        expect(injection.completionsFailed()).toBe(injection.completionsHits())
    })

    await test.step('recover after reload through read-only Check status', async () => {
        injection.removeCompletionFault()
        await extensionPage.reload()
        await expect(
            extensionPage.getByRole('button', { name: 'Approve', exact: true })
        ).toBeDisabled()
        await extensionPage
            .getByRole('button', { name: 'Check status', exact: true })
            .click()
        await expect(
            extensionPage.getByText('Activity executed successfully')
        ).toBeVisible({ timeout: 90_000 })
        expect(injection.executeAndWaitHits()).toBe(1)
        expect(injection.executeAndWaitForwarded()).toBe(1)
    })
})

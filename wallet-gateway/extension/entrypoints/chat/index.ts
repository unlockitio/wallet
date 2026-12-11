// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import '@canton-network/core-wallet-ui-components'
import { BaseElement } from '@canton-network/core-wallet-ui-components'
import { css, html, nothing } from 'lit'
import { customElement, query, state } from 'lit/decorators.js'
import '@/utils/legacy-frontend/index'

import {
    MAX_CONTENT_CHARS,
    buildOutboundContext,
    describeChatFailure,
    isRetryableFailure,
    postChat,
    truncateContent,
    type ChatFailure,
} from '@/utils/chat-client'

/** A turn as shown in the transcript. */
interface Turn {
    role: 'user' | 'assistant'
    content: string
}

@customElement('user-ui-chat')
export class UserUiChat extends BaseElement {
    /** Conversation state, kept in memory only: nothing is persisted. */
    @state() private accessor turns: Turn[] = []
    @state() private accessor draft = ''
    @state() private accessor pending = false
    @state() private accessor failure: ChatFailure | null = null
    @state() private accessor notice: string | null = null
    /** False when resending the same payload would fail identically. */
    @state() private accessor retryable = false

    @query('.transcript') private accessor transcriptEl!: HTMLElement | null

    /** Kept so a retry can resend the same question. */
    private lastAsked: string | null = null

    static styles = [
        BaseElement.styles,
        css`
            :host {
                display: block;
            }

            .chat {
                display: flex;
                flex-direction: column;
                gap: var(--wg-space-3);
            }

            /*
             * A real heading, so the page has a proper document outline and
             * the arrival focus target is not a paragraph with a label.
             */
            .mode-heading {
                margin: 0;
                font-size: var(--wg-font-size-md);
                font-weight: var(--wg-font-weight-semibold);
                color: var(--wg-text);
            }

            .mode-heading:focus-visible {
                outline: 2px solid var(--wg-accent);
                outline-offset: 2px;
            }

            .intro {
                margin: 0;
                color: var(--wg-text-secondary);
                font-size: var(--wg-font-size-sm);
            }

            .transcript {
                display: flex;
                flex-direction: column;
                gap: var(--wg-space-2);
                min-height: 220px;
                max-height: 46vh;
                overflow-y: auto;
                padding: var(--wg-space-2);
                border: 1px solid var(--wg-border);
                border-radius: var(--wg-radius-lg);
                background: var(--wg-bg);
            }

            .empty {
                margin: auto;
                text-align: center;
                color: var(--wg-text-secondary);
                font-size: var(--wg-font-size-sm);
            }

            .bubble {
                max-width: 88%;
                padding: var(--wg-space-2) var(--wg-space-3);
                border-radius: var(--wg-radius-lg);
                font-size: var(--wg-font-size-sm);
                line-height: var(--wg-line-height-relaxed);
                /* Assistant text is inserted as text, and newlines are kept. */
                white-space: pre-wrap;
                overflow-wrap: anywhere;
            }

            .bubble.user {
                align-self: flex-end;
                background: var(--wg-primary);
                color: var(--wg-primary-text);
            }

            .bubble.assistant {
                align-self: flex-start;
                background: var(--wg-surface);
                color: var(--wg-text);
                border: 1px solid var(--wg-border);
            }

            .composer {
                display: flex;
                gap: var(--wg-space-2);
                align-items: flex-end;
            }

            .composer textarea {
                flex: 1;
                min-height: 44px;
                max-height: 140px;
                resize: vertical;
                padding: var(--wg-space-2) var(--wg-space-3);
                font: inherit;
                font-size: var(--wg-font-size-sm);
                color: var(--wg-text);
                background: var(--wg-bg);
                border: 1px solid var(--wg-border);
                border-radius: var(--wg-radius-md);
            }

            .composer textarea:focus {
                outline: 2px solid var(--wg-accent);
                outline-offset: 1px;
            }

            .disclaimer {
                margin: 0;
                color: var(--wg-text-secondary);
                font-size: var(--wg-font-size-xs);
                line-height: var(--wg-line-height-normal);
            }

            .notice,
            .error {
                margin: 0;
                padding: var(--wg-space-2) var(--wg-space-3);
                border-radius: var(--wg-radius-md);
                font-size: var(--wg-font-size-sm);
                border: 1px solid var(--wg-border);
                background: var(--wg-surface);
                color: var(--wg-text);
            }

            .error {
                border-color: var(--wg-error);
                background: rgba(var(--wg-error-rgb), 0.08);
                display: flex;
                flex-direction: column;
                gap: var(--wg-space-2);
                align-items: flex-start;
            }

            .pending {
                display: flex;
                align-items: center;
                gap: var(--wg-space-2);
                color: var(--wg-text-secondary);
                font-size: var(--wg-font-size-sm);
            }
        `,
    ]

    private get canSend(): boolean {
        return !this.pending && this.draft.trim().length > 0
    }

    private get canRetry(): boolean {
        return !this.pending && this.lastAsked !== null && this.retryable
    }

    private onInput(event: Event) {
        this.draft = (event.target as HTMLTextAreaElement).value
    }

    /** Enter sends; Shift+Enter inserts a newline. */
    private onKeyDown(event: KeyboardEvent) {
        if (event.key !== 'Enter' || event.shiftKey) return
        event.preventDefault()
        void this.send()
    }

    private async send() {
        const asked = this.draft.trim()
        if (this.pending || asked.length === 0) return

        const { content, truncated } = truncateContent(asked)
        this.notice = truncated
            ? `That message was shortened to ${MAX_CONTENT_CHARS} characters before sending.`
            : null

        this.draft = ''
        this.lastAsked = content
        this.turns = [...this.turns, { role: 'user', content }]
        await this.ask()
    }

    /** Resend the last question without adding another user bubble. */
    private async retry() {
        if (this.pending || this.lastAsked === null) return
        await this.ask()
    }

    private async ask() {
        this.failure = null
        this.pending = true
        this.scrollToNewest()

        // Prior turns are sent so the service sees the conversation.
        // buildOutboundContext enforces every service limit: turn count, the
        // 4000-codepoint per-message cap and the 64KiB serialized body. It
        // only changes the outbound copy, so the transcript keeps full text.
        const outbound = buildOutboundContext(
            this.turns.map((turn) => ({
                role: turn.role,
                content: turn.content,
            }))
        )

        try {
            const result = await postChat(outbound.messages)
            if (result.ok) {
                this.turns = [
                    ...this.turns,
                    { role: 'assistant', content: result.reply.reply },
                ]
                this.lastAsked = null
                this.retryable = false
            } else {
                this.failure = result.failure
                // Resending a payload the service already called invalid would
                // fail the same way, so do not offer a retry for it. Transport
                // and upstream failures are worth retrying unchanged.
                this.retryable = isRetryableFailure(result.failure)
            }
        } finally {
            this.pending = false
            this.scrollToNewest()
        }
    }

    private scrollToNewest() {
        // Wait for the render that adds the newest bubble.
        void this.updateComplete.then(() => {
            const el = this.transcriptEl
            if (el) el.scrollTop = el.scrollHeight
        })
    }

    protected render() {
        return html`
            <div class="chat">
                <h1
                    class="mode-heading"
                    data-mode-heading
                    data-testid="chat-heading"
                >
                    Chat
                </h1>
                <p class="intro">
                    Ask about this wallet: balances, holdings, transaction
                    history, offers, and anything waiting for you.
                </p>

                <div
                    class="transcript"
                    role="log"
                    aria-live="polite"
                    aria-label="Conversation"
                    data-testid="chat-transcript"
                >
                    ${
                        this.turns.length === 0
                            ? html`<p class="empty">
                                  No messages yet. Ask a question to start.
                              </p>`
                            : this.turns.map(
                                  (turn) => html`
                                      <div
                                          class="bubble ${turn.role}"
                                          data-testid="chat-${turn.role}-message"
                                      >
                                          ${turn.content}
                                      </div>
                                  `
                              )
                    }
                </div>

                ${
                    this.pending
                        ? html`<div
                              class="pending"
                              data-testid="chat-pending"
                              role="status"
                          >
                              <wg-loading-state
                                  text="Thinking"
                              ></wg-loading-state>
                          </div>`
                        : nothing
                }
                ${
                    this.notice
                        ? html`<p class="notice" data-testid="chat-notice">
                              ${this.notice}
                          </p>`
                        : nothing
                }
                ${
                    this.failure
                        ? html`<div class="error" data-testid="chat-error">
                              <span>${describeChatFailure(this.failure)}</span>
                              ${
                                  this.retryable
                                      ? html`<button
                                            class="btn btn-sm btn-outline-secondary"
                                            type="button"
                                            data-testid="chat-retry"
                                            ?disabled=${!this.canRetry}
                                            @click=${() => void this.retry()}
                                        >
                                            Retry
                                        </button>`
                                      : nothing
                              }
                          </div>`
                        : nothing
                }

                <div class="composer">
                    <textarea
                        aria-label="Message"
                        placeholder="Ask about this wallet…"
                        data-testid="chat-input"
                        .value=${this.draft}
                        ?disabled=${this.pending}
                        @input=${this.onInput}
                        @keydown=${this.onKeyDown}
                    ></textarea>
                    <button
                        class="btn btn-primary"
                        type="button"
                        data-testid="chat-send"
                        ?disabled=${!this.canSend}
                        @click=${() => void this.send()}
                    >
                        Send
                    </button>
                </div>

                <p class="disclaimer" data-testid="chat-disclaimer">
                    The assistant only explains wallet information. It never
                    approves, signs, submits, or executes anything. Your
                    messages go to the LLM provider configured for the chat
                    service.
                </p>
            </div>
        `
    }
}

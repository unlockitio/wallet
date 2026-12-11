# Wallet

A TypeScript framework for building wallet integrations on the [Canton Network](https://www.canton.network/). It provides the **Wallet Gateway** (server and browser extension), the **dApp SDK**, the **Wallet SDK**, and a set of shared core modules.

## Architecture

```
┌─────────────┐      dApp API (CIP-103)    ┌──────────────────┐     Ledger API      ┌──────────────────┐
│   Your dApp │ ◄────────────────────────► │  Wallet Gateway  │ ◄─────────────────► │ Canton Validator │
│ (dApp SDK)  │    (HTTP / postMessage)    │                  │                     │                  │
└─────────────┘                            │  ┌────────────┐  │     Signing         └──────────────────┘
       │                                   │  │  User API  │  │
       │      User interactions            │  │  User UI   │  │     ┌──────────────────┐
       └──────────────────────────────────►│  └────────────┘  │ ◄──►│ Signing Provider │
              (User UI / User API)         │                  │     │ (Participant,    │
                                           └──────────────────┘     │  Fireblocks, …)  │
                                                                    └──────────────────┘
```

- **dApp → Wallet Gateway**: dApps use the dApp SDK to call the **dApp API**.
- **User → Wallet Gateway**: Users manage wallets and approve transactions via the **User UI**.
- **Wallet Gateway → Canton / Signing**: The Gateway authenticates to validator Ledger APIs and forwards signing requests to the configured signing provider.

## dApp API (CIP-103)

The **dApp API** is a JSON-RPC 2.0 interface specified by [CIP-103](https://github.com/canton-foundation/cips/blob/main/cip-0103/cip-0103.md). It defines how dApps communicate with wallet providers on the Canton Network. Key methods include:

The dApp SDK (`@canton-network/dapp-sdk`) implements this protocol and adds a higher-level API, multi-transport support, and an [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)-style provider via `getConnectedProvider()` after `connect()`.

## Wallet SDK

The **Wallet SDK** (`@canton-network/wallet-sdk`) is a TypeScript SDK for wallet providers and exchanges integrating directly with the Canton Network.
Unlike the dApp SDK (which talks to a Wallet Gateway), the Wallet SDK operates at a lower level — authenticating to synchronizers, allocating parties with external keypairs, reading active contracts, and signing and submitting transactions.

Key capabilities:

- Authenticate and connect to a Canton synchronizer
- Allocate parties with an external keypair
- Read active contracts on the ledger
- Decode and validate prepared transactions
- Sign and submit transactions via the Ledger API
- Integrate with the Token Standard

See the [Wallet SDK README](sdk/wallet-sdk) and the [integration guide](https://docs.digitalasset.com/integrate/devnet/index.html) for usage details.

## Project Structure

### Wallet Gateway

Two implementations of the Wallet Gateway, both exposing the same dApp API and User API:

| Package                                    | Path                                                   | Description                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@canton-network/wallet-gateway-remote`    | [`wallet-gateway/remote`](wallet-gateway/remote)       | Server-side implementation over HTTP (Express.js). Connects to SQL stores and external signing providers.                                         |
| `@canton-network/wallet-gateway-extension` | [`wallet-gateway/extension`](wallet-gateway/extension) | [NOT IMPLEMENTED YET] Client-side implementation as a Manifest V3 browser extension. Uses browser storage for persistence and in-browser signing. |

### SDKs

| Package                      | Path                               | Description                                                                                                           |
| ---------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@canton-network/dapp-sdk`   | [`sdk/dapp-sdk`](sdk/dapp-sdk)     | Browser SDK for dApp development. Implements the CIP-103 dApp API with multi-transport support (HTTP, `postMessage`). |
| `@canton-network/wallet-sdk` | [`sdk/wallet-sdk`](sdk/wallet-sdk) | SDK for wallet providers and exchanges to integrate with Canton and the Token Standard.                               |

### Core Modules

Shared libraries used by the Wallet Gateway, SDKs, and signing providers:

| Package                       | Path                                                         | Description                                                             |
| ----------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| **Store**                     |                                                              |                                                                         |
| `core-wallet-store`           | [`core/wallet-store`](core/wallet-store)                     | Store interface for wallets, sessions, networks, IDPs, and transactions |
| `core-wallet-store-sql`       | [`core/wallet-store-sql`](core/wallet-store-sql)             | SQL implementation (SQLite / PostgreSQL) via Kysely                     |
| `core-wallet-store-inmemory`  | [`core/wallet-store-inmemory`](core/wallet-store-inmemory)   | In-memory implementation for testing and development                    |
| **Signing**                   |                                                              |                                                                         |
| `core-signing-lib`            | [`core/signing-lib`](core/signing-lib)                       | Core library and interfaces for signing driver implementations          |
| `core-signing-store-sql`      | [`core/signing-store-sql`](core/signing-store-sql)           | SQL persistence for signing keys and transactions                       |
| `core-signing-internal`       | [`core/signing-internal`](core/signing-internal)             | Internal (wallet-kernel) signing driver using Ed25519                   |
| `core-signing-participant`    | [`core/signing-participant`](core/signing-participant)       | Canton participant-managed signing driver                               |
| `core-signing-fireblocks`     | [`core/signing-fireblocks`](core/signing-fireblocks)         | Fireblocks signing driver integration                                   |
| `core-signing-blockdaemon`    | [`core/signing-blockdaemon`](core/signing-blockdaemon)       | Blockdaemon signing driver integration                                  |
| `core-signing-securosys`      | [`core/signing-securosys`](core/signing-securosys)           | Securosys TSB signing driver integration                                |
| **RPC & Transport**           |                                                              |                                                                         |
| `core-types`                  | [`core/types`](core/types)                                   | Shared types and transport-agnostic parsers                             |
| `core-rpc-transport`          | [`core/rpc-transport`](core/rpc-transport)                   | RPC transport implementations                                           |
| `core-rpc-errors`             | [`core/rpc-errors`](core/rpc-errors)                         | Standardized JSON-RPC error types                                       |
| `core-rpc-generator`          | [`core/rpc-generator`](core/rpc-generator)                   | Code generator for JSON-RPC interfaces                                  |
| **Auth & Ledger**             |                                                              |                                                                         |
| `core-wallet-auth`            | [`core/wallet-auth`](core/wallet-auth)                       | Authentication middleware and user management (JWT, OAuth)              |
| `core-ledger-client`          | [`core/ledger-client`](core/ledger-client)                   | TypeScript Canton Ledger API client (generated from OpenAPI)            |
| `core-ledger-client-types`    | [`core/ledger-client-types`](core/ledger-client-types)       | Type definitions for the Ledger API client                              |
| **UI & Clients**              |                                                              |                                                                         |
| `core-wallet-ui-components`   | [`core/wallet-ui-components`](core/wallet-ui-components)     | Reusable Lit web components for wallet UIs                              |
| `core-wallet-user-rpc-client` | [`core/wallet-user-rpc-client`](core/wallet-user-rpc-client) | Generated RPC client for the User API                                   |
| `core-wallet-dapp-rpc-client` | [`core/wallet-dapp-rpc-client`](core/wallet-dapp-rpc-client) | Generated RPC client for the dApp API                                   |
| **Splice**                    |                                                              |                                                                         |
| `core-splice-client`          | [`core/splice-client`](core/splice-client)                   | Client for Splice network services                                      |
| `core-splice-provider`        | [`core/splice-provider`](core/splice-provider)               | Splice network provider integration                                     |
| `core-token-standard`         | [`core/token-standard`](core/token-standard)                 | Canton Token Standard implementation                                    |

### Examples

| Path                                               | Description                                                             |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| [`examples`](examples)                             | Overview of all examples and their reserved development ports           |
| [`examples/automation`](examples/automation)       | Python service-account automation using the Wallet Gateway JSON-RPC API |
| [`examples/ping`](examples/ping)                   | Minimal dApp demonstrating connect, prepare, and execute flows          |
| [`examples/portfolio`](examples/portfolio)         | Portfolio dApp showcasing account listing and transaction history       |
| [`examples/walletconnect`](examples/walletconnect) | Wallet-side WalletConnect v2 implementation using Reown WalletKit       |

### Documentation

| Path                                                             | Description                                       |
| ---------------------------------------------------------------- | ------------------------------------------------- |
| [`docs/dapp-building`](docs/dapp-building)                       | dApp building guide (dApp SDK, Wallet Gateway)    |
| [`docs/wallet-integration-guide`](docs/wallet-integration-guide) | Step-by-step integration guide with code examples |
| [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md)                   | Contribution guidelines                           |
| [`docs/GLOSSARY.md`](docs/GLOSSARY.md)                           | Terminology reference                             |

## Getting Started

### Prerequisites

- Node.js 24+ (see `.nvmrc` for exact version)
- pnpm (version specified in `package.json#packageManager`)
- A running Canton participant node (or use the included local setup)

### Run locally with Docker

For the browser extension's **Local (OAuth IDP)** network, start the mock OAuth
server and standalone Canton participant together (Docker with Compose required):

```bash
docker compose up --build --wait --wait-timeout 600
```

`--build` rebuilds images from current sources; without it Docker may reuse an image
built before a change and Canton can stay unhealthy.
The first run downloads the checksum-verified Canton release used by `start:canton`
(mainnet configuration). The command waits for both services to be healthy. Canton
is healthy only once the JSON API is live and bootstrap has connected the
synchronizer and created the local users and identity provider. Bootstrap can take
several minutes on a fresh start.
Ports 8889 (OAuth), 5003 (Ledger JSON API) and, with the `chat` profile, 8090
(LLM chat service) must be free; stop any locally running
mock OAuth server (e.g. `pnpm --filter @canton-network/mock-oauth2 dev`) first.
No host Java, mise, or separate service terminals are needed for these services.

Build the extension using the existing workspace setup:

```bash
pnpm install
pnpm --filter @canton-network/wallet-gateway-extension build
```

Load `wallet-gateway/extension/.output/chrome-mv3` as an unpacked extension in
Chrome's developer mode, then select **Local (OAuth IDP)** and **Connect**. The
extension build still requires Node.js/pnpm and the workspace's generated/build
artifacts; Compose does not generate Daml bindings or build the extension, remote
Wallet Gateway, or example dApps.

Stop this stack with `docker compose down` (no prune or volume deletion). Ledger
state is in memory; restarting or recreating the Canton container resets it.
These services use development
keys and mock authentication: do not expose them beyond loopback or use them in
production.

### LLM provider settings (optional)

Run `cp .env.example .env`. These settings configure the LLM chat service below,
which reads them from your `.env`; Compose supplies no provider of its own, and
the service refuses to start without a base URL and a model. The values in
`.env.example` point at a free, keyless public third-party endpoint, so prompts
leave your machine and you should not send secrets through it. See the comments
in `.env.example`, and replace the values with your own OpenAI-compatible
provider for real use.

### LLM chat service

`llm-chat/` is a small Rust service that answers wallet help questions by
forwarding them to the OpenAI-compatible provider you configured above. It is a
bounded proxy: the provider URL, model, key and token budget come only from the
environment, never from the caller. It holds no wallet authority and cannot
approve, sign, submit or execute anything; its system prompt says so, and it
refuses client-supplied `system` messages.

It sits behind the `chat` profile, so it needs a `.env` and is started explicitly;
the default `docker compose up --build --wait` is unaffected:

```bash
docker compose --profile chat up --build --wait
```

This starts it on `127.0.0.1:8090` alongside the other services. The service has
no authentication of its own, so any local process that can reach port 8090 can
spend your provider quota; keep it on loopback.

```bash
curl --silent --show-error http://127.0.0.1:8090/v1/chat \
  --header 'content-type: application/json' \
  --data '{"messages":[{"role":"user","content":"What is a party ID?"}]}'
```

The reply is `{"reply":"...","model":"..."}`. `GET /healthz` is liveness and
`GET /readyz` reports the loaded configuration without calling the provider.
Errors come back as problem-details JSON; a provider failure is a sanitized
`502`/`504` that never includes your key. With reasoning models, a too-small
`LLM_MAX_TOKENS` makes the provider return empty content, reported as
`CHAT.UPSTREAM_UNUSABLE`.

Browser access is restricted and there is no wildcard: set `CHAT_ALLOWED_ORIGINS`
to a comma-separated allowlist of origins. For local extension development, where
an unpacked extension's ID changes per install, set `CHAT_ALLOW_EXTENSION_ORIGINS=true`
in your `.env` to accept any `chrome-extension://` origin. It is off by default,
because it accepts _any_ extension ID; prefer listing the packaged extension's
origin explicitly.

Your `LLM_API_KEY` is sent to whatever `LLM_PROVIDER_BASE_URL` you configure, so
use an `https://` provider unless the endpoint is on your own machine (a local
Ollama over `http://localhost` is fine, since nothing leaves the host).

#### Using the chat from the extension

The extension has a chat page, reached with the mode control in the header. The
control is always visible, next to the header menu, and names both the mode you
are in and the one it switches to: **Wallet → Chat** on the wallet pages, and
**Chat → Wallet** on the chat page, which returns to the Parties page. There is
no setting to turn on first, and no stored mode preference: the page you are on
is the mode you are in. At the narrowest popup width the control keeps the
destination and drops the origin, and its accessible name always carries both.

In a browser tab, switching navigates immediately with a native
cross-document view transition: the old page slides out while the new one
slides in, with opposite directions for the return. The snapshots overlap for
about 200 ms, rather than playing two sequential animations. Chrome's action
popup resizes between pages, which aborts native snapshots, so it instead uses
a bounded 100 ms exit followed by a 100 ms arrival. Its consume-once,
short-lived session hint contains only presentation metadata, not a mode
preference or conversation. With reduced motion there is no movement or
artificial navigation delay, and focus still moves to the arriving heading. The approval and
signing surfaces show no mode control: those pages exist to decide a single
request.

The chat page calls the chat
service directly at `http://127.0.0.1:8090/v1/chat`, so the service must be
running and must accept the extension's origin. An unpacked extension's ID
changes per install, so allow extension origins for local development:

```bash
# in .env, alongside the LLM provider settings
CHAT_ALLOW_EXTENSION_ORIGINS=true
```

Then start the service and load the extension:

```bash
docker compose --profile chat up --build --wait
pnpm --filter @canton-network/wallet-gateway-extension build
```

With `CHAT_ALLOW_EXTENSION_ORIGINS=true` the service accepts any
`chrome-extension://` origin, matched on that prefix. Once you know the
packaged extension's ID, prefer pinning it instead, which is an exact match
and not a prefix:

```bash
CHAT_ALLOWED_ORIGINS=chrome-extension://<your-extension-id>
```

If the service is not running, the chat page says so and offers a retry; it
does not fail silently. The assistant only explains wallet information: it
cannot approve, sign, submit or execute anything, and this page sends no
transaction. Conversations are held in memory only and are gone when the page
closes, including when you switch back to the wallet: returning to chat starts
an empty conversation, and nothing is written to storage.

Work on the service itself with the toolchain in `llm-chat/rust-toolchain.toml`:

```bash
cd llm-chat
cargo test            # no network: upstream tests use an in-process mock provider
cargo fmt --check
cargo clippy --all-targets -- -D warnings
```

### Quick Start

```bash
# Install dependencies
pnpm install

# Build everything
pnpm build:all

# Start all services (Wallet Gateway, mock OAuth, Example dApps, etc.)
pnpm start:all

# Start a local Canton Participant Node
pnpm start:canton
```

Active processes can be monitored with:

```bash
pnpm pm2 list
```

To stop everything:

```bash
pnpm stop:all
```

alternatively, completely stop the pm2 server:

```bash
pnpm pm2 kill
```

### Running the Browser Extension

TBD.

## Contributing

For information about contributing, please refer to the [Contributing Guide](docs/CONTRIBUTING.md).

## License

Apache-2.0

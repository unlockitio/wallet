# syntax=docker/dockerfile:1.7
FROM rust:1.98.1-trixie AS builder
ARG TARGETARCH
ARG CARGO_BUILD_JOBS=2
WORKDIR /build
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY src ./src
RUN --mount=type=cache,id=llm-chat-cargo-registry-rust-1.98,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=llm-chat-cargo-git-rust-1.98,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=llm-chat-target-rust-1.98-${TARGETARCH}-release,target=/build/target,sharing=locked \
    cargo build --locked --release --bin llm-chat --jobs "${CARGO_BUILD_JOBS}" && \
    cp /build/target/release/llm-chat /tmp/llm-chat

FROM gcr.io/distroless/cc-debian13:nonroot
LABEL org.opencontainers.image.title="Wallet LLM chat service" \
      org.opencontainers.image.description="Bounded proxy to a user-supplied OpenAI-compatible chat provider"
# rustls verifies the provider's certificate against the system roots.
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
COPY --from=builder --chown=nonroot:nonroot /tmp/llm-chat /usr/local/bin/llm-chat
USER nonroot:nonroot
EXPOSE 8090
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/llm-chat"]

//! A small, bounded proxy between the wallet browser extension and a user-supplied
//! OpenAI-compatible chat provider.
//!
//! The service holds no wallet authority: it cannot approve, sign, submit or execute anything. It
//! forwards text to the provider chosen by the operator in `.env` and returns the reply.

pub mod app;
pub mod chat;
pub mod config;
pub mod error;

pub mod telemetry {
    pub fn init() {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| "llm_chat=info,tower_http=info".into()),
            )
            .init();
    }
}

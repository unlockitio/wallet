//! Router construction, bounds, CORS and the server lifecycle.

use std::{net::SocketAddr, time::Duration};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{Method, Request, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    trace::TraceLayer,
};

use crate::{
    chat::{self, ChatRequest, ChatResponse},
    config::{Config, CorsConfig, LlmConfig},
    error::ChatError,
};

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Request bodies above this size are refused before deserialization.
pub const MAX_BODY_BYTES: usize = 64 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub llm: LlmConfig,
    pub client: reqwest::Client,
}

impl AppState {
    pub fn new(llm: LlmConfig) -> Result<Self, BoxError> {
        let client = reqwest::Client::builder()
            // A hard ceiling in the client as well as per request, so a missing per-request
            // timeout can never leave a socket hanging.
            .timeout(llm.timeout)
            // Never follow redirects: a redirect would resend the Authorization header to a host
            // the operator did not configure.
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self { llm, client })
    }
}

async fn healthz() -> Response {
    Json(serde_json::json!({ "status": "ok" })).into_response()
}

/// Readiness means the configuration loaded. It deliberately makes no upstream call: the provider
/// is a third party, and probing it on every poll would spend tokens and cause flapping.
async fn readyz(State(state): State<AppState>) -> Response {
    Json(serde_json::json!({
        "status": "ready",
        "model": state.llm.model,
    }))
    .into_response()
}

async fn chat_handler(
    State(state): State<AppState>,
    body: Result<Json<ChatRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<ChatResponse>, ChatError> {
    let Json(request) = body.map_err(|rejection| match rejection {
        // Only an actual length-limit rejection is 413; axum classifies it for us. Other
        // byte-level failures (a dropped or malformed body) are a bad request, not an oversized
        // one, so they fall through to the 400 below.
        rejection if rejection.status() == http::StatusCode::PAYLOAD_TOO_LARGE => {
            ChatError::TooLarge
        }
        // A client-supplied `system` role lands here as a deserialization failure; the reply says
        // which roles are allowed rather than echoing serde's internals.
        other => ChatError::Invalid(format!(
            "Send {{\"messages\":[{{\"role\":\"user\"|\"assistant\",\"content\":\"...\"}}]}}. ({})",
            other.body_text().lines().next().unwrap_or("invalid body")
        )),
    })?;
    request.validate()?;
    let reply = chat::complete(&state.client, &state.llm, &request).await?;
    Ok(Json(reply))
}

fn cors_layer(config: &CorsConfig) -> CorsLayer {
    let configured = config.origins.clone();
    let allow_extensions = config.allow_extension_origins;
    // Never `Any`: an allowlist, plus an opt-in predicate for unpacked extension IDs during local
    // development. With neither configured, no cross-origin browser call is permitted.
    let origin = AllowOrigin::predicate(move |origin, _request| {
        if configured.iter().any(|allowed| allowed == origin) {
            return true;
        }
        allow_extensions
            && origin
                .to_str()
                .is_ok_and(|origin| origin.starts_with("chrome-extension://"))
    });

    CorsLayer::new()
        .allow_origin(origin)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::ACCEPT, header::CONTENT_TYPE])
}

pub fn router(state: AppState, cors: &CorsConfig) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/v1/chat", post(chat_handler))
        // One limit mechanism, applied by the extractor, so every oversized body returns the
        // same problem-details JSON instead of a layer's plain-text short circuit.
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(cors_layer(cors))
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(|request: &Request<_>| {
                    // Path and method only. Chat content is never span data.
                    tracing::info_span!(
                        "http_request",
                        method = %request.method(),
                        path = request.uri().path(),
                    )
                })
                .on_request(())
                .on_response(
                    |response: &Response, latency: Duration, _span: &tracing::Span| {
                        tracing::info!(
                            event = "http_completion",
                            status = response.status().as_u16(),
                            latency_ms = latency.as_millis() as u64,
                        );
                    },
                ),
        )
        .with_state(state)
}

pub async fn run(
    config: Config,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<(), BoxError> {
    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    tracing::info!(
        address = %config.bind,
        model = %config.llm.model,
        keyed = config.llm.api_key.is_some(),
        "llm-chat listening"
    );
    let state = AppState::new(config.llm)?;
    axum::serve(listener, router(state, &config.cors))
        .with_graceful_shutdown(shutdown)
        .await?;
    Ok(())
}

/// Completes on Ctrl-C or SIGTERM.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl-C handler")
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
    tracing::info!("shutdown signal received");
}

/// The distroless image has no shell or curl, so Compose probes through the binary itself.
pub async fn healthcheck(bind: Option<String>) -> Result<(), BoxError> {
    let bind: SocketAddr = bind
        .unwrap_or_else(|| "127.0.0.1:8090".to_owned())
        .parse()?;
    let status = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{}/healthz", bind.port()))
        .timeout(Duration::from_secs(3))
        .send()
        .await?
        .status();
    if status.is_success() {
        Ok(())
    } else {
        Err(format!("/healthz answered {status}").into())
    }
}

//! Error responses in the RFC 9457 problem-details shape.
//!
//! Every variant maps to a sanitized, fixed message. Upstream provider text, URLs, headers and
//! the API key are never placed in a response body: callers learn the class of failure, not the
//! provider's internals.

use axum::{
    Json,
    response::{IntoResponse, Response},
};
use http::StatusCode;
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum ChatError {
    #[error("the request body is not valid")]
    Invalid(String),
    #[error("the request body is too large")]
    TooLarge,
    #[error("the upstream provider could not be reached")]
    UpstreamUnavailable,
    #[error("the upstream provider timed out")]
    UpstreamTimeout,
    #[error("the upstream provider rejected the request")]
    UpstreamRejected,
    #[error("the upstream provider is rate limiting")]
    UpstreamRateLimited,
    #[error("the upstream provider returned an unusable reply")]
    UpstreamUnusable,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProblemDetail {
    #[serde(rename = "type")]
    pub type_uri: String,
    pub status: u16,
    pub code: String,
    pub title: String,
    pub detail: String,
    pub trace_id: String,
}

impl ChatError {
    fn parts(&self) -> (StatusCode, &'static str, &'static str, String) {
        match self {
            Self::Invalid(detail) => (
                StatusCode::BAD_REQUEST,
                "CHAT.INVALID_REQUEST",
                "The chat request is not valid.",
                detail.clone(),
            ),
            Self::TooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "CHAT.REQUEST_TOO_LARGE",
                "The chat request is too large.",
                "Send a smaller conversation.".to_owned(),
            ),
            // A provider that cannot be reached is an upstream fault, reported as a gateway
            // failure rather than leaking the transport error.
            Self::UpstreamUnavailable => (
                StatusCode::BAD_GATEWAY,
                "CHAT.UPSTREAM_UNAVAILABLE",
                "The language model provider is unavailable.",
                "The configured provider could not be reached. Try again later.".to_owned(),
            ),
            Self::UpstreamTimeout => (
                StatusCode::GATEWAY_TIMEOUT,
                "CHAT.UPSTREAM_TIMEOUT",
                "The language model provider timed out.",
                "The configured provider did not answer in time. Try again later.".to_owned(),
            ),
            // Upstream 4xx usually means a misconfigured key, model or quota. That is an operator
            // problem, not something the caller can fix, and the cause stays out of the body.
            Self::UpstreamRejected => (
                StatusCode::BAD_GATEWAY,
                "CHAT.UPSTREAM_REJECTED",
                "The language model provider rejected the request.",
                "The configured provider rejected the request. Check the service configuration."
                    .to_owned(),
            ),
            // The provider's own quota, not the caller's fault; 429 is passed through so a client
            // can back off, without revealing which account or key hit the limit.
            Self::UpstreamRateLimited => (
                StatusCode::TOO_MANY_REQUESTS,
                "CHAT.UPSTREAM_RATE_LIMITED",
                "The language model provider is rate limiting.",
                "The configured provider is rate limiting this service. Try again shortly."
                    .to_owned(),
            ),
            Self::UpstreamUnusable => (
                StatusCode::BAD_GATEWAY,
                "CHAT.UPSTREAM_UNUSABLE",
                "The language model provider returned an unusable reply.",
                "The configured provider returned no usable message content. With reasoning \
                 models this often means the token budget was too small; raise LLM_MAX_TOKENS."
                    .to_owned(),
            ),
        }
    }
}

impl IntoResponse for ChatError {
    fn into_response(self) -> Response {
        let (status, code, title, detail) = self.parts();
        // The same trace ID goes to the log line and the response body, so a user-reported ID
        // leads straight to the matching log entry.
        let trace_id = Uuid::new_v4();
        if status.is_server_error() {
            tracing::warn!(
                event = "chat_failure",
                code,
                status = status.as_u16(),
                trace_id = %trace_id
            );
        } else {
            tracing::info!(
                event = "chat_rejected",
                code,
                status = status.as_u16(),
                trace_id = %trace_id
            );
        }
        let problem = ProblemDetail {
            type_uri: format!("https://httpstatuses.io/{}", status.as_u16()),
            status: status.as_u16(),
            code: code.to_owned(),
            title: title.to_owned(),
            detail,
            trace_id: trace_id.to_string(),
        };
        (status, Json(problem)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses_match_the_failure_class() {
        for (error, expected) in [
            (
                ChatError::Invalid("too many messages".to_owned()),
                StatusCode::BAD_REQUEST,
            ),
            (ChatError::TooLarge, StatusCode::PAYLOAD_TOO_LARGE),
            (ChatError::UpstreamUnavailable, StatusCode::BAD_GATEWAY),
            (ChatError::UpstreamRejected, StatusCode::BAD_GATEWAY),
            (
                ChatError::UpstreamRateLimited,
                StatusCode::TOO_MANY_REQUESTS,
            ),
            (ChatError::UpstreamUnusable, StatusCode::BAD_GATEWAY),
            (ChatError::UpstreamTimeout, StatusCode::GATEWAY_TIMEOUT),
        ] {
            assert_eq!(error.parts().0, expected);
        }
    }

    #[test]
    fn details_never_mention_authorization() {
        for error in [
            ChatError::UpstreamRejected,
            ChatError::UpstreamUnavailable,
            ChatError::UpstreamUnusable,
            ChatError::UpstreamTimeout,
            ChatError::UpstreamRateLimited,
        ] {
            let (_, _, _, detail) = error.parts();
            let lowered = detail.to_lowercase();
            assert!(!lowered.contains("authorization"));
            assert!(!lowered.contains("bearer"));
            assert!(!lowered.contains("api key"));
        }
    }
}

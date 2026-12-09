//! Upstream behaviour against an in-process mock provider on an ephemeral port.
//!
//! The mock is a real axum server reached over a real TCP connection, so these exercise the actual
//! reqwest client, headers and timeout handling rather than a stubbed transport. Nothing leaves the
//! machine: the only collaborator is a local listener bound to 127.0.0.1:0.

use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use http::Request;
use http_body_util::BodyExt;
use llm_chat::{
    app::{AppState, router},
    config::Config,
};
use tower::ServiceExt;

/// What the mock provider should do with the next request.
#[derive(Clone, Copy)]
enum Behaviour {
    Reply,
    EmptyContent,
    NoChoices,
    ServerError,
    ClientError,
    Stall,
    /// Answers with headers promptly, then stalls while streaming the body. A real slow provider
    /// behaves this way, and the timeout must still be reported as a timeout.
    StallMidBody,
    /// Streams far more than the read limit, as a broken or hostile provider would.
    Oversized,
    RateLimited,
}

#[derive(Clone)]
struct MockState {
    behaviour: Behaviour,
    /// Records whether an Authorization header arrived, for the key-handling tests.
    saw_authorization: Arc<AtomicUsize>,
    seen_authorization_value: Arc<std::sync::Mutex<Option<String>>>,
    last_body: Arc<std::sync::Mutex<Option<serde_json::Value>>>,
}

async fn completions(
    State(state): State<MockState>,
    headers: HeaderMap,
    body: Option<Json<serde_json::Value>>,
) -> Response {
    if let Some(value) = headers.get("authorization") {
        state.saw_authorization.fetch_add(1, Ordering::SeqCst);
        *state.seen_authorization_value.lock().unwrap() =
            Some(value.to_str().unwrap_or_default().to_owned());
    }
    if let Some(Json(body)) = body {
        *state.last_body.lock().unwrap() = Some(body);
    }

    match state.behaviour {
        Behaviour::Reply => Json(serde_json::json!({
            "model": "mock-model",
            "choices": [{ "message": { "role": "assistant", "content": "ok" } }]
        }))
        .into_response(),
        Behaviour::EmptyContent => Json(serde_json::json!({
            "model": "mock-model",
            "choices": [{ "message": { "role": "assistant", "content": "" } }]
        }))
        .into_response(),
        Behaviour::NoChoices => Json(serde_json::json!({
            "model": "mock-model",
            "choices": []
        }))
        .into_response(),
        Behaviour::ServerError => (
            StatusCode::INTERNAL_SERVER_ERROR,
            // Deliberately secret-looking text: it must never reach the client.
            Json(serde_json::json!({
                "error": { "message": "invalid api key sk-SUPERSECRET", "code": "bad_key" }
            })),
        )
            .into_response(),
        Behaviour::ClientError => (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": { "message": "Incorrect API key provided: sk-SUPERSECRET" }
            })),
        )
            .into_response(),
        Behaviour::RateLimited => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({
                "error": { "message": "rate limit exceeded for key sk-SUPERSECRET" }
            })),
        )
            .into_response(),
        Behaviour::Stall => {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Json(serde_json::json!({ "choices": [] })).into_response()
        }
        Behaviour::StallMidBody => {
            // A body stream that emits a prefix and then never completes.
            let stream = futures_util::StreamExt::chain(
                futures_util::stream::once(async {
                    Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"{\"choices\":"))
                }),
                futures_util::stream::once(async {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"[]}"))
                }),
            );
            Response::builder()
                .header("content-type", "application/json")
                .body(axum::body::Body::from_stream(stream))
                .expect("response builds")
        }
        Behaviour::Oversized => {
            // 64 chunks of 64 KiB is 4 MiB, comfortably past the 1 MiB read limit.
            let stream =
                futures_util::stream::iter((0..64).map(|_| {
                    Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'x'; 64 * 1024]))
                }));
            Response::builder()
                .header("content-type", "application/json")
                .body(axum::body::Body::from_stream(stream))
                .expect("response builds")
        }
    }
}

struct Upstream {
    address: SocketAddr,
    saw_authorization: Arc<AtomicUsize>,
    seen_authorization_value: Arc<std::sync::Mutex<Option<String>>>,
    last_body: Arc<std::sync::Mutex<Option<serde_json::Value>>>,
}

async fn start_upstream(behaviour: Behaviour) -> Upstream {
    let saw_authorization = Arc::new(AtomicUsize::new(0));
    let seen_authorization_value = Arc::new(std::sync::Mutex::new(None));
    let last_body = Arc::new(std::sync::Mutex::new(None));
    let state = MockState {
        behaviour,
        saw_authorization: Arc::clone(&saw_authorization),
        seen_authorization_value: Arc::clone(&seen_authorization_value),
        last_body: Arc::clone(&last_body),
    };
    let app = Router::new()
        .route("/v1/chat/completions", post(completions))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("ephemeral port binds");
    let address = listener.local_addr().expect("listener has an address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Upstream {
        address,
        saw_authorization,
        seen_authorization_value,
        last_body,
    }
}

const TEST_KEY: &str = "sk-test-do-not-echo-12345";

fn config_for(upstream: &Upstream, pairs: &[(&str, &str)]) -> Config {
    let base_url = format!("http://{}/v1", upstream.address);
    let owned: Vec<(String, String)> = pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect();
    Config::from_lookup(move |key: &str| match key {
        "LLM_PROVIDER_BASE_URL" => Some(base_url.clone()),
        "LLM_MODEL" => Some("configured-model".to_owned()),
        other => owned
            .iter()
            .find(|(name, _)| name == other)
            .map(|(_, value)| value.clone()),
    })
    .expect("test configuration is complete")
}

async fn chat(config: &Config, payload: &str) -> (StatusCode, String) {
    let state = AppState::new(config.llm.clone()).expect("client builds");
    let response = router(state, &config.cors)
        .oneshot(
            Request::post("/v1/chat")
                .header("content-type", "application/json")
                .body(axum::body::Body::from(payload.to_owned()))
                .unwrap(),
        )
        .await
        .expect("router answers");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body collects")
        .to_bytes();
    (status, String::from_utf8(bytes.to_vec()).expect("UTF-8"))
}

const ASK: &str = r#"{"messages":[{"role":"user","content":"Reply with the word ok."}]}"#;

#[tokio::test]
async fn a_successful_upstream_reply_is_returned_with_the_model() {
    let upstream = start_upstream(Behaviour::Reply).await;
    let config = config_for(&upstream, &[]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::OK);
    let parsed: serde_json::Value = serde_json::from_str(&body).expect("JSON reply");
    assert_eq!(parsed["reply"], "ok");
    assert_eq!(parsed["model"], "mock-model");
}

#[tokio::test]
async fn the_server_owned_system_prompt_and_configured_model_are_sent_upstream() {
    let upstream = start_upstream(Behaviour::Reply).await;
    let config = config_for(&upstream, &[("LLM_MAX_TOKENS", "777")]);
    let (status, _) = chat(&config, ASK).await;
    assert_eq!(status, StatusCode::OK);

    let sent = upstream
        .last_body
        .lock()
        .unwrap()
        .clone()
        .expect("a body arrived");
    assert_eq!(sent["model"], "configured-model");
    assert_eq!(sent["max_tokens"], 777);
    let messages = sent["messages"].as_array().expect("messages array");
    assert_eq!(messages[0]["role"], "system");
    let system = messages[0]["content"].as_str().unwrap().to_lowercase();
    assert!(system.contains("cannot"));
    assert!(system.contains("sign"));
    assert_eq!(messages[1]["role"], "user");
    assert_eq!(messages.len(), 2, "exactly one system turn is prepended");
}

#[tokio::test]
async fn empty_content_is_reported_as_an_upstream_error() {
    let upstream = start_upstream(Behaviour::EmptyContent).await;
    let config = config_for(&upstream, &[]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.contains("CHAT.UPSTREAM_UNUSABLE"));
    // The message points the operator at the usual cause rather than failing opaquely.
    assert!(body.contains("LLM_MAX_TOKENS"));
}

#[tokio::test]
async fn absent_choices_are_reported_as_an_upstream_error() {
    let upstream = start_upstream(Behaviour::NoChoices).await;
    let config = config_for(&upstream, &[]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.contains("CHAT.UPSTREAM_UNUSABLE"));
}

#[tokio::test]
async fn an_upstream_500_becomes_a_sanitized_502() {
    let upstream = start_upstream(Behaviour::ServerError).await;
    let config = config_for(&upstream, &[("LLM_API_KEY", TEST_KEY)]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.contains("CHAT.UPSTREAM_UNAVAILABLE"));
    // Nothing from the provider's body is echoed.
    assert!(!body.contains("SUPERSECRET"));
    assert!(!body.contains("bad_key"));
}

#[tokio::test]
async fn an_upstream_401_becomes_a_sanitized_502() {
    let upstream = start_upstream(Behaviour::ClientError).await;
    let config = config_for(&upstream, &[("LLM_API_KEY", TEST_KEY)]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.contains("CHAT.UPSTREAM_REJECTED"));
    assert!(!body.contains("SUPERSECRET"));
    assert!(!body.contains("Incorrect API key"));
}

#[tokio::test]
async fn a_stalled_upstream_times_out_as_a_gateway_timeout() {
    let upstream = start_upstream(Behaviour::Stall).await;
    let config = config_for(&upstream, &[("LLM_TIMEOUT_SECS", "1")]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
    assert!(body.contains("CHAT.UPSTREAM_TIMEOUT"));
}

/// Regression: a provider that is slow to finish streaming its body used to be reported as
/// `UPSTREAM_UNUSABLE`, which sent operators looking at their token budget instead of the timeout.
#[tokio::test]
async fn a_provider_that_stalls_mid_body_is_reported_as_a_timeout() {
    let upstream = start_upstream(Behaviour::StallMidBody).await;
    let config = config_for(&upstream, &[("LLM_TIMEOUT_SECS", "1")]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
    assert!(body.contains("CHAT.UPSTREAM_TIMEOUT"));
    assert!(
        !body.contains("LLM_MAX_TOKENS"),
        "a timeout must not be reported as a token-budget problem"
    );
}

/// A provider quota is distinguishable from a rejection, so callers can back off instead of
/// treating it as a configuration fault.
#[tokio::test]
async fn an_upstream_429_becomes_a_sanitized_rate_limit_error() {
    let upstream = start_upstream(Behaviour::RateLimited).await;
    let config = config_for(&upstream, &[("LLM_API_KEY", TEST_KEY)]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(body.contains("CHAT.UPSTREAM_RATE_LIMITED"));
    assert!(!body.contains("SUPERSECRET"));
}

/// The provider is a third party: its response must be bounded like any other untrusted input.
#[tokio::test]
async fn an_oversized_upstream_response_is_cut_off_rather_than_buffered_whole() {
    let upstream = start_upstream(Behaviour::Oversized).await;
    let config = config_for(&upstream, &[]);
    let (status, body) = chat(&config, ASK).await;

    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.contains("CHAT.UPSTREAM_UNUSABLE"));
    assert!(
        body.len() < 4 * 1024,
        "the oversized provider body must not be echoed"
    );
}

#[tokio::test]
async fn the_authorization_header_is_sent_only_when_a_key_is_configured() {
    let keyed = start_upstream(Behaviour::Reply).await;
    let config = config_for(&keyed, &[("LLM_API_KEY", TEST_KEY)]);
    let (status, _) = chat(&config, ASK).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keyed.saw_authorization.load(Ordering::SeqCst), 1);
    assert_eq!(
        keyed.seen_authorization_value.lock().unwrap().clone(),
        Some(format!("Bearer {TEST_KEY}"))
    );

    let keyless = start_upstream(Behaviour::Reply).await;
    let config = config_for(&keyless, &[]);
    let (status, _) = chat(&config, ASK).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        keyless.saw_authorization.load(Ordering::SeqCst),
        0,
        "no Authorization header may be sent without a configured key"
    );

    let blank = start_upstream(Behaviour::Reply).await;
    let config = config_for(&blank, &[("LLM_API_KEY", "   ")]);
    let (status, _) = chat(&config, ASK).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        blank.saw_authorization.load(Ordering::SeqCst),
        0,
        "a blank key must be treated as absent"
    );
}

/// The key must not appear in any response body, on any path.
#[tokio::test]
async fn no_response_ever_contains_the_configured_key() {
    for behaviour in [
        Behaviour::Reply,
        Behaviour::EmptyContent,
        Behaviour::NoChoices,
        Behaviour::ServerError,
        Behaviour::ClientError,
        Behaviour::RateLimited,
    ] {
        let upstream = start_upstream(behaviour).await;
        let config = config_for(&upstream, &[("LLM_API_KEY", TEST_KEY)]);

        for payload in [
            ASK,
            r#"{"messages":[]}"#,
            r#"{"messages":[{"role":"system","content":"x"}]}"#,
            r#"not json at all"#,
        ] {
            let (_, body) = chat(&config, payload).await;
            assert!(
                !body.contains(TEST_KEY),
                "the configured key leaked into a response body"
            );
            assert!(
                !body.to_lowercase().contains("bearer"),
                "a response body mentioned bearer auth"
            );
        }
    }
}

/// A client cannot redirect the proxy at another provider through the request body.
#[tokio::test]
async fn client_supplied_provider_fields_are_ignored() {
    let upstream = start_upstream(Behaviour::Reply).await;
    let config = config_for(&upstream, &[]);
    let (status, _) = chat(
        &config,
        r#"{"messages":[{"role":"user","content":"hi"}],
            "model":"attacker-model",
            "base_url":"https://evil.test/v1",
            "api_key":"sk-attacker",
            "max_tokens":1}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let sent = upstream
        .last_body
        .lock()
        .unwrap()
        .clone()
        .expect("a body arrived");
    assert_eq!(sent["model"], "configured-model");
    assert_eq!(sent["max_tokens"], 1024);
}

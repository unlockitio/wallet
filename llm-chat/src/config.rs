//! Boot configuration, read once through a lookup function so tests can supply values without
//! touching the process environment. There is deliberately no dotenv loading: Compose and the
//! shell own the environment.

use std::{net::SocketAddr, time::Duration};

use http::HeaderValue;

/// Failures that stop startup. The service fails fast rather than booting a half-configured proxy.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0} is required")]
    Missing(&'static str),
    #[error("{0} is not valid: {1}")]
    Invalid(&'static str, String),
}

/// Upstream provider settings. None of these are client controlled: the browser cannot choose the
/// provider, the model, the key or the token budget.
///
/// `Debug` is implemented by hand: the derived one would print the API key, and this type ends up
/// in error paths and startup logs.
#[derive(Clone)]
pub struct LlmConfig {
    /// OpenAI-compatible base URL, e.g. `https://example.test/v1`.
    pub base_url: String,
    pub model: String,
    /// `None` when `LLM_API_KEY` is absent or empty, in which case no `Authorization` header is
    /// sent at all. Keyless endpoints are a supported default.
    pub api_key: Option<String>,
    pub timeout: Duration,
    pub max_tokens: u32,
}

impl LlmConfig {
    /// The chat completions endpoint derived from the configured base URL.
    pub fn completions_url(&self) -> String {
        format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
    }
}

impl std::fmt::Debug for LlmConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LlmConfig")
            .field("base_url", &self.base_url)
            .field("model", &self.model)
            // Never the key itself, only whether one is configured.
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("timeout", &self.timeout)
            .field("max_tokens", &self.max_tokens)
            .finish()
    }
}

/// Browser origins allowed to call this service. There is no wildcard option.
#[derive(Clone, Debug, Default)]
pub struct CorsConfig {
    pub origins: Vec<HeaderValue>,
    /// Opt-in for local development: accept any `chrome-extension://` origin. The extension's ID
    /// differs per unpacked install, so pinning one origin is impractical before packaging.
    pub allow_extension_origins: bool,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub bind: SocketAddr,
    pub llm: LlmConfig,
    pub cors: CorsConfig,
}

fn present(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn parse<T: std::str::FromStr>(
    key: &'static str,
    raw: Option<String>,
    default: T,
) -> Result<T, ConfigError>
where
    T::Err: std::fmt::Display,
{
    match present(raw) {
        None => Ok(default),
        Some(value) => value
            .parse::<T>()
            .map_err(|error| ConfigError::Invalid(key, error.to_string())),
    }
}

impl Config {
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let bind: SocketAddr = parse(
            "BIND_ADDR",
            lookup("BIND_ADDR"),
            SocketAddr::from(([127, 0, 0, 1], 8090)),
        )?;

        let base_url = present(lookup("LLM_PROVIDER_BASE_URL"))
            .ok_or(ConfigError::Missing("LLM_PROVIDER_BASE_URL"))?;
        // Fail at boot rather than on the first chat request: a base URL that is not an absolute
        // http(s) URL with a host can never produce a working upstream call.
        let parsed = base_url
            .parse::<http::Uri>()
            .map_err(|error| ConfigError::Invalid("LLM_PROVIDER_BASE_URL", error.to_string()))?;
        match parsed.scheme_str() {
            Some("http" | "https") => {}
            Some(other) => {
                return Err(ConfigError::Invalid(
                    "LLM_PROVIDER_BASE_URL",
                    format!("scheme {other} is not supported; use http or https"),
                ));
            }
            None => {
                return Err(ConfigError::Invalid(
                    "LLM_PROVIDER_BASE_URL",
                    "must be an absolute URL including the scheme".to_owned(),
                ));
            }
        }
        if parsed.host().is_none() {
            return Err(ConfigError::Invalid(
                "LLM_PROVIDER_BASE_URL",
                "must include a host".to_owned(),
            ));
        }

        let model = present(lookup("LLM_MODEL")).ok_or(ConfigError::Missing("LLM_MODEL"))?;

        // A key containing a newline or other illegal header byte would fail on every request.
        // Catching it at startup keeps the failure out of the request path; the key itself never
        // appears in the message.
        let api_key = present(lookup("LLM_API_KEY"));
        if let Some(key) = &api_key
            && HeaderValue::from_str(&format!("Bearer {key}")).is_err()
        {
            return Err(ConfigError::Invalid(
                "LLM_API_KEY",
                "contains characters that cannot be sent in an HTTP header".to_owned(),
            ));
        }

        let timeout_secs: u64 = parse("LLM_TIMEOUT_SECS", lookup("LLM_TIMEOUT_SECS"), 60)?;
        if timeout_secs == 0 {
            return Err(ConfigError::Invalid(
                "LLM_TIMEOUT_SECS",
                "must be at least one second".to_owned(),
            ));
        }
        let max_tokens: u32 = parse("LLM_MAX_TOKENS", lookup("LLM_MAX_TOKENS"), 1024)?;
        if max_tokens == 0 {
            return Err(ConfigError::Invalid(
                "LLM_MAX_TOKENS",
                "must be at least one token".to_owned(),
            ));
        }

        let mut origins = Vec::new();
        for origin in present(lookup("CHAT_ALLOWED_ORIGINS"))
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|origin| !origin.is_empty())
        {
            origins
                .push(HeaderValue::from_str(origin).map_err(|_| {
                    ConfigError::Invalid("CHAT_ALLOWED_ORIGINS", origin.to_owned())
                })?);
        }

        let allow_extension_origins = match present(lookup("CHAT_ALLOW_EXTENSION_ORIGINS")) {
            None => false,
            Some(value) => match value.to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => true,
                "false" | "0" | "no" => false,
                other => {
                    return Err(ConfigError::Invalid(
                        "CHAT_ALLOW_EXTENSION_ORIGINS",
                        other.to_owned(),
                    ));
                }
            },
        };

        Ok(Self {
            bind,
            llm: LlmConfig {
                base_url,
                model,
                api_key,
                timeout: Duration::from_secs(timeout_secs),
                max_tokens,
            },
            cors: CorsConfig {
                origins,
                allow_extension_origins,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |key: &str| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| (*value).to_owned())
        }
    }

    #[test]
    fn defaults_apply_and_an_empty_key_means_no_authorization_header() {
        let config = Config::from_lookup(lookup(&[
            ("LLM_PROVIDER_BASE_URL", "https://example.test/v1"),
            ("LLM_MODEL", "auto"),
            ("LLM_API_KEY", "   "),
        ]))
        .expect("configuration is complete");

        assert_eq!(config.llm.api_key, None);
        assert_eq!(config.llm.max_tokens, 1024);
        assert_eq!(config.llm.timeout, Duration::from_secs(60));
        assert_eq!(config.bind.port(), 8090);
        assert!(!config.cors.allow_extension_origins);
        assert!(config.cors.origins.is_empty());
        assert_eq!(
            config.llm.completions_url(),
            "https://example.test/v1/chat/completions"
        );
    }

    #[test]
    fn a_trailing_slash_in_the_base_url_does_not_double_up() {
        let config = Config::from_lookup(lookup(&[
            ("LLM_PROVIDER_BASE_URL", "https://example.test/v1/"),
            ("LLM_MODEL", "auto"),
        ]))
        .expect("configuration is complete");

        assert_eq!(
            config.llm.completions_url(),
            "https://example.test/v1/chat/completions"
        );
    }

    #[test]
    fn a_missing_base_url_or_model_fails_fast() {
        let missing_url = Config::from_lookup(lookup(&[("LLM_MODEL", "auto")]));
        assert!(matches!(
            missing_url,
            Err(ConfigError::Missing("LLM_PROVIDER_BASE_URL"))
        ));

        let missing_model = Config::from_lookup(lookup(&[(
            "LLM_PROVIDER_BASE_URL",
            "https://example.test/v1",
        )]));
        assert!(matches!(
            missing_model,
            Err(ConfigError::Missing("LLM_MODEL"))
        ));
    }

    #[test]
    fn origins_are_parsed_as_a_comma_list_and_extension_opt_in_is_explicit() {
        let config = Config::from_lookup(lookup(&[
            ("LLM_PROVIDER_BASE_URL", "https://example.test/v1"),
            ("LLM_MODEL", "auto"),
            (
                "CHAT_ALLOWED_ORIGINS",
                "http://127.0.0.1:3000, http://localhost:3000",
            ),
            ("CHAT_ALLOW_EXTENSION_ORIGINS", "TRUE"),
        ]))
        .expect("configuration is complete");

        assert_eq!(config.cors.origins.len(), 2);
        assert!(config.cors.allow_extension_origins);
    }

    #[test]
    fn a_base_url_that_cannot_work_is_rejected_at_startup() {
        for base_url in [
            "ftp://example.test/v1",
            "example.test/v1",
            "/v1",
            "not a url at all",
        ] {
            let result = Config::from_lookup(|key: &str| match key {
                "LLM_PROVIDER_BASE_URL" => Some(base_url.to_owned()),
                "LLM_MODEL" => Some("auto".to_owned()),
                _ => None,
            });
            assert!(
                matches!(
                    result,
                    Err(ConfigError::Invalid("LLM_PROVIDER_BASE_URL", _))
                ),
                "{base_url} should be rejected"
            );
        }
    }

    #[test]
    fn a_key_that_cannot_be_sent_as_a_header_is_rejected_at_startup() {
        let result = Config::from_lookup(|key: &str| match key {
            "LLM_PROVIDER_BASE_URL" => Some("https://example.test/v1".to_owned()),
            "LLM_MODEL" => Some("auto".to_owned()),
            "LLM_API_KEY" => Some("bad\nkey".to_owned()),
            _ => None,
        });
        match result {
            Err(ConfigError::Invalid("LLM_API_KEY", message)) => {
                // The failure names the variable but never repeats the value.
                assert!(!message.contains("bad"), "{message}");
            }
            other => panic!("expected an LLM_API_KEY error, got {other:?}"),
        }
    }

    #[test]
    fn debug_output_never_contains_the_key() {
        let config = Config::from_lookup(lookup(&[
            ("LLM_PROVIDER_BASE_URL", "https://example.test/v1"),
            ("LLM_MODEL", "auto"),
            ("LLM_API_KEY", "sk-secret-value-98765"),
        ]))
        .expect("configuration is complete");

        let rendered = format!("{:?} {:?}", config.llm, config);
        assert!(!rendered.contains("sk-secret-value-98765"), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
    }

    #[test]
    fn nonsense_numbers_and_flags_are_rejected() {
        for (key, value) in [
            ("LLM_MAX_TOKENS", "zero"),
            ("LLM_MAX_TOKENS", "0"),
            ("LLM_TIMEOUT_SECS", "0"),
            ("CHAT_ALLOW_EXTENSION_ORIGINS", "maybe"),
            ("BIND_ADDR", "not-an-address"),
        ] {
            let result = Config::from_lookup(|key_requested: &str| match key_requested {
                "LLM_PROVIDER_BASE_URL" => Some("https://example.test/v1".to_owned()),
                "LLM_MODEL" => Some("auto".to_owned()),
                requested if requested == key => Some(value.to_owned()),
                _ => None,
            });
            assert!(
                matches!(result, Err(ConfigError::Invalid(..))),
                "{key}={value} should be rejected"
            );
        }
    }
}

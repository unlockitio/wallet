use llm_chat::{
    app::{self, BoxError},
    config::Config,
    telemetry,
};

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    let lookup = |key: &str| std::env::var(key).ok();
    // Compose cannot probe a distroless image with curl, so the binary probes itself.
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        return app::healthcheck(lookup("BIND_ADDR")).await;
    }
    telemetry::init();
    app::run(Config::from_lookup(lookup)?, app::shutdown_signal()).await
}

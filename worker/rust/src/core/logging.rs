use serde_json::{Value, json};
use worker::Env;

use super::{http::ApiError, units::Amount};

pub(crate) fn environment(env: &Env) -> &'static str {
    match env
        .var("MOLIS_ENVIRONMENT")
        .ok()
        .map(|value| value.to_string())
        .as_deref()
    {
        Some("prod") => "prod",
        Some("test") => "test",
        Some("dev") => "dev",
        _ => "unknown",
    }
}

pub(crate) fn event<const N: usize>(
    name: &'static str,
    env: &'static str,
    request_id: &str,
    fields: [(&'static str, Value); N],
    error: bool,
) {
    let envelope = [
        ("schema", json!(1)),
        ("service", json!("molis-billing")),
        ("env", json!(env)),
        ("event", json!(name)),
        ("request_id", json!(request_id)),
    ];
    let message = Value::Object(
        fields
            .into_iter()
            .chain(envelope)
            .map(|(name, value)| (name.into(), value))
            .collect(),
    );
    if error {
        worker::console_error!("{message}");
    } else {
        worker::console_log!("{message}");
    }
}

#[derive(Clone, Copy)]
pub(crate) struct RequestEvents<'a> {
    pub(crate) env: &'static str,
    pub(crate) id: &'a str,
}

impl<'a> RequestEvents<'a> {
    pub(crate) fn new(env: &Env, id: &'a str) -> Self {
        Self {
            env: environment(env),
            id,
        }
    }

    pub(crate) fn order(
        self,
        action: &'static str,
        provider: &'static str,
        error: Option<&ApiError>,
    ) {
        event(
            "billing.order.event",
            self.env,
            self.id,
            [
                ("action", json!(action)),
                ("provider", json!(provider)),
                (
                    "outcome",
                    json!(if error.is_some() { "failed" } else { "success" }),
                ),
                (
                    "error_code",
                    json!(error.map_or("none", |error| error.code)),
                ),
            ],
            error.is_some_and(|error| error.status >= 500),
        );
    }

    pub(crate) fn credit(self, action: &'static str, amount: Amount, error: Option<&ApiError>) {
        event(
            "billing.credit.event",
            self.env,
            self.id,
            [
                ("action", json!(action)),
                (
                    "outcome",
                    json!(if error.is_some() { "failed" } else { "success" }),
                ),
                (
                    "error_code",
                    json!(error.map_or("none", |error| error.code)),
                ),
                ("amount", json!(amount)),
            ],
            error.is_some_and(|error| error.status >= 500),
        );
    }

    pub(crate) fn renew(
        self,
        renew_count: i64,
        expires_at: i64,
        capped: bool,
        error: Option<&ApiError>,
    ) {
        event(
            "billing.credit.renew",
            self.env,
            self.id,
            [
                ("action", json!("renew")),
                (
                    "outcome",
                    json!(if error.is_some() { "failed" } else { "success" }),
                ),
                (
                    "error_code",
                    json!(error.map_or("none", |error| error.code)),
                ),
                ("renew_count", json!(renew_count)),
                ("expires_at", json!(expires_at)),
                ("capped", json!(capped)),
            ],
            error.is_some_and(|error| error.status >= 500),
        );
    }

    pub(crate) fn reconcile(
        self,
        reason: &'static str,
        requested_units: Amount,
        error: Option<&ApiError>,
    ) {
        event(
            "billing.credit.reconcile",
            self.env,
            self.id,
            [
                ("action", json!("reconcile")),
                (
                    "outcome",
                    json!(if error.is_some() { "failed" } else { "success" }),
                ),
                (
                    "error_code",
                    json!(error.map_or("none", |error| error.code)),
                ),
                ("reason", json!(reason)),
                ("requested_units", json!(requested_units)),
            ],
            error.is_some_and(|error| error.status >= 500),
        );
    }
}

use serde::Serialize;
use serde_json::json;
use worker::{D1Database, Env};

use crate::{
    core::{
        http::{ApiError, ApiResult, generated_id},
        idempotency,
        logging::{self, RequestEvents},
        storage,
    },
    credit,
    orders::Orders,
};

use super::rollup;

pub(crate) const CLEANUP_BATCH: u32 = 32;
pub(crate) const BUDGET_MS: i64 = 8_000;

#[derive(Default)]
pub(crate) struct BatchResult {
    pub(crate) processed: usize,
    pub(crate) failed: usize,
}

#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
enum Step {
    Complete { processed: usize, failed: usize },
    Failed { code: &'static str },
    Skipped,
}

impl Step {
    fn has_failure(&self) -> bool {
        matches!(
            self,
            Self::Failed { .. } | Self::Complete { failed: 1.., .. }
        )
    }
}

pub(crate) struct MaintenanceLog<'a> {
    pub(crate) events: RequestEvents<'a>,
}

impl<'a> MaintenanceLog<'a> {
    pub(crate) fn new(env: &Env, request_id: &'a str) -> Self {
        Self {
            events: RequestEvents::new(env, request_id),
        }
    }

    pub(crate) fn failure(&self, task: &'static str, error: &ApiError) {
        logging::event(
            "billing.maintenance.failure",
            self.events.env,
            self.events.id,
            [("task", json!(task)), ("code", json!(error.code))],
            true,
        );
    }

    fn step(&self, task: &'static str, result: ApiResult<BatchResult>) -> Step {
        match result {
            Ok(result) => Step::Complete {
                processed: result.processed,
                failed: result.failed,
            },
            Err(error) => {
                self.failure(task, &error);
                Step::Failed { code: error.code }
            }
        }
    }

    fn finish(
        &self,
        started: i64,
        database_available: bool,
        expire: Step,
        sync: Step,
        purge: Step,
        rollup: Step,
    ) {
        let duration = (storage::now() - started).max(0);
        let failed = !database_available
            || expire.has_failure()
            || sync.has_failure()
            || purge.has_failure()
            || rollup.has_failure();
        logging::event(
            "billing.maintenance",
            self.events.env,
            self.events.id,
            [
                ("duration_ms", json!(duration)),
                ("budget_exhausted", json!(duration >= BUDGET_MS)),
                ("failed", json!(failed)),
                ("expire", json!(expire)),
                ("sync", json!(sync)),
                ("purge", json!(purge)),
                ("rollup", json!(rollup)),
            ],
            failed,
        );
    }
}

pub(crate) async fn run(env: &Env) {
    let started = storage::now();
    let id = generated_id();
    let log = MaintenanceLog::new(env, &id);
    let Ok(db) = env.d1("DB") else {
        log.failure("maintenance", &ApiError::BILLING_UNAVAILABLE);
        log.finish(
            started,
            false,
            Step::Skipped,
            Step::Skipped,
            Step::Skipped,
            Step::Skipped,
        );
        return;
    };
    run_at(&db, started, &log).await;
}

pub(crate) async fn run_at(db: &D1Database, now: i64, log: &MaintenanceLog<'_>) {
    let started = storage::now();
    let deadline = started + BUDGET_MS;
    // Start each independent phase with its own share of the common deadline.
    // One backlogged phase cannot prevent another from getting a D1 turn.
    let phase_deadline = started + BUDGET_MS / 2;
    let expire_orders = async {
        Orders::for_maintenance(db, now)
            .expire_pending(log, phase_deadline)
            .await
    };
    let (expire, sync, purge) = futures_util::future::join3(
        expire_orders,
        credit::sync_due(db, now, log, deadline),
        idempotency::purge_expired(db, now, CLEANUP_BATCH),
    )
    .await;
    let expire = log.step("orders.expire", expire);
    let sync_ready = sync.is_ok();
    let sync = log.step("credits.sync", sync);
    let purge = log.step(
        "receipts.purge",
        purge.map(|processed| BatchResult {
            processed,
            failed: 0,
        }),
    );
    let rollup = if sync_ready {
        match rollup::run(db, now, deadline).await {
            Ok(progress) => Step::Complete {
                processed: progress.processed,
                failed: 0,
            },
            Err(error) => {
                log.failure("credits.rollup", &error);
                Step::Failed { code: error.code }
            }
        }
    } else {
        Step::Skipped
    };
    log.finish(started, true, expire, sync, purge, rollup);
}

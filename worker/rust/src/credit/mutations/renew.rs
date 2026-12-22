use crate::core::http::{ApiError, ApiResult};

use super::super::model::Delta;
use super::{
    holds::{HoldRow, HoldStatus},
    runner::Write,
    types::{AI_HOLD_TTL_MS, HOLD_LIFETIME_MS, MAX_RENEWALS, Mutation},
};

pub(super) fn parse_sequence(reference_id: &str, idempotency_key: &str) -> ApiResult<i64> {
    let prefix = format!("{reference_id}.renew.");
    let suffix = idempotency_key
        .strip_prefix(&prefix)
        .ok_or(ApiError::INVALID_REQUEST)?;
    if suffix.is_empty()
        || suffix.starts_with('0')
        || !suffix.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(ApiError::INVALID_REQUEST);
    }
    suffix.parse::<i64>().map_err(|_| ApiError::INVALID_REQUEST)
}

impl Write<'_> {
    /// Extends an active hold by a rolling 180s window, never past 900s from creation.
    pub(super) fn renew(&self, row: &HoldRow, sequence: i64) -> ApiResult<Mutation> {
        if row.status != HoldStatus::Open || self.now >= row.expires_at {
            return Err(ApiError::VERSION_CONFLICT);
        }
        let expected = row
            .renew_count
            .checked_add(1)
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
        if sequence != expected || expected > MAX_RENEWALS {
            return Err(ApiError::VERSION_CONFLICT);
        }
        let lifetime_end = row
            .created_at
            .checked_add(HOLD_LIFETIME_MS)
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
        if lifetime_end <= self.now {
            return Err(ApiError::VERSION_CONFLICT);
        }
        let proposed = self
            .now
            .checked_add(AI_HOLD_TTL_MS)
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
        let mut hold = row.snapshot();
        hold.renew_count = expected;
        hold.expires_at = proposed.min(lifetime_end);
        let statements = row.update_renew(self.db, &hold, self.now)?.to_vec();
        Ok(Mutation {
            statements,
            period_id: None,
            hold: Some(hold),
            ledger_hold: false,
            kind: "HOLD_RENEW",
            delta: Delta::default(),
            occurred_at: self.usage.occurred_at,
            amount: None,
            remaining_available: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renewal_sequence_keys_are_strict() {
        assert_eq!(parse_sequence("job-1", "job-1.renew.1"), Ok(1));
        assert_eq!(parse_sequence("job-1", "job-1.renew.15"), Ok(15));
        for invalid in [
            "job-1.renew.0",
            "job-1.renew.01",
            "job-1.renew.",
            "job-1.renew.x",
            "job-2.renew.1",
            "job-1.renew.1.2",
            "job-1",
        ] {
            assert_eq!(
                parse_sequence("job-1", invalid),
                Err(ApiError::INVALID_REQUEST)
            );
        }
    }
}

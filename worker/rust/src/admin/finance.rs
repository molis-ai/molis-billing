//! Financial arithmetic shared by platform billing administration.

use crate::core::{
    calendar::Interval,
    http::{ApiError, ApiResult},
    units::Amount,
};
use crate::orders::period_revenue;

pub(super) fn revenue_for_period(
    amount_minor: Amount,
    interval: Interval,
    month_index: i64,
) -> ApiResult<i128> {
    let parts = period_revenue(amount_minor, interval)?;
    let index = usize::try_from(month_index).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    parts
        .get(index)
        .map(|part| part.wide())
        .ok_or(ApiError::BILLING_UNAVAILABLE)
}

fn round_div(numerator: i128, denominator: i128) -> ApiResult<i128> {
    if denominator <= 0 {
        return Err(ApiError::BILLING_UNAVAILABLE);
    }
    let negative = numerator < 0;
    let absolute = numerator
        .checked_abs()
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let doubled = absolute
        .checked_mul(2)
        .and_then(|value| value.checked_add(denominator))
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let divisor = denominator
        .checked_mul(2)
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let rounded = doubled / divisor;
    Ok(if negative { -rounded } else { rounded })
}

/// Margin uses net revenue in fen and cost in micro-CNY, rounded half away from zero.
pub(super) fn gross_margin_bps(
    net_revenue_minor: i128,
    total_cost_micro_cny: i128,
) -> ApiResult<Option<i64>> {
    if net_revenue_minor <= 0 {
        return Ok(None);
    }
    let revenue_micro = net_revenue_minor
        .checked_mul(10_000)
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let profit = revenue_micro
        .checked_sub(total_cost_micro_cny)
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let bps = round_div(profit, net_revenue_minor)?;
    i64::try_from(bps)
        .map(Some)
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)
}

pub(super) fn cost_minor_from_micro(value: i128) -> i128 {
    (value + 5_000) / 10_000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn five_hundred_yuan_sample_meets_the_ten_percent_margin_target() {
        // 500.00 yuan revenue, 3.00 yuan fee, 10.00 yuan loss, provider cost 500/1.15.
        let net_revenue_minor = 49_700;
        let provider_cost_micro_cny = 434_782_609;
        let loss_micro_cny = 10_000_000;
        let total_cost = provider_cost_micro_cny + loss_micro_cny;
        assert_eq!(cost_minor_from_micro(total_cost), 44_478);
        let margin = gross_margin_bps(net_revenue_minor, total_cost)
            .expect("valid margin")
            .expect("positive revenue");
        assert_eq!(margin, 1_051);
        assert!(margin >= 1_000);
    }

    #[test]
    fn non_positive_revenue_has_no_margin_and_negative_margins_round_symmetrically() {
        assert_eq!(gross_margin_bps(0, 1).expect("valid"), None);
        assert_eq!(gross_margin_bps(-1, 1).expect("valid"), None);
        assert_eq!(
            gross_margin_bps(10_000, 100_500_000).expect("valid"),
            Some(-50)
        );
        assert_eq!(
            gross_margin_bps(10_000, 100_000_000).expect("valid"),
            Some(0)
        );
    }
}

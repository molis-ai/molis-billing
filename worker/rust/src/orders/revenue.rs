//! Frozen order revenue basis and its service-period allocation.
use crate::core::{calendar::Interval, http::ApiResult, units::Amount};

/// The order price and monthly AI face value frozen from the purchased plan version.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RevenueBasis {
    pub(super) amount_minor: Amount,
    pub(super) ai_revenue_minor: Amount,
    pub(super) interval: Interval,
}

impl RevenueBasis {
    pub(super) const fn new(
        amount_minor: Amount,
        ai_revenue_minor: Amount,
        interval: Interval,
    ) -> Self {
        Self {
            amount_minor,
            ai_revenue_minor,
            interval,
        }
    }

    pub(super) fn period_revenue_minor(&self) -> ApiResult<Vec<Amount>> {
        period_revenue(self.amount_minor, self.interval)
    }
}

/// Only the purchase price is spread over the term. AI face value is already monthly.
pub(super) fn period_revenue(total: Amount, interval: Interval) -> ApiResult<Vec<Amount>> {
    let months = interval.months();
    let count = i128::from(months);
    let base = total.wide() / count;
    let remainder = total.wide() % count;
    (1..=months)
        .map(|month| {
            Amount::checked(if month == months {
                base + remainder
            } else {
                base
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn price_allocation_conserves_fen_and_assigns_remainder_to_last_period() {
        for value in [0, 1, 19_000, 69_000, 199_000, 499_000, i128::from(i64::MAX)] {
            let total = Amount::checked(value).expect("valid amount");
            assert_eq!(
                period_revenue(total, Interval::Month).expect("monthly allocation"),
                [total]
            );
            let parts = period_revenue(total, Interval::Year).expect("annual allocation");
            assert_eq!(parts.len(), 12);
            assert!(parts[..11].iter().all(|part| part.wide() == value / 12));
            assert_eq!(parts[11].wide(), value / 12 + value % 12);
            assert_eq!(parts.into_iter().map(Amount::wide).sum::<i128>(), value);
        }
    }
}

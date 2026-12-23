//! Managed model peak rates, in micro-CNY per million tokens.
use super::units::Amount;

pub(crate) const VERSION: &str = "v2026.12";
pub(crate) const TARGET_MARGIN_BPS: u32 = 1_000;
pub(crate) const MARKUP_BPS: u32 = 11_500;
const UNITS_PER_MICRO_CNY: i128 = 1_000;
const MILLION: i128 = 1_000_000;

pub(crate) const MODELS: [Rate; 2] = [
    Rate {
        model: "molis/deepseek-flash",
        hit: 40_000,
        miss: 2_000_000,
        output: 8_000_000,
        max_output_tokens: 16_384,
    },
    Rate {
        model: "molis/deepseek-v4-pro",
        hit: 300_000,
        miss: 9_000_000,
        output: 27_000_000,
        max_output_tokens: 32_768,
    },
];

pub(crate) struct Rate {
    pub(crate) model: &'static str,
    pub(crate) hit: u32,
    pub(crate) miss: u32,
    pub(crate) output: u32,
    pub(crate) max_output_tokens: u32,
}

impl Rate {
    /// Returns (cost in micro-CNY, requested units), or None if either exceeds D1.
    /// Three i64 counts times u32 prices fit i128 even before dividing by a million.
    pub(crate) const fn quote(
        &self,
        hit: Amount,
        miss: Amount,
        output: Amount,
    ) -> Option<(i128, i128)> {
        let total = hit.wide() * self.hit as i128
            + miss.wide() * self.miss as i128
            + output.wide() * self.output as i128;
        let cost = (total + MILLION - 1) / MILLION;
        let units = cost * UNITS_PER_MICRO_CNY * MARKUP_BPS as i128 / 10_000;
        if cost > i64::MAX as i128 || units > i64::MAX as i128 {
            return None;
        }
        Some((cost, units))
    }
}

// Reject an incomplete release or a multiplier that would round fractional units.
const fn validate_release(version: &str, target: u32, markup: u32, models: &[Rate]) {
    assert!(!version.is_empty() && target < 10_000);
    assert!(markup >= 10_000 && UNITS_PER_MICRO_CNY * markup as i128 % 10_000 == 0);
    let mut i = 0;
    while i < models.len() {
        let rate = &models[i];
        assert!(!rate.model.is_empty() && rate.max_output_tokens > 0);
        assert!(rate.hit <= rate.miss && rate.miss <= rate.output);
        assert!(matches!(
            rate.quote(Amount::ZERO, Amount::ZERO, Amount::ZERO),
            Some((0, 0))
        ));
        i += 1;
    }
}

const _: () = validate_release(VERSION, TARGET_MARGIN_BPS, MARKUP_BPS, &MODELS);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn shared_pricing_vectors() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/ai-pricing.json")).unwrap();
        assert_eq!(fixture["version"], VERSION);
        assert_eq!(fixture["targetMarginBps"], TARGET_MARGIN_BPS);
        assert_eq!(fixture["markupBps"], MARKUP_BPS);
        let models = fixture["models"].as_array().unwrap();
        assert_eq!(models.len(), MODELS.len());
        for (example, rate) in models.iter().zip(&MODELS) {
            assert_eq!(example["model"], rate.model);
            assert_eq!(example["maxOutputTokens"], rate.max_output_tokens);
            assert_eq!(
                example["microCnyPerMillion"],
                json!([
                    rate.hit.to_string(),
                    rate.miss.to_string(),
                    rate.output.to_string()
                ])
            );
            let cases = example["cases"].as_array().unwrap();
            assert!(!cases.is_empty());
            for case in cases {
                let [h, m, o]: [Amount; 3] =
                    serde_json::from_value(case["tokens"].clone()).unwrap();
                let (cost, units) = rate.quote(h, m, o).unwrap();
                assert_eq!(case["costMicroCny"], cost.to_string());
                assert_eq!(case["requestedUnits"], units.to_string());
            }
            let max = Amount::checked(i128::from(i64::MAX)).unwrap();
            assert!(rate.quote(Amount::ZERO, Amount::ZERO, max).is_none());
            assert!(rate.quote(max, Amount::ZERO, Amount::ZERO).is_none());
        }
    }
}

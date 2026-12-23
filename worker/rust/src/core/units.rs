//! Canonical decimal strings across JSON and D1. Only ledger deltas may be negative.
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use super::http::{ApiError, ApiResult};

pub(crate) type Amount = Decimal<false>;
pub(crate) type Signed = Decimal<true>;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Decimal<const SIGNED: bool>(i64);

impl<const SIGNED: bool> Decimal<SIGNED> {
    pub(crate) fn checked(value: i128) -> ApiResult<Self> {
        if !SIGNED && value < 0 {
            return Err(ApiError::BILLING_UNAVAILABLE);
        }
        i64::try_from(value)
            .map(Self)
            .map_err(|_| ApiError::BILLING_UNAVAILABLE)
    }

    pub(crate) const fn wide(self) -> i128 {
        self.0 as i128
    }
}

impl Amount {
    pub(crate) const ZERO: Self = Self(0);

    pub(crate) fn apply(self, delta: i128) -> ApiResult<Self> {
        Self::checked(
            self.wide()
                .checked_add(delta)
                .ok_or(ApiError::BILLING_UNAVAILABLE)?,
        )
    }
}

impl<const SIGNED: bool> Serialize for Decimal<SIGNED> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

impl<'de, const SIGNED: bool> Deserialize<'de> for Decimal<SIGNED> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        let value = text.parse::<i64>().map_err(de::Error::custom)?;
        if (!SIGNED && value < 0) || value.to_string() != text {
            return Err(de::Error::custom("expected a canonical decimal integer"));
        }
        Ok(Self(value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn canonical_signed_and_unsigned_ranges() {
        for invalid in [
            "",
            "+1",
            "00",
            "01",
            "-0",
            "-01",
            " 1",
            "1 ",
            "1.0",
            "1e3",
            "9223372036854775808",
            "-9223372036854775809",
        ] {
            assert!(from_value::<Signed>(json!(invalid)).is_err());
            assert!(from_value::<Amount>(json!(invalid)).is_err());
        }
        for invalid in [json!("-1"), json!(0), json!(null), json!(true)] {
            assert!(from_value::<Amount>(invalid).is_err());
        }
        for value in [i64::MIN, -10_000_000_000_000_001, 0, i64::MAX] {
            let text = json!(value.to_string());
            assert_eq!(json!(from_value::<Signed>(text.clone()).unwrap()), text);
        }
    }

    #[test]
    fn checked_accumulation_rejects_overflow_before_cast() {
        let max = Amount::checked(i128::from(i64::MAX)).unwrap();
        assert!(max.apply(1).is_err());
        assert!(max.apply(i128::MAX).is_err());
        assert!(Amount::ZERO.apply(-1).is_err());
        assert!(Signed::checked(i128::from(i64::MIN) - 1).is_err());
        assert_eq!(max.apply(-max.wide()).unwrap(), Amount::ZERO);
    }
}

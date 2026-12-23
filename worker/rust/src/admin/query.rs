//! Strict query, pagination, and body validation for platform billing administration.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use worker::Request;

use crate::core::{
    http::{ApiError, ApiResult, read_json, valid_id},
    pagination::{Cursor, Page},
};

pub(super) struct AdminQuery {
    params: BTreeMap<String, String>,
}

impl AdminQuery {
    pub(super) fn parse(request: &Request, allowed: &[&str]) -> ApiResult<Self> {
        let url = request.url().map_err(|_| ApiError::INVALID_REQUEST)?;
        let mut params = BTreeMap::new();
        for (key, value) in url.query_pairs() {
            let key = key.into_owned();
            if !allowed.contains(&key.as_str()) {
                return Err(ApiError::INVALID_REQUEST);
            }
            let value = value.into_owned();
            if value.is_empty()
                || value.len() > 2_048
                || value
                    .chars()
                    .any(|character| character.is_control() || character == '\u{fffd}')
                || (key != "cursor" && value.len() > 128)
            {
                return Err(ApiError::INVALID_REQUEST);
            }
            if params.insert(key, value).is_some() {
                return Err(ApiError::INVALID_REQUEST);
            }
        }
        Ok(Self { params })
    }

    pub(super) fn get(&self, key: &str) -> Option<&str> {
        self.params.get(key).map(String::as_str)
    }

    pub(super) fn require(&self, key: &str) -> ApiResult<&str> {
        self.get(key).ok_or(ApiError::INVALID_REQUEST)
    }

    pub(super) fn page(&self) -> ApiResult<Page> {
        let limit = match self.get("limit") {
            Some(raw) => {
                if !raw.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(ApiError::INVALID_REQUEST);
                }
                raw.parse::<u32>()
                    .ok()
                    .filter(|value| (1..=100).contains(value))
                    .ok_or(ApiError::INVALID_REQUEST)?
            }
            None => 20,
        };
        let cursor = self.get("cursor").map(Cursor::decode).transpose()?;
        Ok(Page { limit, cursor })
    }
}

pub(super) fn valid_identifier(value: &str) -> bool {
    valid_id(value)
}

pub(super) fn valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
}

pub(super) fn valid_search(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value
            .chars()
            .any(|character| character.is_control() || character == '\u{fffd}')
}

pub(super) fn valid_month(value: &str) -> bool {
    crate::maintenance::month_bounds(value).is_some()
}

pub(super) fn optional_month(query: &AdminQuery) -> ApiResult<Option<(i64, i64)>> {
    match query.get("month") {
        Some(value) => crate::maintenance::month_bounds(value)
            .map(Some)
            .ok_or(ApiError::INVALID_REQUEST),
        None => Ok(None),
    }
}

pub(super) async fn require_empty_object(request: &mut Request) -> ApiResult<()> {
    let body = read_json::<Map<String, Value>>(request).await?;
    if body.is_some_and(|object| !object.is_empty()) {
        return Err(ApiError::INVALID_REQUEST);
    }
    Ok(())
}

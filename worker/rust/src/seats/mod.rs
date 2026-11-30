//! Team seat allocation and current plan capacity.

mod repository;
mod service;

pub(crate) use repository::{seat_guard, seat_probe};
pub(crate) use service::handle;

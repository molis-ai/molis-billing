//! Capabilities enforced by the Billing user routes.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Capability {
    CatalogRead,
    SubscriptionRead,
    OrderRead,
    OrderManage,
    CreditBalanceRead,
    CreditLedgerRead,
    SeatRead,
    SeatManage,
}

impl Capability {
    pub(super) const fn code(self) -> &'static str {
        match self {
            Self::CatalogRead => "catalog.read",
            Self::SubscriptionRead => "subscription.read",
            Self::OrderRead => "order.read",
            Self::OrderManage => "order.manage",
            Self::CreditBalanceRead => "credit.balance.read",
            Self::CreditLedgerRead => "credit.ledger.read",
            Self::SeatRead => "seat.read",
            Self::SeatManage => "seat.manage",
        }
    }
}

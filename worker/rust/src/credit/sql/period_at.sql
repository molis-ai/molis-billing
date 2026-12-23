SELECT id, starts_at, expires_at, CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
       CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed, CAST(expired AS TEXT) AS expired, version, status
FROM billing_credit_period WHERE product=? AND owner_kind=? AND owner_id=?
  AND starts_at<=? AND expires_at>? AND status IN ('ACTIVE','EXPIRED')
ORDER BY starts_at DESC, id DESC LIMIT 1

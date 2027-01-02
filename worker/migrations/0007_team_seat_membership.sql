-- Legacy rows have no trustworthy generation. They grant no access and are
-- retired on the next verified roster reconciliation, before reassignment.
ALTER TABLE billing_team_seat ADD COLUMN membership_id TEXT;

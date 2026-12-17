CREATE TYPE settlement_status AS ENUM ('PENDING','PROCESSING','PAID','FAILED');

CREATE TABLE settlement_ledger (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  Partners_id             UUID NOT NULL REFERENCES Partnerss(id),
  payment_id            UUID NOT NULL REFERENCES payments(id),

  amount                NUMERIC(10,2) NOT NULL,
  status                settlement_status NOT NULL DEFAULT 'PENDING',

  razorpayx_payout_id   TEXT,
  razorpayx_transfer_id TEXT,
  payout_initiated_at   TIMESTAMPTZ,
  payout_completed_at   TIMESTAMPTZ,

  week_end_date         DATE,
  created_at            TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_settlement_Partners ON settlement_ledger(Partners_id, status);

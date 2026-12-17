-- Migration 037: Partners Bank Account Details & Single Primary Account Enforcement
ALTER TABLE Partners_bank_accounts
ADD COLUMN IF NOT EXISTS branch TEXT,
ADD COLUMN IF NOT EXISTS account_type TEXT DEFAULT 'Savings',
ADD COLUMN IF NOT EXISTS verification_status TEXT DEFAULT 'PENDING',
ADD COLUMN IF NOT EXISTS is_primary BOOLEAN DEFAULT TRUE;

-- Drop legacy unique constraint on Partners_id if present to allow historical inactive bank records
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Partners_bank_accounts_Partners_id_key'
  ) THEN
    ALTER TABLE Partners_bank_accounts DROP CONSTRAINT Partners_bank_accounts_Partners_id_key;
  END IF;
END $$;

-- Enforce maximum ONE primary verified bank account per Partners
CREATE UNIQUE INDEX IF NOT EXISTS idx_Partners_bank_accounts_primary_Partners
ON Partners_bank_accounts(Partners_id)
WHERE (is_primary = TRUE);

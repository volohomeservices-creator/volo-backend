-- 074_single_bank_account_per_Partners.sql
-- Enforce strictly one bank account per Partners and clean up legacy duplicates

-- 1. Remove duplicate bank accounts for each Partners, keeping the verified or latest primary record
DELETE FROM Partners_bank_accounts wba
WHERE wba.id IN (
  SELECT id FROM (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY Partners_id 
             ORDER BY is_verified DESC, is_primary DESC, created_at DESC
           ) as rn
    FROM Partners_bank_accounts
  ) sub
  WHERE sub.rn > 1
);

-- 2. Ensure all remaining accounts have is_primary = true
UPDATE Partners_bank_accounts SET is_primary = true WHERE is_primary = false;

-- 3. Drop partial index if exists
DROP INDEX IF EXISTS idx_Partners_bank_accounts_primary_Partners;

-- 4. Enforce unique constraint on Partners_id so a Partners can never have duplicate accounts
ALTER TABLE Partners_bank_accounts
DROP CONSTRAINT IF EXISTS Partners_bank_accounts_Partners_id_unique;

ALTER TABLE Partners_bank_accounts
ADD CONSTRAINT Partners_bank_accounts_Partners_id_unique UNIQUE (Partners_id);

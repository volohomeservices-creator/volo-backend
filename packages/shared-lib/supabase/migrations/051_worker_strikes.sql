-- Create Partners strikes system
CREATE TABLE IF NOT EXISTS Partners_strikes (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  Partners_id UUID NOT NULL REFERENCES Partnerss(id),
  admin_id UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_Partners_strikes_Partners ON Partners_strikes(Partners_id);

-- Add a strike count caching column to Partnerss table
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name='Partnerss' AND column_name='strike_count'
  ) THEN
    ALTER TABLE Partnerss ADD COLUMN strike_count SMALLINT DEFAULT 0;
  END IF;
END $$;

-- Trigger to auto-update Partners's strike count
CREATE OR REPLACE FUNCTION update_Partners_strike_count()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE Partnerss SET strike_count = strike_count + 1 WHERE id = NEW.Partners_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE Partnerss SET strike_count = GREATEST(0, strike_count - 1) WHERE id = OLD.Partners_id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_update_strike_count ON Partners_strikes;
CREATE TRIGGER trg_update_strike_count
AFTER INSERT OR DELETE ON Partners_strikes
FOR EACH ROW EXECUTE FUNCTION update_Partners_strike_count();

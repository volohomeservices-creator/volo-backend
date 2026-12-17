-- Migration 023: Create Partners availability and profiles schema.

-- 1. Create Partners_profiles table
CREATE TABLE IF NOT EXISTS Partners_profiles (
  Partners_id   UUID PRIMARY KEY REFERENCES Partnerss(id) ON DELETE CASCADE,
  address     TEXT,
  city        TEXT NOT NULL,
  state       TEXT NOT NULL,
  skills      TEXT[] DEFAULT '{}'::TEXT[],
  experience  INTEGER DEFAULT 0 CHECK (experience >= 0),
  languages   TEXT[] DEFAULT '{}'::TEXT[],
  bio         TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Create Partners_availability table
CREATE TABLE IF NOT EXISTS Partners_availability (
  Partners_id         UUID PRIMARY KEY REFERENCES Partnerss(id) ON DELETE CASCADE,
  working_days      TEXT[] DEFAULT '{"Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"}'::TEXT[],
  start_time        TIME DEFAULT '09:00:00',
  end_time          TIME DEFAULT '18:00:00',
  vacation_mode     BOOLEAN DEFAULT FALSE,
  unavailable_dates DATE[] DEFAULT '{}'::DATE[],
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Trigger to automatically provision profiles and availability on Partners creation
CREATE OR REPLACE FUNCTION handle_new_Partners_profile()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO Partners_profiles (Partners_id, city, state)
  VALUES (NEW.id, 'Bangalore', 'Karnataka')
  ON CONFLICT (Partners_id) DO NOTHING;

  INSERT INTO Partners_availability (Partners_id)
  VALUES (NEW.id)
  ON CONFLICT (Partners_id) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_create_Partners_profile ON Partnerss;
CREATE TRIGGER trg_create_Partners_profile
  AFTER INSERT ON Partnerss
  FOR EACH ROW
  EXECUTE FUNCTION handle_new_Partners_profile();

-- Backfill profiles and availability configurations for existing Partnerss
INSERT INTO Partners_profiles (Partners_id, city, state)
SELECT id, 'Bangalore', 'Karnataka'
FROM Partnerss
ON CONFLICT (Partners_id) DO NOTHING;

INSERT INTO Partners_availability (Partners_id)
SELECT id
FROM Partnerss
ON CONFLICT (Partners_id) DO NOTHING;

-- Create Partners_documents table to track document uploads
CREATE TABLE IF NOT EXISTS Partners_documents (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  Partners_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_type VARCHAR(50) NOT NULL, -- AADHAAR_FRONT, AADHAAR_BACK, PAN_CARD, PROFILE_PHOTO, SELFIE_VERIFICATION
  file_url      TEXT NOT NULL,
  file_size     INTEGER NOT NULL, -- in bytes
  mime_type     VARCHAR(50) NOT NULL DEFAULT 'image/webp',
  status        kyc_status NOT NULL DEFAULT 'PENDING',
  uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_Partners_document UNIQUE (Partners_id, document_type)
);

-- Create Partners_kyc table for verification review state
CREATE TABLE IF NOT EXISTS Partners_kyc (
  Partners_id      UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  aadhaar_status kyc_status NOT NULL DEFAULT 'PENDING',
  pan_status     kyc_status NOT NULL DEFAULT 'PENDING',
  selfie_status  kyc_status NOT NULL DEFAULT 'PENDING',
  overall_status kyc_status NOT NULL DEFAULT 'PENDING',
  reviewed_by    UUID REFERENCES users(id),
  reviewed_at    TIMESTAMPTZ,
  remarks        TEXT,
  submitted_at   TIMESTAMPTZ
);

-- Trigger function to automatically create a Partners_kyc record on Partners insertion
CREATE OR REPLACE FUNCTION create_Partners_kyc_entry()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO Partners_kyc (Partners_id)
  VALUES (NEW.id)
  ON CONFLICT (Partners_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Trigger to execute on Partners creation
DROP TRIGGER IF EXISTS trg_create_Partners_kyc ON Partnerss;
CREATE TRIGGER trg_create_Partners_kyc
  AFTER INSERT ON Partnerss
  FOR EACH ROW
  EXECUTE FUNCTION create_Partners_kyc_entry();

-- Backfill Partners_kyc entries for existing Partnerss
INSERT INTO Partners_kyc (Partners_id, aadhaar_status, pan_status, selfie_status, overall_status)
SELECT 
  id,
  kyc_status AS aadhaar_status,
  kyc_status AS pan_status,
  kyc_status AS selfie_status,
  kyc_status AS overall_status
FROM Partnerss
ON CONFLICT (Partners_id) DO NOTHING;

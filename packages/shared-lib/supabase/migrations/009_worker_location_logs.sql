CREATE TABLE Partners_location_logs (
  id          BIGSERIAL PRIMARY KEY,
  Partners_id   UUID NOT NULL REFERENCES Partnerss(id),
  booking_id  UUID REFERENCES bookings(id),
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  recorded_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_location_Partners_booking
  ON Partners_location_logs(Partners_id, booking_id, recorded_at DESC);

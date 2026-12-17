-- Atomic manual assignment transaction
CREATE OR REPLACE FUNCTION manual_assign_Partners(
  p_booking_id UUID,
  p_Partners_id UUID,
  p_admin_id UUID
) RETURNS BOOLEAN AS $$
DECLARE
  v_booking_status booking_status;
  v_Partners_status Partners_status;
  v_kyc_status kyc_status;
BEGIN
  -- 1. Lock the booking row
  SELECT status INTO v_booking_status
  FROM bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  -- 2. Lock the Partners row
  SELECT status, kyc_status INTO v_Partners_status, v_kyc_status
  FROM Partnerss
  WHERE id = p_Partners_id
  FOR UPDATE;

  -- 3. Verify states
  IF v_booking_status NOT IN ('PENDING_ASSIGNMENT', 'MANUAL_ASSIGNMENT_REQUIRED') THEN
    RAISE EXCEPTION 'BOOKING_NOT_PENDING';
  END IF;

  IF v_Partners_status != 'ONLINE' OR v_kyc_status != 'APPROVED' THEN
    RAISE EXCEPTION 'Partners_NOT_AVAILABLE';
  END IF;

  -- 4. Assign Partners and update status
  UPDATE bookings
  SET Partners_id = p_Partners_id,
      status = 'Partners_ASSIGNED',
      updated_at = NOW()
  WHERE id = p_booking_id;

  -- 5. Mark Partners as busy/on job
  UPDATE Partnerss
  SET status = 'ON_JOB',
      updated_at = NOW()
  WHERE id = p_Partners_id;

  RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

-- Atomic manual reassignment transaction
CREATE OR REPLACE FUNCTION manual_reassign_Partners(
  p_booking_id UUID,
  p_new_Partners_id UUID,
  p_admin_id UUID
) RETURNS BOOLEAN AS $$
DECLARE
  v_old_Partners_id UUID;
  v_booking_status booking_status;
  v_Partners_status Partners_status;
  v_kyc_status kyc_status;
BEGIN
  -- 1. Lock the booking row
  SELECT Partners_id, status INTO v_old_Partners_id, v_booking_status
  FROM bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  -- 2. Lock the new Partners row
  SELECT status, kyc_status INTO v_Partners_status, v_kyc_status
  FROM Partnerss
  WHERE id = p_new_Partners_id
  FOR UPDATE;

  -- 3. Verify states
  IF v_booking_status NOT IN ('PENDING_ASSIGNMENT', 'Partners_ASSIGNED', 'Partners_ACCEPTED', 'IN_PROGRESS') THEN
    RAISE EXCEPTION 'BOOKING_NOT_REASSIGNABLE';
  END IF;

  IF v_Partners_status != 'ONLINE' OR v_kyc_status != 'APPROVED' THEN
    RAISE EXCEPTION 'Partners_NOT_AVAILABLE';
  END IF;

  -- 4. Mark old Partners back to ONLINE
  IF v_old_Partners_id IS NOT NULL THEN
    UPDATE Partnerss
    SET status = 'ONLINE',
        updated_at = NOW()
    WHERE id = v_old_Partners_id;
  END IF;

  -- 5. Reassign Partners and update status
  UPDATE bookings
  SET Partners_id = p_new_Partners_id,
      status = 'Partners_ASSIGNED',
      updated_at = NOW()
  WHERE id = p_booking_id;

  -- 6. Mark new Partners as ON_JOB
  UPDATE Partnerss
  SET status = 'ON_JOB',
      updated_at = NOW()
  WHERE id = p_new_Partners_id;

  RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

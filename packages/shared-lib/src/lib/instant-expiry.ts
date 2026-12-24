const day = 24 * 60 * 60 * 1000;
const waiting = ['PENDING_ASSIGNMENT', 'MANUAL_ASSIGNMENT_REQUIRED', 'WORKER_ASSIGNED', 'WORKER_REJECTED'];
type Booking = { booking_type: string; created_at: string; status: string };

export const expiryMessage = 'Instant booking expired after 24 hours without acceptance. Please place a new booking.';

export function assignmentDeadline(booking: Booking) {
  if (booking.booking_type !== 'INSTANT' || !waiting.includes(booking.status)) return Infinity;
  return Date.parse(booking.created_at) + day;
}

export function isInstantExpired(booking: Booking, now = Date.now()) {
  return assignmentDeadline(booking) <= now;
}

export function checkAssignmentDeadline(booking: Booking) {
  if (isInstantExpired(booking)) throw Object.assign(new Error(expiryMessage), { status: 410 });
}

// Apply before pagination so stale bookings cannot displace live requests.
export function liveAssignmentFilter(now = Date.now()) {
  return 'booking_type.neq.INSTANT,created_at.gt.' + new Date(now - day).toISOString();
}

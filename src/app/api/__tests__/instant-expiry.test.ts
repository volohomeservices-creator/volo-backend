import { describe, expect, it, vi } from 'vitest';
import { assignmentDeadline, isInstantExpired, liveAssignmentFilter } from '@/lib/instant-expiry';
import { createManualAssignmentOffer, acceptManualAssignmentOffer } from '@/lib/manual-assignment';
import { PATCH } from '../worker/jobs/[id]/status/route';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth', () => ({ requireRole: () => ({ user_id: 'worker' }) }));
vi.mock('@/lib/notification-dispatcher', () => ({}));
vi.mock('@/lib/audit', () => ({}));
vi.mock('@/lib/assignment-engine', () => ({}));
vi.mock('@/lib/supabase-server', () => ({ supabaseAdmin: { from: (table: string) => chain(table), rpc: () => rpc() } }));

const created_at = '2026-10-22T09:30:00+05:30';
const deadline = Date.parse('2026-10-23T09:30:00+05:30');
const booking = { payment_mode: 'COD', booking_type: 'INSTANT', created_at, status: 'MANUAL_ASSIGNMENT_REQUIRED' };
const rpc = vi.fn();
const insert = vi.fn();
const update = vi.fn();
function chain(table: string) {
  const query = {
    select: () => query, eq: () => query, insert, update,
    single: () => ({ data: table === 'workers'
      ? { status: 'ONLINE', kyc_status: 'APPROVED', users: { is_active: true } }
      : table === 'manual_assignment_history'
        ? { booking_id: 'job', worker_id: 'worker', status: 'ASSIGNED', expires_at: new Date(Date.now() + 60000) }
        : { ...booking, created_at: new Date(Date.now() - 48 * 3600000).toISOString(), worker_id: null } }),
  };
  return query;
}

describe('Instant booking expiry', () => {
  it.each(['PENDING_ASSIGNMENT', 'MANUAL_ASSIGNMENT_REQUIRED', 'WORKER_ASSIGNED', 'WORKER_REJECTED'])('expires %s at 24 hours', status => {
    const row = { ...booking, status };
    expect(assignmentDeadline(row)).toBe(deadline);
    expect(isInstantExpired(row, deadline - 1)).toBe(false);
    expect(isInstantExpired(row, deadline)).toBe(true);
    expect(isInstantExpired({ ...row, booking_type: 'SCHEDULED' }, deadline + 1)).toBe(false);
  });
  it('keeps accepted work and uses a strict cutoff for the queue', () => {
    for (const status of ['WORKER_ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED']) {
      expect(isInstantExpired({ ...booking, status }, deadline + 1)).toBe(false);
    }
    expect(liveAssignmentFilter(deadline)).toBe('booking_type.neq.INSTANT,created_at.gt.2026-10-22T04:00:00.000Z');
  });
  it('blocks admin offers and even an existing offer that still has time left', async () => {
    await expect(createManualAssignmentOffer('job', 'worker', 'admin')).rejects.toMatchObject({ status: 410 });
    await expect(acceptManualAssignmentOffer('offer', 'worker')).rejects.toMatchObject({ status: 410 });
    expect(insert).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('blocks the worker status endpoint before dispatch', async () => {
    const response = await PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ status: 'ACCEPTED' }) }),
      { params: Promise.resolve({ id: 'job' }) });
    expect(response.status).toBe(410);
    expect(update).not.toHaveBeenCalled();
  });
});

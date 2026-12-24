import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));

const { client, mockQueries } = vi.hoisted(() => {
  const queries = {
    upsert: vi.fn(),
    single: vi.fn(),
    maybeSingle: vi.fn(),
    resolvedValue: null as any
  };

  const supabaseClient = {
    from: vi.fn().mockImplementation(() => {
      const builder = {
        select: vi.fn().mockImplementation(() => builder),
        insert: vi.fn().mockImplementation(() => builder),
        update: vi.fn().mockImplementation(() => builder),
        eq: vi.fn().mockImplementation(() => builder),
        order: vi.fn().mockImplementation(() => builder),
        limit: vi.fn().mockImplementation(() => builder),
        upsert: (row: unknown) => { queries.upsert(row); return builder; },
        single: queries.single,
        maybeSingle: queries.maybeSingle,
        then: (onfulfilled: any) => {
          return Promise.resolve(queries.resolvedValue || { data: null, error: null }).then(onfulfilled);
        }
      };
      return builder;
    }),
    rpc: vi.fn()
  };

  return { client: supabaseClient, mockQueries: queries };
});

vi.mock('../supabase-server', () => {
  return {
    supabaseAdmin: client
  };
});

vi.mock('../audit', () => {
  return {
    logAuditAction: vi.fn().mockResolvedValue(true)
  };
});

vi.mock('../notification-dispatcher', () => {
  return {
    dispatchNotification: vi.fn().mockResolvedValue(true),
    dispatchBulkNotifications: vi.fn().mockResolvedValue(true)
  };
});

import { dispatchBulkNotifications } from '../notification-dispatcher';
import { advanceAssignment, startAssignment } from '../assignment-engine';

describe('assignment-engine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQueries.single.mockReset();
    mockQueries.resolvedValue = null;
  });

  const booking = { id: 'booking-123', status: 'PENDING_ASSIGNMENT', lat: 10, lng: 10, payment_mode: 'ONLINE', total_amount: 100, customer_id: 'c', payments: [{ customer_id: 'c', payment_mode: 'ONLINE', status: 'SUCCESS', amount: 100, razorpay_payment_id: 'pay_test', razorpay_order_id: 'order_test' }], service_item_id: 'si-1' };

  it.each([1, 2])('advances from round %i', async (current_group) => {
    client.rpc.mockResolvedValueOnce({ data: 'LOCKED' });
    mockQueries.single.mockResolvedValueOnce({
      data: { booking_id: booking.id, current_group, attempts: current_group, all_notified_workers: ['near'] }
    }).mockResolvedValueOnce({ data: booking }).mockResolvedValue({ data: { id: 'admin' } });

    if (current_group === 2) {
      expect(await advanceAssignment('q')).toBe('MANUAL_REQUIRED');
      expect(client.rpc).toHaveBeenCalledTimes(1);
      expect(dispatchBulkNotifications).not.toHaveBeenCalled();
      return;
    }

    client.rpc.mockResolvedValueOnce({ data: [
      { worker_id: 'near', distance_km: 3 },
      { worker_id: 'edge', distance_km: 7 },
      { worker_id: 'far', distance_km: 7.01 }
    ] });
    mockQueries.maybeSingle.mockResolvedValueOnce({ data: { id: 'q' } }).mockResolvedValue({ data: null });
    expect(await advanceAssignment('q')).toBe('ADVANCED');
    expect(dispatchBulkNotifications).toHaveBeenCalledWith(expect.objectContaining({ userIds: ['edge'] }));
  });

  describe('startAssignment', () => {
    it.each([1, 2])('starts with the first available round %i and sets a two-minute expiry', async (round) => {
      mockQueries.single.mockResolvedValueOnce({ data: booking })
        .mockResolvedValueOnce({ data: { value: '30' } })
        .mockResolvedValueOnce({ data: { id: 'q' } })
        .mockResolvedValue({ data: { id: 'admin' } });
      const near = { worker_id: 'near', distance_km: 5 };
      const outer = { worker_id: 'outer', distance_km: 7 };
      const far = { worker_id: 'far', distance_km: 7.01 };
      client.rpc.mockResolvedValueOnce({ data: round === 1 ? [near, outer, far] : [] });
      if (round === 2) client.rpc.mockResolvedValueOnce({ data: [outer, far] });

      const start = Date.now();
      expect(await startAssignment(booking.id)).toBe('q');
      expect(client.rpc).toHaveBeenCalledTimes(round);
      const row = mockQueries.upsert.mock.calls[0][0];
      const recipients = [round === 1 ? near.worker_id : outer.worker_id];
      expect(row.current_group).toBe(round);
      expect(row.all_notified_workers).toEqual(recipients);
      expect(Date.parse(row.group_expires_at)).toBeGreaterThanOrEqual(start + 120000);
      expect(Date.parse(row.group_expires_at)).toBeLessThanOrEqual(Date.now() + 120000);
      expect(dispatchBulkNotifications).toHaveBeenCalledTimes(1);
      expect(dispatchBulkNotifications).toHaveBeenCalledWith(expect.objectContaining({ userIds: recipients }));
    });

    it('throws error if booking is not in PENDING_ASSIGNMENT status', async () => {
      mockQueries.single.mockResolvedValueOnce({
        data: { id: 'booking-123', status: 'ASSIGNED' },
        error: null
      });

      await expect(startAssignment('booking-123')).rejects.toThrow();
    });

    it.each([['30', 5], ['3', 3], ['5', 5], [undefined, 5]] as const)('uses radius setting %s and requests manual assignment when empty', async (value, expected) => {
      // 1. Fetch booking
      mockQueries.single.mockResolvedValueOnce({
        data: booking,
        error: null
      });

      // 2. Fetch search radius
      mockQueries.single.mockResolvedValueOnce({
        data: { value },
        error: null
      });

      // 3. RPC mock returns empty workers list
      client.rpc.mockResolvedValue({ data: [], error: null });

      // 4. Update booking to MANUAL_ASSIGNMENT_REQUIRED
      // 5. Fetch system admin
      mockQueries.single.mockResolvedValueOnce({
        data: { id: 'admin-123' },
        error: null
      });

      const result = await startAssignment('booking-123');
      expect(client.rpc).toHaveBeenCalledWith('find_nearby_eligible_workers', expect.objectContaining({ p_radius_km: expected }));
      expect(client.rpc).toHaveBeenLastCalledWith('find_nearby_eligible_workers', expect.objectContaining({ p_radius_km: 7 }));
      expect(result).toBe('NO_WORKERS');
    });
  });
});

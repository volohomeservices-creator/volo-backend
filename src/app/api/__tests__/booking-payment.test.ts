import { beforeEach, expect, it, vi } from 'vitest';
import { canDispatch, canSettle, customerBooking, visibleStatus } from '@/lib/booking-payment';
import { createManualAssignmentOffer, acceptManualAssignmentOffer } from '@/lib/manual-assignment';
import { startAssignment } from '@/lib/assignment-engine';
import { captureOnlinePayment, finalizeBookingFinancials } from '@/lib/payment-service';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification-dispatcher', () => ({}));
vi.mock('@/lib/audit', () => ({ logAuditAction: vi.fn() }));
vi.mock('@/lib/razorpay-payment-provider', () => ({
  paymentProvider: { verifyPayment: () => true, isCaptured: () => captured() }
}));
vi.mock('@/lib/supabase-server', () => ({ supabaseAdmin: { from: (table: string) => chain(table), rpc: () => rpc() } }));

const payment = { id: 'payment', customer_id: 'customer', booking_id: 'job', amount: 5.35, payment_mode: 'ONLINE',
  status: 'SUCCESS', razorpay_order_id: 'order_test', razorpay_payment_id: 'pay_test' };
const job = { id: 'job', customer_id: 'customer', booking_type: 'INSTANT', created_at: new Date().toISOString(),
  total_amount: 5.35, payment_mode: 'ONLINE', status: 'PENDING_ASSIGNMENT', worker_id: null as string | null,
  payments: [payment], otp: '1111' };
const insert = vi.fn();
const update = vi.fn();
const rpc = vi.fn();
const captured = vi.fn();
const callback = { orderId: 'order_test', paymentId: 'pay_test', signature: 'test', customerId: 'customer' };

function chain(table: string) {
  let writing = false;
  const query = {
    select: () => query, eq: () => query, neq: () => query, insert,
    update: () => { writing = true; update(); return query; },
    maybeSingle: () => ({ data: null }),
    single: () => writing ? { error: { message: 'write failed' } } : { data: table === 'workers'
      ? { status: 'ONLINE', kyc_status: 'APPROVED', users: { is_active: true } }
      : table === 'manual_assignment_history' ? { booking_id: 'job', worker_id: 'worker', status: 'ASSIGNED' }
      : table === 'payments' ? job.payments[0] : job },
  };
  return query;
}

beforeEach(() => {
  vi.clearAllMocks();
  job.payments = [{ ...payment, status: 'PENDING', razorpay_payment_id: '' }];
  job.status = 'PENDING_ASSIGNMENT';
  job.worker_id = null;
});

it.each(['FAILED', 'PENDING', 'REFUNDED', 'SUCCESS'])('blocks %s rows without a payment reference', async status => {
  job.payments[0].status = status;
  expect(canDispatch(job)).toBe(false);
  expect(visibleStatus(job)).toMatch(/^PAYMENT_/);
  expect(customerBooking(job)).not.toHaveProperty('payments');
  expect(customerBooking(job).otp).toBeNull();
  await expect(startAssignment('job')).rejects.toMatchObject({ status: 409 });
  job.status = 'MANUAL_ASSIGNMENT_REQUIRED';
  await expect(createManualAssignmentOffer('job', 'worker', 'admin')).rejects.toMatchObject({ status: 409 });
  await expect(acceptManualAssignmentOffer('offer', 'worker')).rejects.toMatchObject({ status: 409 });
  expect(rpc).not.toHaveBeenCalled();
  job.status = 'COMPLETED';
  job.worker_id = 'worker';
  expect(canSettle({ worker_id: 'worker', booking: job, net_amount: 4.55 })).toBe(false);
  expect(await finalizeBookingFinancials('job')).toBe(false);
  expect(update).not.toHaveBeenCalled();
  expect(insert).not.toHaveBeenCalled();
});

it('requires matching customer and amount and keeps COD and wallet flows', () => {
  expect(canDispatch({ ...job, payments: [payment] })).toBe(true);
  expect(canDispatch({ ...job, payment_mode: 'COD' })).toBe(true);
  expect(canDispatch({ ...job, payments: [{ ...payment, razorpay_order_id: 'wallet_pay', razorpay_payment_id: 'wallet_tx_example' }] })).toBe(true);
  expect(canDispatch({ ...job, payments: [{ ...payment, amount: 1 }] })).toBe(false);
  expect(canDispatch({ ...job, payments: [{ ...payment, customer_id: 'other' }] })).toBe(false);
});

it('does not treat a valid signature alone or a failed database update as a capture', async () => {
  captured.mockResolvedValueOnce(false);
  expect((await captureOnlinePayment(callback)).success).toBe(false);
  expect(update).not.toHaveBeenCalled();
  captured.mockResolvedValueOnce(true);
  expect((await captureOnlinePayment(callback)).success).toBe(false);
  expect(update).toHaveBeenCalledOnce();
});

// Only use payment rows joined by bookings.id. Never trust checkout data from the client.
export const paymentFields = 'payments(id,status,customer_id,payment_mode,amount,razorpay_order_id,razorpay_payment_id)';
export const settlementBooking = 'booking:bookings(status,worker_id,payment_mode,total_amount,customer_id,' + paymentFields + ')';

type Payment = {
  id: string; customer_id: string; status: string; amount: number | string; payment_mode: string;
  razorpay_order_id?: string; razorpay_payment_id?: string;
};
type Booking = {
  customer_id: string; total_amount: string | number; payment_mode: string;
  payments?: Payment[] | Payment | null;
};

function rows(b: Booking) {
  return Array.isArray(b.payments) ? b.payments : b.payments ? [b.payments] : [];
}

export function capturedPayment(b: Booking) {
  return rows(b).find(p =>
    p.status === 'SUCCESS' && p.payment_mode === 'ONLINE' &&
    !!b.customer_id && p.customer_id === b.customer_id &&
    Number(p.amount) > 0 && Number(p.amount) === Number(b.total_amount) &&
    ((p.razorpay_order_id === 'wallet_pay' && p.razorpay_payment_id?.startsWith('wallet_tx_')) ||
     (p.razorpay_order_id?.startsWith('order_') && p.razorpay_payment_id?.startsWith('pay_')))
  );
}

export function canDispatch(b: Booking) {
  return b.payment_mode === 'COD' || (b.payment_mode === 'ONLINE' && !!capturedPayment(b));
}

export function requireBookingPayment(b: Booking) {
  if (!canDispatch(b)) throw Object.assign(new Error('Online payment is not confirmed. Job processing is blocked.'), { status: 409 });
}

export function visibleStatus(b: Booking & { status: string }) {
  if (b.status === 'CANCELLED' || canDispatch(b)) return b.status;
  if (b.status === 'COMPLETED' || rows(b).some(p => p.status === 'SUCCESS')) return 'PAYMENT_REVIEW';
  return rows(b).some(p => p.status === 'FAILED') ? 'PAYMENT_FAILED' : 'PAYMENT_PENDING';
}

export function customerBooking(b: any) {
  const { payments, ...result } = b;
  return { ...result, status: visibleStatus(b), otp: canDispatch(b) ? b.otp : null };
}

export function canSettle(row: any) {
  const b = row.booking;
  return b?.status === 'COMPLETED' && b.worker_id === row.worker_id && canDispatch(b)
    && (b.payment_mode !== 'COD' || Number(row.net_amount) === 0);
}

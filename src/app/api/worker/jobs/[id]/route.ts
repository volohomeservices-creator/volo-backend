import { paymentFields, requireBookingPayment } from '@/lib/booking-payment';
import { assignmentDeadline, expiryMessage, isInstantExpired } from '@/lib/instant-expiry';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const cacheHeaders = { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
  try {
    const session = await requireRole(request, 'worker');
    const workerId = session.user_id;
    const { id } = await params;

    const { data: booking, error } = await supabaseAdmin
      .from('bookings')
      .select('*,' + paymentFields + ', service_items(*), customer:users!bookings_customer_id_fkey(*), assignment_queue(status, group_expires_at, group_workers)')
      .eq('id', id)
      .single();

    if (error || !booking) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404, headers: cacheHeaders });
    }

    if (isInstantExpired(booking)) return NextResponse.json({ error: expiryMessage }, { status: 410, headers: cacheHeaders });

    const queueData = Array.isArray(booking.assignment_queue) ? booking.assignment_queue[0] : booking.assignment_queue;
    const assigned = booking.worker_id === workerId;
    const offered = booking.worker_id === null &&
      booking.status === 'PENDING_ASSIGNMENT' &&
      queueData?.status === 'BROADCASTING' &&
      Date.parse(queueData.group_expires_at) > Date.now() &&
      Array.isArray(queueData.group_workers) &&
      queueData.group_workers.some((entry: any) => entry?.worker_id === workerId);

    // Also allow Partners who have an active unexpired Manual Assignment offer for this booking
    let activeManualOffer: { id: string; expires_at: string | null } | null = null;
    if (!assigned && !offered && booking.worker_id === null && booking.status === 'MANUAL_ASSIGNMENT_REQUIRED') {
      const { data: manualRow } = await supabaseAdmin
        .from('manual_assignment_history')
        .select('id, expires_at')
        .eq('booking_id', id)
        .eq('worker_id', workerId)
        .eq('status', 'ASSIGNED')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (manualRow && (!manualRow.expires_at || Date.parse(manualRow.expires_at) > Date.now())) {
        activeManualOffer = manualRow;
      }
    }

    if (!assigned && !offered && !activeManualOffer) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403, headers: cacheHeaders });
    }

    requireBookingPayment(booking);
    const expiresAt = activeManualOffer
      ? activeManualOffer.expires_at
      : offered
        ? queueData.group_expires_at
        : booking.status === 'WORKER_ASSIGNED'
          ? new Date(Date.parse(booking.updated_at || booking.created_at) + 120000).toISOString()
          : null;

    // Fetch uploaded before/after proof images for this booking
    const { data: bookingImages } = await supabaseAdmin
      .from('booking_images')
      .select('image_url, created_at')
      .eq('booking_id', id)
      .order('created_at', { ascending: true });

    const beforeImages = (bookingImages || [])
      .map((r: any) => String(r.image_url || ''))
      .filter((u: string) => u.includes('/before_'));
    const afterImages = (bookingImages || [])
      .map((r: any) => String(r.image_url || ''))
      .filter((u: string) => u.includes('/after_') || u.includes('/proof_'));

    return NextResponse.json({
      id: booking.id,
      status: booking.status,
      booking_type: booking.booking_type,
      payment_mode: booking.payment_mode,
      address_line: booking.address_line,
      lat: booking.lat,
      lng: booking.lng,
      scheduled_at: booking.scheduled_at,
      attendance_confirmed_at: booking.attendance_confirmed_at,
      started_at: booking.started_at,
      completed_at: booking.completed_at,
      created_at: booking.created_at,
      expiresAt: expiresAt ? new Date(Math.min(Date.parse(expiresAt), assignmentDeadline(booking))).toISOString() : null,
      manual_offer_id: activeManualOffer?.id || null,
      before_images: beforeImages,
      after_images: afterImages,
      total_amount: Number(booking.total_amount),
      notes: booking.notes,
      estimated_earnings: Number((booking.total_amount * 0.85).toFixed(2)),
      service: booking.service_items,
      customer: {
        id: booking.customer?.id,
        full_name: booking.customer?.full_name,
        phone: booking.customer?.phone,
        email: booking.customer?.email
      }
    }, { headers: cacheHeaders });
  } catch (error: any) {
    console.error('Error fetching job details:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500, headers: cacheHeaders }
    );
  }
}

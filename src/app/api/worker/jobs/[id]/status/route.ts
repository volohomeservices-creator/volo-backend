import { paymentFields, requireBookingPayment } from '@/lib/booking-payment';
import { expiryMessage, isInstantExpired } from '@/lib/instant-expiry';
import { saveWorkPhotos } from '../../../../_shared/work-photos';
import { bookingStatusUpdateSchema } from '@/lib/schemas';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';
import { acceptBooking, rejectBooking } from '@/lib/assignment-engine';
import { logAuditAction } from '@/lib/audit';
import { AuditAction } from '@/types';
import { dispatchNotification } from '@/lib/notification-dispatcher';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await requireRole(request, 'worker');
    const workerId = session.user_id;
    const { id } = await params;

    // Read the request body once
    const validation = await validateBody(request, bookingStatusUpdateSchema);
    if (!validation.success) {
      console.error('[Worker Job Status PATCH] Validation failed:', validation.errorResponse);
      return validation.errorResponse;
    }
    const body = validation.data;
    const { status, imageUrl, imageUrls } = body;
    const proofUrls = Array.from(
      new Set(
        [
          ...(Array.isArray(imageUrls) ? imageUrls : []),
          ...(imageUrl ? [imageUrl] : []),
        ]
          .map((u) => (typeof u === 'string' ? u.trim() : ''))
          .filter(Boolean)
      )
    );

    // 1. Fetch the booking row
    const { data: booking, error: fetchErr } = await supabaseAdmin
      .from('bookings')
      .select('*,' + paymentFields)
      .eq('id', id)
      .single();

    if (fetchErr || !booking) {
      return NextResponse.json({ error: 'Booking not found.' }, { status: 404 });
    }

    requireBookingPayment(booking);
    if (isInstantExpired(booking)) return NextResponse.json({ error: expiryMessage }, { status: 410 });

    // A. Handle REJECTED case
    if (status === 'REJECTED') {
      const reason = body.reason || undefined;
      await rejectBooking(id, workerId, reason);
      return NextResponse.json({ success: true });
    }

    // B. Handle ACCEPTED case
    if (status === 'ACCEPTED') {
      // Check if this booking was manually assigned to this worker
      if (booking.status === 'WORKER_ASSIGNED' && booking.worker_id === workerId) {
        // Transition booking status to WORKER_ACCEPTED
        const { data: claimed, error: bookingUpdateErr } = await supabaseAdmin
          .from('bookings')
          .update({
            status: 'WORKER_ACCEPTED',
            updated_at: new Date().toISOString()
          })
          .eq('id', id).eq('worker_id', workerId).eq('status', 'WORKER_ASSIGNED')
          .select('id').maybeSingle();

        if (!claimed && !bookingUpdateErr) return NextResponse.json({ error: 'JOB_ALREADY_TAKEN' }, { status: 409 });
        if (bookingUpdateErr?.message === 'Partner wallet below COD minimum') {
          return NextResponse.json({ error: bookingUpdateErr.message }, { status: 409 });
        }
        if (bookingUpdateErr) throw bookingUpdateErr;

        // Clean up or update the assignment queue if it exists for this booking
        const { data: queue } = await supabaseAdmin
          .from('assignment_queue')
          .select('id, all_notified_workers')
          .eq('booking_id', id)
          .single();

        if (queue) {
          await supabaseAdmin
            .from('assignment_queue')
            .update({
              status: 'ASSIGNED',
              assigned_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .eq('id', queue.id);

          // Mark job as taken for other notified workers to hide it from their list
          if (queue.all_notified_workers) {
            const otherWorkers = queue.all_notified_workers.filter((wId: string) => wId !== workerId);
            if (otherWorkers.length > 0) {
              const rejections = otherWorkers.map((wId: string) => ({
                booking_id: id,
                worker_id: wId,
                reason: 'JOB_TAKEN'
              }));
              await supabaseAdmin
                .from('worker_job_rejections')
                .upsert(rejections, { onConflict: 'booking_id,worker_id' });
            }
          }
        }

        // Notify customer
        const isScheduledManual = !!(booking.scheduled_at && new Date(booking.scheduled_at) > new Date());
        const timeStrManual = isScheduledManual
          ? new Date(booking.scheduled_at).toLocaleDateString('en-IN', {
              timeZone: 'Asia/Kolkata',
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            })
          : '';

        await dispatchNotification({
          userId: booking.customer_id,
          type: 'BOOKING_ACCEPTED',
          title: isScheduledManual ? '📅 Scheduled Captain Confirmed' : 'Captain Assigned',
          body: isScheduledManual
            ? `A verified captain is locked in for your scheduled appointment on ${timeStrManual}.`
            : 'A verified captain has been assigned to your booking and is preparing for arrival.',
          data: { booking_id: id, worker_id: workerId, is_scheduled: isScheduledManual }
        });

        // Audit Log
        await logAuditAction({
          admin_id: workerId,
          action: AuditAction.ASSIGNMENT_ACCEPTED,
          target_type: 'booking',
          target_id: id,
          metadata: { booking_id: id, worker_id: workerId, manual: true }
        });

        return NextResponse.json({ success: true });
      }

      // Get queue record for this booking
      const { data: queue } = await supabaseAdmin
        .from('assignment_queue')
        .select('id, group_workers, group_expires_at, status')
        .eq('booking_id', id)
        .single();

      if (!queue || queue.status !== 'BROADCASTING' || !(Date.parse(queue.group_expires_at) > Date.now())) {
        return NextResponse.json(
          { error: 'JOB_ALREADY_TAKEN' }, { status: 409 }
        );
      }

      // Verify this worker was actually notified for this job
      // (prevents workers accepting jobs they were never offered)
      const wasNotified = Array.isArray(queue.group_workers) &&
        queue.group_workers.some((entry: any) => entry?.worker_id === workerId);
      if (!wasNotified) {
        return NextResponse.json(
          { error: 'NOT_IN_BROADCAST_GROUP' }, { status: 403 }
        );
      }

      const accepted = await acceptBooking(id, workerId, queue.id);
      if (!accepted) {
        return NextResponse.json(
          { error: 'JOB_ALREADY_TAKEN' }, { status: 409 }
        );
      }

      // Notify customer
      const isScheduledAuto = !!(booking.scheduled_at && new Date(booking.scheduled_at) > new Date());
      const timeStrAuto = isScheduledAuto
        ? new Date(booking.scheduled_at).toLocaleDateString('en-IN', {
            timeZone: 'Asia/Kolkata',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          })
        : '';

      await dispatchNotification({
        userId: booking.customer_id,
        type: 'BOOKING_ACCEPTED',
        title: isScheduledAuto ? '📅 Scheduled Captain Confirmed' : 'Captain Assigned',
        body: isScheduledAuto
          ? `A verified captain is locked in for your scheduled appointment on ${timeStrAuto}.`
          : 'A verified captain has been assigned to your booking and is preparing for arrival.',
        data: { booking_id: id, worker_id: workerId, is_scheduled: isScheduledAuto }
      });

      return NextResponse.json({ success: true });
    }

    // 2. Validate worker owns this job (for other states like ON_THE_WAY, ARRIVED, COMPLETED)
    if (booking.status !== 'PENDING_ASSIGNMENT' && booking.worker_id !== workerId) {
      return NextResponse.json({ error: 'Access denied.' }, { status: 403 });
    }

    const currentStatus = booking.status;
    let targetBookingStatus = '';
    let targetWorkerStatus = '';

    if (status === 'ON_THE_WAY') {
      if (currentStatus !== 'WORKER_ACCEPTED') {
        return NextResponse.json({ error: 'Cannot start journey yet.' }, { status: 400 });
      }
      if (booking.scheduled_at && Date.parse(booking.scheduled_at) > Date.now() + 45 * 60000) {
        return NextResponse.json({ error: 'Journey opens 45 minutes before your appointment.' }, { status: 409 });
      }
      targetBookingStatus = 'ON_THE_WAY';

    } else if (status === 'ARRIVED') {
      if (currentStatus !== 'ON_THE_WAY') {
        return NextResponse.json({ error: 'Cannot mark arrived yet.' }, { status: 400 });
      }
      targetBookingStatus = 'ARRIVED';

    } else if (status === 'COMPLETED') {
      if (body.materialCost === undefined) {
        return NextResponse.json({ error: 'Enter material cost in rupees, or 0 if none.' }, { status: 400 });
      }
      if (currentStatus !== 'IN_PROGRESS') {
        return NextResponse.json({ error: 'Cannot complete work before it has started.' }, { status: 400 });
      }
      if (proofUrls.length === 0) {
        return NextResponse.json(
          { error: 'Please upload at least 1 work completion photo before finishing.' },
          { status: 400 }
        );
      }
      if (proofUrls.length > 10) {
        return NextResponse.json(
          { error: 'Maximum 10 work completion photos are allowed.' },
          { status: 400 }
        );
      }
      targetBookingStatus = 'COMPLETED';
      targetWorkerStatus = 'ONLINE';

    } else {
      return NextResponse.json({ error: 'Invalid status update request.' }, { status: 400 });
    }

    // 3. Perform database updates
    // Update booking status
    const updateData: any = {
      status: targetBookingStatus,
      updated_at: new Date().toISOString()
    };
    if (status === 'COMPLETED') {
      updateData.material_cost = body.materialCost;
      updateData.completed_at = new Date().toISOString();
    }

    const undo = status === 'COMPLETED' ? await saveWorkPhotos(id, 'after', proofUrls) : undefined;
    const { data: changed, error: bookingUpdateErr } = await supabaseAdmin
      .from('bookings')
      .update(updateData)
      .eq('id', id)
      .eq('worker_id', workerId)
      .eq('status', currentStatus)
      .select('id')
      .maybeSingle();

    if (bookingUpdateErr || !changed) await undo?.();
    if (bookingUpdateErr) throw bookingUpdateErr;
    if (!changed) {
      return NextResponse.json({ error: 'Job status changed. Refresh and try again.' }, { status: 409 });
    }

    // Update worker status if required
    if (targetWorkerStatus) {
      const { error: workerUpdateErr } = await supabaseAdmin
        .from('workers')
        .update({
          status: targetWorkerStatus,
          updated_at: new Date().toISOString()
        })
        .eq('id', workerId);

      if (workerUpdateErr) throw workerUpdateErr;
    }

    // Send customer notification
    let notificationTitle = '';
    let notificationBody = '';

    if (status === 'ON_THE_WAY') {
      notificationTitle = 'captain En Route';
      notificationBody = 'Your captain is on the way to your location.';
    } else if (status === 'ARRIVED') {
      notificationTitle = 'captain Arrived';
      notificationBody = 'Your captain has arrived. Share your OTP to begin the service.';
    } else if (status === 'COMPLETED') {
      notificationTitle = 'Service Request Completed';
      notificationBody = `Service completed. Materials: ₹${body.materialCost?.toFixed(2)}. See your booking for the full bill.`;
    }

    await dispatchNotification({
      userId: booking.customer_id,
      type: status === 'COMPLETED' ? 'JOB_COMPLETED' : 'WORKER_ARRIVING',
      title: notificationTitle,
      body: notificationBody
    });

    if (status === 'COMPLETED') {
      const { finalizeBookingFinancials } = await import('@/lib/payment-service');
      const financialsSuccess = await finalizeBookingFinancials(id);
      if (!financialsSuccess) {
        console.error(`Failed to finalize financials for booking ${id}`);
      }
    }

    return NextResponse.json({ success: true, status: targetBookingStatus });
  } catch (error: any) {
    console.error('Error updating job status:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500 }
    );
  }
}

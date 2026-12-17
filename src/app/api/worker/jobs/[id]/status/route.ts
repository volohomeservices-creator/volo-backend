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
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;
    const { id } = await params;

    // Read the request body once
    const validation = await validateBody(request, bookingStatusUpdateSchema);
    if (!validation.success) {
      console.error('[Partners Job Status PATCH] Validation failed:', validation.errorResponse);
      return validation.errorResponse;
    }
    const body = validation.data;
    const { status, imageUrl } = body;

    // 1. Fetch the booking row
    const { data: booking, error: fetchErr } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !booking) {
      return NextResponse.json({ error: 'Booking not found.' }, { status: 404 });
    }

    // A. Handle REJECTED case
    if (status === 'REJECTED') {
      const reason = body.reason || undefined;
      await rejectBooking(id, PartnersId, reason);
      return NextResponse.json({ success: true });
    }

    // B. Handle ACCEPTED case
    if (status === 'ACCEPTED') {
      // Check if this booking was manually assigned to this Partners
      if (booking.status === 'Partners_ASSIGNED' && booking.Partners_id === PartnersId) {
        // Transition booking status to Partners_ACCEPTED
        const { error: bookingUpdateErr } = await supabaseAdmin
          .from('bookings')
          .update({
            status: 'Partners_ACCEPTED',
            updated_at: new Date().toISOString()
          })
          .eq('id', id);

        if (bookingUpdateErr) throw bookingUpdateErr;

        // Clean up or update the assignment queue if it exists for this booking
        const { data: queue } = await supabaseAdmin
          .from('assignment_queue')
          .select('id, all_notified_Partnerss')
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

          // Mark job as taken for other notified Partnerss to hide it from their list
          if (queue.all_notified_Partnerss) {
            const otherPartnerss = queue.all_notified_Partnerss.filter((wId: string) => wId !== PartnersId);
            if (otherPartnerss.length > 0) {
              const rejections = otherPartnerss.map((wId: string) => ({
                booking_id: id,
                Partners_id: wId,
                reason: 'JOB_TAKEN'
              }));
              await supabaseAdmin
                .from('Partners_job_rejections')
                .upsert(rejections, { onConflict: 'booking_id,Partners_id' });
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
          title: isScheduledManual ? '📅 Scheduled Partner Confirmed' : 'Partner Assigned',
          body: isScheduledManual
            ? `A verified partner is locked in for your scheduled appointment on ${timeStrManual}.`
            : 'A verified partner has been assigned to your booking and is preparing for arrival.',
          data: { booking_id: id, Partners_id: PartnersId, is_scheduled: isScheduledManual }
        });

        // Audit Log
        await logAuditAction({
          admin_id: PartnersId,
          action: AuditAction.ASSIGNMENT_ACCEPTED,
          target_type: 'booking',
          target_id: id,
          metadata: { booking_id: id, Partners_id: PartnersId, manual: true }
        });

        return NextResponse.json({ success: true });
      }

      // Get queue record for this booking
      const { data: queue } = await supabaseAdmin
        .from('assignment_queue')
        .select('id, all_notified_Partnerss, status')
        .eq('booking_id', id)
        .single();

      if (!queue || queue.status === 'ASSIGNED') {
        return NextResponse.json(
          { error: 'JOB_ALREADY_TAKEN' }, { status: 409 }
        );
      }

      // Verify this Partners was actually notified for this job
      // (prevents Partnerss accepting jobs they were never offered)
      const wasNotified = queue.all_notified_Partnerss?.includes(PartnersId);
      if (!wasNotified) {
        return NextResponse.json(
          { error: 'NOT_IN_BROADCAST_GROUP' }, { status: 403 }
        );
      }

      const accepted = await acceptBooking(id, PartnersId, queue.id);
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
        title: isScheduledAuto ? '📅 Scheduled Partner Confirmed' : 'Partner Assigned',
        body: isScheduledAuto
          ? `A verified partner is locked in for your scheduled appointment on ${timeStrAuto}.`
          : 'A verified partner has been assigned to your booking and is preparing for arrival.',
        data: { booking_id: id, Partners_id: PartnersId, is_scheduled: isScheduledAuto }
      });

      return NextResponse.json({ success: true });
    }

    // 2. Validate Partners owns this job (for other states like ON_THE_WAY, ARRIVED, COMPLETED)
    if (booking.status !== 'PENDING_ASSIGNMENT' && booking.Partners_id !== PartnersId) {
      return NextResponse.json({ error: 'Access denied.' }, { status: 403 });
    }

    const currentStatus = booking.status;
    let targetBookingStatus = '';
    let targetPartnersStatus = '';

    if (status === 'ON_THE_WAY') {
      if (currentStatus !== 'Partners_ACCEPTED') {
        return NextResponse.json({ error: 'Cannot start journey yet.' }, { status: 400 });
      }
      targetBookingStatus = 'ON_THE_WAY';

    } else if (status === 'ARRIVED') {
      if (currentStatus !== 'ON_THE_WAY') {
        return NextResponse.json({ error: 'Cannot mark arrived yet.' }, { status: 400 });
      }
      targetBookingStatus = 'ARRIVED';

    } else if (status === 'COMPLETED') {
      if (currentStatus !== 'IN_PROGRESS') {
        return NextResponse.json({ error: 'Cannot complete work before it has started.' }, { status: 400 });
      }
      targetBookingStatus = 'COMPLETED';
      targetPartnersStatus = 'ONLINE';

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
      updateData.completed_at = new Date().toISOString();
    }

    const { error: bookingUpdateErr } = await supabaseAdmin
      .from('bookings')
      .update(updateData)
      .eq('id', id);

    if (bookingUpdateErr) throw bookingUpdateErr;

    // Save job verification image
    if (status === 'COMPLETED' && imageUrl) {
      const { error: imgErr } = await supabaseAdmin
        .from('booking_images')
        .insert({
          booking_id: id,
          image_url: imageUrl
        });
      if (imgErr) {
        console.error('Failed to save completion image:', imgErr);
      }
    }

    // Update Partners status if required
    if (targetPartnersStatus) {
      const { error: PartnersUpdateErr } = await supabaseAdmin
        .from('Partnerss')
        .update({
          status: targetPartnersStatus,
          updated_at: new Date().toISOString()
        })
        .eq('id', PartnersId);

      if (PartnersUpdateErr) throw PartnersUpdateErr;
    }

    // Send customer notification
    let notificationTitle = '';
    let notificationBody = '';

    if (status === 'ON_THE_WAY') {
      notificationTitle = 'partner En Route';
      notificationBody = 'Your partner is on the way to your location.';
    } else if (status === 'ARRIVED') {
      notificationTitle = 'partner Arrived';
      notificationBody = 'Your partner has arrived. Share your OTP to begin the service.';
    } else if (status === 'COMPLETED') {
      notificationTitle = 'Service Request Completed';
      notificationBody = 'Your home service booking has been marked completed. Thank you!';
    }

    await dispatchNotification({
      userId: booking.customer_id,
      type: status === 'COMPLETED' ? 'JOB_COMPLETED' : 'Partners_ARRIVING',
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

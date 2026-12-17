import 'server-only';
import { supabaseAdmin } from './supabase-server';
import { logAuditAction } from './audit';
import { dispatchNotification, dispatchBulkNotifications } from './notification-dispatcher';
import { AuditAction, BookingStatus, AssignmentQueuePartners } from '@/types';

let cachedSystemAdminId: string | null = null;

async function getSystemAdminId(): Promise<string> {
  if (cachedSystemAdminId) return cachedSystemAdminId;

  if (process.env.SYSTEM_USER_ID) {
    cachedSystemAdminId = process.env.SYSTEM_USER_ID;
    return cachedSystemAdminId;
  }

  const { data } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('role', 'admin')
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (data && data.id) {
    cachedSystemAdminId = data.id;
    return cachedSystemAdminId as string;
  }

  return 'system-admin-fallback';
}

/**
 * Starts the assignment process for a given booking.
 * Excludes any rejectors, partitions eligible Partnerss into groups,
 * and starts broadcasting to the first group.
 */
export async function startAssignment(bookingId: string): Promise<string> {
  console.log(`[Assignment Engine] Starting assignment for booking ${bookingId}`);

  // 1. Fetch booking by id
  const { data: booking, error: bookingErr } = await supabaseAdmin
    .from('bookings')
    .select(`
      id,
      status,
      lat,
      lng,
      payment_mode,
      service_item_id,
      service_items (
        category_id,
        skill_tag
      )
    `)
    .eq('id', bookingId)
    .single();

  if (bookingErr || !booking) {
    throw new Error(`Booking ${bookingId} not found`);
  }

  if (booking.status !== 'PENDING_ASSIGNMENT') {
    throw new Error(`Booking ${bookingId} is in status ${booking.status}, cannot start auto-assignment`);
  }

  const categoryId = (booking as any).service_items?.category_id || null;
  const skillTag = (booking as any).service_items?.skill_tag || null;

  // 2. Get search radius from platform_settings
  const { data: radiusData } = await supabaseAdmin
    .from('platform_settings')
    .select('value')
    .eq('key', 'search_radius_km')
    .single();
  const radiusKm = radiusData ? parseFloat(radiusData.value) : 15;

  // 3. Find nearby eligible Partnerss
  const { data: Partnerss, error: rpcErr } = await supabaseAdmin.rpc(
    'find_nearby_eligible_Partnerss',
    {
      p_lat: booking.lat,
      p_lng: booking.lng,
      p_radius_km: radiusKm,
      p_service_category_id: categoryId,
      p_booking_id: bookingId,
      p_payment_mode: booking.payment_mode,
      p_skill_tag: skillTag
    }
  );

  if (rpcErr) {
    console.error('[Assignment Engine] Error finding nearby Partnerss:', rpcErr);
    throw rpcErr;
  }

  const typedPartnerss = (Partnerss || []) as AssignmentQueuePartners[];

  // 4. If Partnerss array is empty, transition booking to MANUAL_ASSIGNMENT_REQUIRED
  if (typedPartnerss.length === 0) {
    console.log(`[Assignment Engine] No eligible Partnerss found for booking ${bookingId}`);

    await supabaseAdmin
      .from('bookings')
      .update({
        status: 'MANUAL_ASSIGNMENT_REQUIRED',
        updated_at: new Date().toISOString()
      })
      .eq('id', bookingId);

    // Notify admins
    const { data: admins } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('role', 'admin');

    if (admins && admins.length > 0) {
      const adminUserIds = admins.map(a => a.id);
      await dispatchBulkNotifications({
        userIds: adminUserIds,
        type: 'LOW_WALLET_BALANCE',
        title: 'Manual Assignment Required',
        body: `No eligible Partnerss found nearby for booking ${bookingId}. Manual assignment is required.`,
        data: { booking_id: bookingId }
      });
    }

    await logAuditAction({
      admin_id: await getSystemAdminId(),
      action: AuditAction.ASSIGNMENT_MANUAL_REQUIRED,
      target_type: 'booking',
      target_id: bookingId,
      metadata: { booking_id: bookingId, reason: 'NO_PartnersS_FOUND' }
    });

    return 'NO_PartnersS';
  }

  // 5. Create groups from Partnerss array - notify all nearby eligible Partnerss at once
  const group1 = typedPartnerss;

  // 6. Insert into assignment_queue
  const expiresAt = new Date(Date.now() + 120000).toISOString(); // 2m (120s)

  const { data: queue, error: queueErr } = await supabaseAdmin
    .from('assignment_queue')
    .upsert({
      booking_id: bookingId,
      current_group: 1,
      group_Partnerss: group1,
      all_notified_Partnerss: group1.map(w => w.Partners_id),
      status: 'BROADCASTING',
      attempts: 1,
      group_expires_at: expiresAt,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }, { onConflict: 'booking_id' })
    .select('id')
    .single();

  if (queueErr || !queue) {
    console.error('[Assignment Engine] Error inserting to queue:', queueErr);
    throw new Error('Failed to create assignment queue entry');
  }

  // 7. Broadcast to Group 1
  await broadcastToGroup(bookingId, group1);

  // 8. Log Audit
  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_STARTED,
    target_type: 'booking',
    target_id: bookingId,
    metadata: {
      booking_id: bookingId,
      queue_id: queue.id,
      Partnerss_found_count: typedPartnerss.length,
      group1_count: group1.length
    }
  });

  return queue.id;
}

/**
 * Sends notifications to a group of Partnerss.
 */
export async function broadcastToGroup(
  bookingId: string,
  Partnerss: AssignmentQueuePartners[]
): Promise<void> {
  if (Partnerss.length === 0) return;

  console.log(`[Assignment Engine] Broadcasting booking ${bookingId} to ${Partnerss.length} Partnerss`);

  const PartnersIds = Partnerss.map(w => w.Partners_id);

  // Fetch booking details to provide explicit scheduled time to Partnerss
  const { data: bookingData } = await supabaseAdmin
    .from('bookings')
    .select('booking_type, scheduled_at, service_items(name)')
    .eq('id', bookingId)
    .single();

  const isScheduled = !!(bookingData?.scheduled_at && new Date(bookingData.scheduled_at) > new Date());
  const dateFormatted = isScheduled
    ? new Date(bookingData!.scheduled_at).toLocaleDateString('en-IN', {
      timeZone: 'Asia/Kolkata',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
    : '';

  const serviceName = (bookingData?.service_items as any)?.name || 'Home Service';
  const title = isScheduled ? '📅 New Scheduled Job Request' : '⚡ New Job Request';
  const body = isScheduled
    ? `New ${serviceName} scheduled for ${dateFormatted} near you. Accept to lock in shift.`
    : `A new ${serviceName} is available near you for immediate dispatch.`;

  const success = await dispatchBulkNotifications({
    userIds: PartnersIds,
    type: 'BOOKING_REQUEST',
    title,
    body,
    data: { booking_id: bookingId, is_scheduled: isScheduled }
  });

  if (!success) {
    console.error('[Assignment Engine] Failed to dispatch broadcast notifications');
  }

  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_BROADCAST,
    target_type: 'booking',
    target_id: bookingId,
    metadata: {
      booking_id: bookingId,
      Partners_count: Partnerss.length,
      Partners_ids: Partnerss.map(w => w.Partners_id)
    }
  });
}

/**
 * Advances the queue to the next group, or marks it as failed if exhausted.
 */
export async function advanceAssignment(queueId: string): Promise<string> {
  console.log(`[Assignment Engine] Attempting to advance queue ${queueId}`);

  // 1. Call advance_assignment_queue RPC (SKIP LOCKED protection)
  const { data: lockResult, error: lockErr } = await supabaseAdmin.rpc(
    'advance_assignment_queue',
    { p_queue_id: queueId }
  );

  if (lockErr) {
    console.error('[Assignment Engine] Error calling advance RPC:', lockErr);
    return 'ERROR';
  }

  if (lockResult === 'SKIPPED') {
    console.log(`[Assignment Engine] Queue ${queueId} skipped: another process holds lock`);
    return 'SKIPPED';
  }

  if (lockResult === 'NOT_BROADCASTING') {
    console.log(`[Assignment Engine] Queue ${queueId} skipped: state is not BROADCASTING`);
    return 'NOT_BROADCASTING';
  }

  // 2. Fetch full queue record (status is now PROCESSING)
  const { data: queue, error: queueErr } = await supabaseAdmin
    .from('assignment_queue')
    .select('*')
    .eq('id', queueId)
    .single();

  if (queueErr || !queue) {
    console.error('[Assignment Engine] Failed to fetch queue after locking:', queueErr);
    return 'ERROR';
  }

  // 3. Verify linked booking is still PENDING_ASSIGNMENT
  const { data: booking, error: bookingErr } = await supabaseAdmin
    .from('bookings')
    .select('status, lat, lng, payment_mode, service_items(category_id, skill_tag)')
    .eq('id', queue.booking_id)
    .single();

  if (bookingErr || !booking) {
    console.error('[Assignment Engine] Failed to fetch booking:', bookingErr);
    await supabaseAdmin
      .from('assignment_queue')
      .update({ status: 'FAILED', updated_at: new Date().toISOString() })
      .eq('id', queueId);
    return 'BOOKING_NOT_FOUND';
  }

  if (booking.status !== 'PENDING_ASSIGNMENT') {
    console.log(`[Assignment Engine] Booking ${queue.booking_id} status is ${booking.status}. Marking queue ASSIGNED.`);
    await supabaseAdmin
      .from('assignment_queue')
      .update({ status: 'ASSIGNED', assigned_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', queueId);
    return 'ALREADY_ASSIGNED';
  }

  // 4. If current_group < 3, calculate next group and advance
  if (queue.current_group < 3) {
    const nextGroup = (queue.current_group + 1) as 1 | 2 | 3;

    // Get search radius
    const { data: radiusData } = await supabaseAdmin
      .from('platform_settings')
      .select('value')
      .eq('key', 'search_radius_km')
      .single();
    const radiusKm = radiusData ? parseFloat(radiusData.value) : 15;
    const categoryId = (booking as any).service_items?.category_id || null;
    const skillTag = (booking as any).service_items?.skill_tag || null;

    // Query nearby eligible Partnerss again
    const { data: Partnerss } = await supabaseAdmin.rpc(
      'find_nearby_eligible_Partnerss',
      {
        p_lat: booking.lat,
        p_lng: booking.lng,
        p_radius_km: radiusKm,
        p_service_category_id: categoryId,
        p_booking_id: queue.booking_id,
        p_payment_mode: booking.payment_mode,
        p_skill_tag: skillTag
      }
    );

    const typedPartnerss = (Partnerss || []) as AssignmentQueuePartners[];
    const notifiedSet = new Set<string>(queue.all_notified_Partnerss || []);

    // Loop through groups until we find Partnerss to notify
    let checkGroup = nextGroup;
    let checkGroupPartnerss: AssignmentQueuePartners[] = [];

    while (checkGroup <= 3) {
      // Notify all currently eligible Partnerss who haven't been notified yet
      let rawGroupPartnerss = typedPartnerss;

      checkGroupPartnerss = rawGroupPartnerss.filter(w => !notifiedSet.has(w.Partners_id));
      if (checkGroupPartnerss.length > 0) {
        break;
      }
      checkGroup++;
    }

    if (checkGroup <= 3 && checkGroupPartnerss.length > 0) {
      const newAllNotified = [...(queue.all_notified_Partnerss || []), ...checkGroupPartnerss.map(w => w.Partners_id)];
      const expiresAt = new Date(Date.now() + 120000).toISOString(); // 2m (120s)

      await supabaseAdmin
        .from('assignment_queue')
        .update({
          current_group: checkGroup,
          group_Partnerss: checkGroupPartnerss,
          all_notified_Partnerss: newAllNotified,
          status: 'BROADCASTING',
          attempts: queue.attempts + 1,
          group_expires_at: expiresAt,
          updated_at: new Date().toISOString()
        })
        .eq('id', queueId);

      await broadcastToGroup(queue.booking_id, checkGroupPartnerss);
      return 'ADVANCED';
    }
  }

  // 5. If current_group was 3, or if no Partnerss found in subsequent groups
  console.log(`[Assignment Engine] All groups exhausted for booking ${queue.booking_id}. Reverting to manual assignment.`);

  await supabaseAdmin
    .from('assignment_queue')
    .update({
      status: 'FAILED',
      updated_at: new Date().toISOString()
    })
    .eq('id', queueId);

  await supabaseAdmin
    .from('bookings')
    .update({
      status: 'MANUAL_ASSIGNMENT_REQUIRED',
      updated_at: new Date().toISOString()
    })
    .eq('id', queue.booking_id);

  // Notify admins
  const { data: admins } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('role', 'admin');

  if (admins && admins.length > 0) {
    const adminUserIds = admins.map(a => a.id);
    await dispatchBulkNotifications({
      userIds: adminUserIds,
      type: 'LOW_WALLET_BALANCE',
      title: 'Manual Assignment Required',
      body: `Auto assignment failed for booking ${queue.booking_id}. Manual intervention is required.`,
      data: { booking_id: queue.booking_id }
    });
  }

  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_MANUAL_REQUIRED,
    target_type: 'booking',
    target_id: queue.booking_id,
    metadata: { booking_id: queue.booking_id }
  });

  return 'MANUAL_REQUIRED';
}

/**
 * Assigns booking to a Partners and marks the queue entry as completed.
 */
export async function acceptBooking(
  bookingId: string,
  PartnersId: string,
  queueId: string
): Promise<boolean> {
  console.log(`[Assignment Engine] Partners ${PartnersId} accepting booking ${bookingId}`);

  // 1. Call auto_accept_booking RPC (FOR UPDATE row lock)
  const { data: accepted, error: acceptErr } = await supabaseAdmin.rpc(
    'auto_accept_booking',
    {
      p_booking_id: bookingId,
      p_Partners_id: PartnersId
    }
  );

  if (acceptErr || !accepted) {
    console.log(`[Assignment Engine] Accept failed for booking ${bookingId} by Partners ${PartnersId}:`, acceptErr?.message);
    return false;
  }

  // 2. Update assignment_queue
  await supabaseAdmin
    .from('assignment_queue')
    .update({
      status: 'ASSIGNED',
      assigned_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq('id', queueId);

  // 3. Mark job as taken for other notified Partnerss to hide it
  const { data: queue } = await supabaseAdmin
    .from('assignment_queue')
    .select('all_notified_Partnerss')
    .eq('id', queueId)
    .single();

  if (queue && queue.all_notified_Partnerss) {
    const otherPartnerss = queue.all_notified_Partnerss.filter((id: string) => id !== PartnersId);
    if (otherPartnerss.length > 0) {
      const rejections = otherPartnerss.map((wId: string) => ({
        booking_id: bookingId,
        Partners_id: wId,
        reason: 'JOB_TAKEN'
      }));

      await supabaseAdmin
        .from('Partners_job_rejections')
        .upsert(rejections, { onConflict: 'booking_id,Partners_id' });
    }
  }

  // 4. Audit Log
  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_ACCEPTED,
    target_type: 'booking',
    target_id: bookingId,
    metadata: { booking_id: bookingId, Partners_id: PartnersId }
  });

  return true;
}

/**
 * Records a Partners's job rejection. If all Partnerss in the current broadcast
 * group reject the job, advances the queue immediately.
 */
export async function rejectBooking(
  bookingId: string,
  PartnersId: string,
  reason?: string
): Promise<void> {
  console.log(`[Assignment Engine] Partners ${PartnersId} rejecting booking ${bookingId}`);

  // 1. Insert into rejections
  await supabaseAdmin
    .from('Partners_job_rejections')
    .upsert({
      booking_id: bookingId,
      Partners_id: PartnersId,
      reason: reason || null
    }, { onConflict: 'booking_id,Partners_id' });

  // 1.5 Check if Partners has rejected more than 5 requests (excluding JOB_TAKEN auto-rejections)
  const { count: explicitRejectionsCount } = await supabaseAdmin
    .from('Partners_job_rejections')
    .select('*', { count: 'exact', head: true })
    .eq('Partners_id', PartnersId)
    .neq('reason', 'JOB_TAKEN');

  if (explicitRejectionsCount !== null && explicitRejectionsCount > 5) {
    // Check if Partners is currently actively on job
    const { data: Partners } = await supabaseAdmin
      .from('Partnerss')
      .select('status')
      .eq('id', PartnersId)
      .single();

    if (Partners && Partners.status !== 'ON_JOB') {
      console.log(`[Assignment Engine] Partners ${PartnersId} has explicitly rejected ${explicitRejectionsCount} orders. Automatically suspending account.`);

      // Suspend in users table
      await supabaseAdmin
        .from('users')
        .update({ is_suspended: true, updated_at: new Date().toISOString() })
        .eq('id', PartnersId);

      // Suspend in Partnerss table
      await supabaseAdmin
        .from('Partnerss')
        .update({ status: 'SUSPENDED', updated_at: new Date().toISOString() })
        .eq('id', PartnersId);

      // Notify Partners
      await dispatchNotification({
        userId: PartnersId,
        type: 'LOW_WALLET_BALANCE',
        title: 'Account Suspended',
        body: 'Your account is suspended due to excessive booking rejections. Contact Super Admin to release.'
      }).catch(err => console.error('Failed to notify Partners of suspension:', err));

      // Audit Log
      await logAuditAction({
        admin_id: await getSystemAdminId(),
        action: AuditAction.Partners_SUSPENDED,
        target_type: 'Partners',
        target_id: PartnersId,
        metadata: {
          Partners_id: PartnersId,
          reason: 'AUTO_SUSPEND_EXCESSIVE_REJECTIONS',
          rejection_count: explicitRejectionsCount
        }
      });
    }
  }

  // 2. Fetch active BROADCASTING queue
  const { data: queue } = await supabaseAdmin
    .from('assignment_queue')
    .select('*')
    .eq('booking_id', bookingId)
    .eq('status', 'BROADCASTING')
    .single();

  if (queue) {
    // 3. Fetch count of rejections by current group Partnerss
    const groupPartnersIds = (queue.group_Partnerss || []).map((w: any) => w.Partners_id);

    if (groupPartnersIds.length > 0) {
      const { count } = await supabaseAdmin
        .from('Partners_job_rejections')
        .select('*', { count: 'exact', head: true })
        .eq('booking_id', bookingId)
        .in('Partners_id', groupPartnersIds);

      // If everyone in this group rejected, advance immediately
      if (count === groupPartnersIds.length) {
        console.log(`[Assignment Engine] All Partnerss in current group rejected booking ${bookingId}. Advancing queue immediately.`);
        advanceAssignment(queue.id).catch(err => {
          console.error('[Assignment Engine] Immediate advance failed:', err);
        });
      }
    }
  }

  // 4. Audit Log
  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_REJECTED,
    target_type: 'booking',
    target_id: bookingId,
    metadata: { booking_id: bookingId, Partners_id: PartnersId, reason }
  });
}
